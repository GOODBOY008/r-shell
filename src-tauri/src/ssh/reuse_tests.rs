use super::*;
use crate::connection_manager::ConnectionManager;

fn config() -> SshConfig {
    SshConfig {
        host: "127.0.0.1".into(),
        port: 22,
        username: "testuser".into(),
        auth_method: AuthMethod::Password {
            password: "testpass".into(),
        },
        compression: false,
        keepalive_interval: None,
        keepalive_max: None,
        proxy: None,
        tunnel: None,
        host_key_policy: HostKeyPolicy::Off,
        require_known_host_key: false,
        connect_timeout: 5,
        x11: None,
        terminal_only: false,
    }
}

#[test]
fn reuse_requires_matching_route_credentials_and_transport_options() {
    let original = config();
    let key = original.reuse_key().unwrap();
    for (field, value) in [
        ("host", serde_json::json!("elsewhere")),
        ("port", serde_json::json!(2222)),
        ("username", serde_json::json!("another-user")),
        (
            "auth_method",
            serde_json::json!({"type":"Password","password":"different"}),
        ),
        (
            "auth_method",
            serde_json::json!({"type":"PublicKey","key_path":"id_ed25519","passphrase":null}),
        ),
        ("compression", serde_json::json!(true)),
        ("terminal_only", serde_json::json!(true)),
        ("keepalive_interval", serde_json::json!(60)),
        ("keepalive_max", serde_json::json!(3)),
        ("connect_timeout", serde_json::json!(10)),
        ("require_known_host_key", serde_json::json!(true)),
    ] {
        let mut changed = serde_json::to_value(&original).unwrap();
        changed[field] = value;
        let changed: SshConfig = serde_json::from_value(changed).unwrap();
        assert_ne!(changed.reuse_key().unwrap(), key, "{field}");
    }
    let mut changed = original.clone();
    changed.host_key_policy = HostKeyPolicy::Strict;
    assert_ne!(changed.reuse_key().unwrap(), key);
    changed = original.clone();
    changed.tunnel = Some(TunnelConfig {
        via: None,
        options: None,
        host: "bastion".into(),
        port: 22,
        username: "testuser".into(),
        auth_method: original.auth_method.clone(),
    });
    assert_ne!(changed.reuse_key().unwrap(), key);
    let mut other_route = changed.clone();
    other_route.tunnel.as_mut().unwrap().auth_method = AuthMethod::Password {
        password: "other".into(),
    };
    assert_ne!(
        changed.reuse_key().unwrap(),
        other_route.reuse_key().unwrap()
    );
    // Both dashboard leases and retained upstream sessions use this key.
    let mut route = changed;
    for family in [None, Some(AddressFamily::Inet), Some(AddressFamily::Inet6)] {
        let previous = route.reuse_key().unwrap();
        route.tunnel.as_mut().unwrap().options = Some(JumpConnectionOptions {
            address_family: family,
            ..Default::default()
        });
        assert_ne!(route.reuse_key().unwrap(), previous);
    }
    // A remembered configuration alone never makes a dead transport reusable.
    let mut dead = SshClient::new();
    dead.config = Some(original);
    assert!(!dead.can_reuse(&key));
}

#[test]
fn reuse_ignores_only_auth_attempt_nonces() {
    let mut first = config();
    first.auth_method = AuthMethod::AutoKey {
        options: auto_auth::AutoKeyOptions {
            attempt_id: "terminal-attempt".into(),
            identity_files: Some(vec!["id_ed25519".into()]),
            ..Default::default()
        },
    };
    let mut second = first.clone();
    if let AuthMethod::AutoKey { options } = &mut second.auth_method {
        options.attempt_id = "dashboard-attempt".into();
    }
    assert_eq!(first.reuse_key().unwrap(), second.reuse_key().unwrap());
    if let AuthMethod::AutoKey { options } = &mut second.auth_method {
        options.identity_agent = Some("/another/agent".into());
    }
    assert_ne!(first.reuse_key().unwrap(), second.reuse_key().unwrap());
}

#[test]
fn only_explicit_terminal_only_sessions_refuse_leases_regardless_of_auth() {
    for auth in [AuthMethod::KeyboardInteractive, config().auth_method] {
        let mut profile = config();
        profile.auth_method = auth;
        let mut client = SshClient::new();
        client.config = Some(profile.clone());
        assert!(client.can_share_transport());
        profile.terminal_only = true;
        client.config = Some(profile);
        assert!(!client.can_share_transport());
        assert!(!client.can_reuse(&config().reuse_key().unwrap()));
        assert!(client.command_session().is_err());
    }
}

/// Expose the requests received on each session channel to the test. A menu
/// gateway expects its first channel to start a terminal, even on password auth.
struct MenuGateway(
    mpsc::UnboundedSender<Channel<server::Msg>>,
    Option<ChannelId>,
);

impl server::Handler for MenuGateway {
    type Error = russh::Error;

    async fn auth_password(
        &mut self,
        _: &str,
        _: &str,
    ) -> std::result::Result<server::Auth, Self::Error> {
        Ok(server::Auth::Accept)
    }

    async fn pty_request(
        &mut self,
        channel: ChannelId,
        _: &str,
        _: u32,
        _: u32,
        _: u32,
        _: u32,
        _: &[(Pty, u32)],
        session: &mut server::Session,
    ) -> std::result::Result<(), Self::Error> {
        session.channel_success(channel)
    }

    async fn exec_request(
        &mut self,
        channel: ChannelId,
        data: &[u8],
        session: &mut server::Session,
    ) -> std::result::Result<(), Self::Error> {
        let command = String::from_utf8_lossy(data);
        if command.contains("rshell-eeee") {
            self.1 = Some(channel);
            session.channel_failure(channel)
        } else if command.contains("rshell-ffff") || command == "refused" {
            session.channel_failure(channel)
        } else {
            session.channel_success(channel)
        }
    }

    async fn shell_request(
        &mut self,
        channel: ChannelId,
        session: &mut server::Session,
    ) -> std::result::Result<(), Self::Error> {
        if self.1 == Some(channel) {
            session.channel_failure(channel)
        } else {
            session.channel_success(channel)
        }
    }

    async fn channel_open_session(
        &mut self,
        channel: Channel<server::Msg>,
        reply: server::ChannelOpenHandle,
        _: &mut server::Session,
    ) -> std::result::Result<(), Self::Error> {
        self.0.send(channel).unwrap();
        reply.accept().await;
        Ok(())
    }
}

async fn disconnect_gateway(client: &mut SshClient, server: tokio::task::JoinHandle<()>) {
    // Seeing Close on the server means russh queued its reply, but the client
    // may still have unread data. A round trip drains that reply before TCP
    // teardown, which can otherwise reset the socket on macOS and Windows.
    let reply = client
        .session
        .as_ref()
        .unwrap()
        .send_global_request("keepalive@openssh.com", &[], true)
        .await;
    // A rejected keepalive is also an SSH reply. A lost connection is not.
    assert!(
        matches!(reply, Ok(Some(_)) | Err(russh::Error::RequestDenied)),
        "expected an SSH reply before disconnect, got {reply:?}"
    );
    client.disconnect().await.unwrap();
    server.await.unwrap();
}

#[tokio::test]
async fn terminal_only_gateway_receives_only_a_pty_and_shell() {
    tokio::time::timeout(Duration::from_secs(10), async {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let mut profile = config();
        profile.port = listener.local_addr().unwrap().port();
        profile.terminal_only = true;
        let (channels, mut opened) = mpsc::unbounded_channel();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let config = server::Config {
                keys: vec![PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap()],
                ..Default::default()
            };
            server::run_stream(Arc::new(config), stream, MenuGateway(channels, None))
                .await
                .unwrap()
                .await
                .unwrap();
        });

        let mut client = SshClient::new();
        client.connect(&profile).await.unwrap();
        assert!(!client.can_reuse(&profile.reuse_key().unwrap()));
        assert!(client.command_session().is_err());
        assert!(client.execute_command("pwd").await.is_err());
        assert!(client.open_sftp_session().await.is_err());

        let pty = client
            .create_pty_session(80, 24, "gateway", Some("0123456789abcdef0123456789abcdef"))
            .await
            .unwrap();
        let mut channel = opened.recv().await.unwrap();
        assert!(matches!(
            channel.wait().await,
            Some(ChannelMsg::RequestPty { .. })
        ));
        assert!(matches!(
            channel.wait().await,
            Some(ChannelMsg::RequestShell { .. })
        ));
        channel.data_bytes("Asset menu").await.unwrap();
        assert_eq!(
            pty.read_output(None).await,
            PtyRead::Data(b"Asset menu".to_vec())
        );
        assert!(
            opened.try_recv().is_err(),
            "unexpected auxiliary SSH channel"
        );
        pty.cancel.cancel();
        assert!(matches!(channel.wait().await, Some(ChannelMsg::Close)));
        disconnect_gateway(&mut client, server).await;
    })
    .await
    .expect("menu gateway login and PTY should complete");
}

#[tokio::test]
#[ignore = "requires the local password-sshd Docker fixture"]
async fn docker_dashboard_reuses_transport_without_sharing_owner_lifecycle() {
    let manager = ConnectionManager::new();
    let mut config = config();
    config.port = std::env::var("RSHELL_TEST_SSH_PORT")
        .unwrap_or_else(|_| "2225".into())
        .parse()
        .unwrap();
    manager
        .create_connection("terminal".into(), config.clone())
        .await
        .unwrap();
    let original = manager.get_connection("terminal").await.unwrap();
    let started = manager
        .start_pty_connection("terminal", 80, 24, None)
        .await
        .unwrap();
    let terminal_cancel = started.session.cancel.clone();
    // Exercise dispatcher ownership without requiring a local X server.
    let registry = original.read().await.x11_registry.clone();
    let (x11_tx, mut x11_rx) = mpsc::unbounded_channel();
    registry.senders.write().await.insert(
        "terminal".into(),
        crate::x11::X11DispatcherEntry {
            tx: x11_tx,
            token: crate::x11::next_dispatcher_token(),
        },
    );
    let peer = original
        .read()
        .await
        .execute_command("printf '%s' \"$SSH_CONNECTION\"")
        .await
        .unwrap();
    for index in 0..10 {
        let id = format!("trial-{index}");
        manager
            .create_reusable_connection(id.clone(), config.clone())
            .await
            .unwrap();
        let shared = manager.get_connection(&id).await.unwrap();
        assert!(
            Arc::ptr_eq(&shared, &original),
            "must reuse the same physical SSH client"
        );
        assert_eq!(
            shared
                .read()
                .await
                .execute_command("printf '%s' \"$SSH_CONNECTION\"")
                .await
                .unwrap(),
            peer
        );
        manager.close_connection(&id).await.unwrap();
        assert!(!terminal_cancel.is_cancelled());
        assert!(
            !x11_rx.is_closed(),
            "closing a dashboard must preserve terminal forwarding"
        );
        assert!(original
            .read()
            .await
            .can_reuse(&config.reuse_key().unwrap()));
    }
    manager
        .create_reusable_connection("dashboard".into(), config.clone())
        .await
        .unwrap();
    let (client, job) = manager
        .start_monitor_job("dashboard", "slow")
        .await
        .unwrap();
    let running = tokio::spawn(monitor::execute(
        client,
        job,
        "sleep 0.3; printf survived",
        3000,
    ));
    manager.close_connection("terminal").await.unwrap();
    assert!(terminal_cancel.is_cancelled());
    assert!(tokio::time::timeout(Duration::from_secs(1), x11_rx.recv())
        .await
        .unwrap()
        .is_none());
    let result = running.await.unwrap();
    assert_eq!(result.status, monitor::MonitorStatus::Success);
    assert_eq!(result.stdout, "survived");
    // A new terminal login keeps the existing behavior: it is independent.
    manager
        .create_connection("other-terminal".into(), config.clone())
        .await
        .unwrap();
    let other = manager.get_connection("other-terminal").await.unwrap();
    assert!(!Arc::ptr_eq(&original, &other));
    // Even a dashboard must dial a new transport when settings differ.
    let mut different = config.clone();
    different.compression = true;
    manager
        .create_reusable_connection("different".into(), different)
        .await
        .unwrap();
    assert!(!Arc::ptr_eq(
        &original,
        &manager.get_connection("different").await.unwrap()
    ));
    manager.close_connection("different").await.unwrap();
    manager.close_connection("other-terminal").await.unwrap();
    manager.close_connection("dashboard").await.unwrap();
    assert!(
        !original.read().await.is_connected(),
        "last owner must release the transport"
    );
    assert!(manager.list_connections().await.is_empty());
}

#[test]
fn tmux_accepts_only_opaque_session_ids() {
    for value in [
        "",
        "a; touch file",
        "-x",
        "a123456789abcdef0123456789abcde!",
        "a123456789abcdef0123456789abcdef0",
    ] {
        assert!(tmux_command(value).is_none());
    }
}

#[tokio::test]
async fn tmux_starts_as_pty_program_or_falls_back_to_integrated_shell() {
    tokio::time::timeout(Duration::from_secs(10), async {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let mut profile = config();
        profile.port = listener.local_addr().unwrap().port();
        let (channels, mut opened) = mpsc::unbounded_channel();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let config = server::Config {
                keys: vec![PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap()],
                ..Default::default()
            };
            server::run_stream(Arc::new(config), stream, MenuGateway(channels, None))
                .await
                .unwrap()
                .await
                .unwrap();
        });
        let mut client = SshClient::new();
        client.connect(&profile).await.unwrap();
        // No EOF or exit status in either case. A refusal must finish promptly,
        // and a stalled probe must still explicitly close its session channel.
        for (command, budget) in [("refused", Duration::from_secs(30)), ("silent", Duration::from_millis(500))] {
            let probe = client.pty_probe(command, tokio::time::Instant::now() + budget);
            let answer = async {
                let mut channel = opened.recv().await.unwrap();
                assert!(matches!(channel.wait().await, Some(ChannelMsg::Exec { .. })));
                assert!(matches!(channel.wait().await, Some(ChannelMsg::Close)));
            };
            let (result, ()) = tokio::join!(probe, answer);
            assert!(result.is_none());
        }
        for (requested, available, token) in [
            (true, true, "0123456789abcdef0123456789abcdef"),
            (true, true, "ffffffffffffffffffffffffffffffff"), // exec refused
            (true, true, "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"), // both refused
            (true, false, "0123456789abcdef0123456789abcdef"),
            (false, true, "0123456789abcdef0123456789abcdef"),
        ] {
            let start = client.create_pty_session(80, 24, "tab", requested.then_some(token));
            let answer = async {
                if requested {
                    let mut probe = opened.recv().await.unwrap();
                    assert!(matches!(probe.wait().await, Some(ChannelMsg::Exec { command, .. })
                        if command == TMUX_PROBE.as_bytes()));
                    if available {
                        probe.data_bytes(format!("{TMUX_MARKER}\n")).await.unwrap();
                    }
                    probe.exit_status(if available { 0 } else { 1 }).await.unwrap();
                    probe.eof().await.unwrap();
                }
                if !requested || !available {
                    let mut probe = opened.recv().await.unwrap();
                    assert!(matches!(probe.wait().await, Some(ChannelMsg::Exec { command, .. })
                        if command == SHELL_VERSION_PROBE.as_bytes()));
                    probe.data_bytes(format!("{BASH_VERSION_MARKER}5.2.0")).await.unwrap();
                    probe.exit_status(0).await.unwrap();
                    probe.eof().await.unwrap();
                }
                opened.recv().await.unwrap()
            };
            let (pty, mut channel) = tokio::join!(start, answer);
            let pty = pty.unwrap();
            assert_eq!(pty.tmux_session.as_deref(), (requested && available).then_some(token));
            assert!(matches!(channel.wait().await, Some(ChannelMsg::RequestPty { .. })));
            if requested && available {
                let Some(ChannelMsg::Exec { command, .. }) = channel.wait().await else {
                    panic!("expected tmux instead of a shell");
                };
                assert!(String::from_utf8(command).unwrap().contains(&format!("tmux new-session -A -s rshell-{token}")));
                if token.starts_with(['f', 'e']) {
                    assert!(matches!(channel.wait().await, Some(ChannelMsg::RequestShell { .. })));
                }
                if token.starts_with('e') {
                    assert_eq!(pty.read_output(None).await, PtyRead::Ended(PtyEnd::Exited { exit_code: None }));
                    assert!(matches!(channel.wait().await, Some(ChannelMsg::Close)));
                    continue;
                }
                // The first data must be the user's input, even on a Bash host.
                pty.input_tx.send(b"hello".to_vec()).await.unwrap();
                assert!(matches!(channel.wait().await, Some(ChannelMsg::Data { data }) if data.as_ref() == b"hello"));
            } else {
                assert!(matches!(channel.wait().await, Some(ChannelMsg::RequestShell { .. })));
                assert!(matches!(channel.wait().await, Some(ChannelMsg::Data { data }) if data.starts_with(b" stty echo;")));
            }
            if requested && available {
                // Slow or parked readers may leave the output queue full.
                let capacity = pty.output_rx.lock().await.max_capacity();
                for _ in 0..=capacity {
                    channel.data_bytes("data").await.unwrap();
                }
                while pty.output_rx.lock().await.len() < capacity {
                    tokio::task::yield_now().await;
                }
            }
            pty.cancel.cancel();
            assert!(matches!(channel.wait().await, Some(ChannelMsg::Close)));
        }
        disconnect_gateway(&mut client, server).await;
    }).await.expect("tmux PTY setup should complete");
}
