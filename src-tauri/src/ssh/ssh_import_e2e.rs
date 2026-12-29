//! Real OpenSSH fixtures: `bash scripts/test-ssh-import.sh`.
use super::*;
use crate::sftp_client::{SftpConfig, StandaloneSftpClient};
use auto_auth::{AuthReply, AuthRequired, AutoKeyOptions};
#[cfg(unix)]
use std::sync::atomic::Ordering;

fn key(name: &str) -> String {
    std::path::PathBuf::from(std::env::var("RSHELL_IMPORT_KEYS").unwrap())
        .join(name)
        .to_string_lossy()
        .into_owned()
}
fn port(name: &str) -> u16 {
    std::env::var(format!("RSHELL_IMPORT_{name}_PORT"))
        .unwrap()
        .parse()
        .unwrap()
}
fn host(name: &str) -> String {
    std::env::var(format!("RSHELL_IMPORT_{name}_HOST")).unwrap_or_else(|_| "127.0.0.1".into())
}
fn auth(name: &str, endpoint: &str) -> AuthMethod {
    AuthMethod::AutoKey {
        options: AutoKeyOptions {
            identity_files: Some(vec![key(name)]),
            identity_agent: Some("none".into()),
            identities_only: true,
            attempt_id: "fixture-attempt".into(),
            endpoint: endpoint.into(),
            replies: vec![],
            ..Default::default()
        },
    }
}
fn config(hops: usize) -> SshConfig {
    let first = TunnelConfig {
        host: host("ONE"),
        port: port("ONE"),
        username: "jumpone".into(),
        auth_method: auth("jumpone", "jump 1"),
        via: None,
        options: None,
    };
    let chain = match hops {
        0 => None,
        1 => Some(first),
        _ => Some(TunnelConfig {
            host: "two".into(),
            port: 22,
            username: "jumptwo".into(),
            auth_method: auth("jumptwo", "jump 2"),
            via: Some(Box::new(first)),
            options: None,
        }),
    };
    SshConfig {
        host: if hops == 0 {
            host("TARGET")
        } else {
            "target".into()
        },
        port: if hops == 0 { port("TARGET") } else { 22 },
        username: "target".into(),
        auth_method: auth("target", "target"),
        compression: true,
        keepalive_interval: Some(15),
        keepalive_max: Some(3),
        tunnel: chain,
        proxy: None,
        host_key_policy: HostKeyPolicy::Off,
        require_known_host_key: false,
        connect_timeout: 10,
        x11: None,
        terminal_only: false,
    }
}
fn sftp_config(config: &SshConfig) -> SftpConfig {
    SftpConfig {
        host: config.host.clone(),
        port: config.port,
        username: config.username.clone(),
        auth_method: config.auth_method.clone(),
        tunnel: config.tunnel.clone(),
        options: Some(JumpConnectionOptions {
            address_family: None,
            require_known_host_key: false,
            connect_timeout: Some(config.connect_timeout),
            compression: config.compression,
            keepalive_interval: config.keepalive_interval,
            keepalive_max: config.keepalive_max,
        }),
        host_key_policy: config.host_key_policy.clone(),
        require_known_host_key: config.require_known_host_key,
        connect_timeout: config.connect_timeout,
    }
}
async fn connect(config: &SshConfig) -> Result<SshClient> {
    let mut client = SshClient::new();
    client.connect(config).await?;
    Ok(client)
}

async fn check_ssh_and_sftp(config: &SshConfig, expected_error: Option<&str>) {
    let ssh = connect(config).await;
    let sftp = StandaloneSftpClient::connect(&sftp_config(config)).await;
    if let Some(expected) = expected_error {
        for error in [ssh.err(), sftp.err()] {
            let message = format!("{:#}", error.expect("unexpected login"));
            assert!(message.contains(expected), "{message}");
        }
    } else {
        ssh.unwrap().disconnect().await.unwrap();
        sftp.unwrap().disconnect().await.unwrap();
    }
}

#[tokio::test]
#[ignore = "requires disposable Docker OpenSSH fixtures and isolated default identities"]
async fn synced_first_hop_restrictions_keep_working_default_credentials_disabled() {
    // The fixture's default file is authorized for jumpone. Its default
    // agent holds the RSA key for rsa256. Prove each control actually works.
    for (username, agent, files) in [
        ("jumpone", Some("none"), None),
        ("rsa256", None, Some(Vec::<String>::new())),
    ] {
        let mut cfg = config(1);
        let mut gateway = serde_json::json!({
            "host": host("ONE"), "port": port("ONE"), "username": username,
            "authMethod": "auto", "addressFamily": "inet",
            "identityFiles": files, "identityAgent": agent
        });
        for disabled in [false, true] {
            if disabled {
                gateway["identityAgent"] = serde_json::json!("none");
                gateway["identityFiles"] = serde_json::json!([]);
            }
            let hop = serde_json::from_value(gateway.clone()).unwrap();
            cfg.tunnel = crate::commands::build_jump_chain(&[hop], &Default::default()).unwrap();
            check_ssh_and_sftp(&cfg, disabled.then_some("No SSH identities available")).await;
        }
    }
}

#[tokio::test]
#[ignore = "requires disposable Docker OpenSSH fixtures"]
async fn imported_nested_gateway_uses_its_own_family_and_rsa_policy_for_ssh_and_sftp() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("config");
    std::fs::write(&path, format!(
        "Host prod\n HostName target\n ProxyJump next\n\
         Host next\n HostName two\n User rsa512\n IdentityFile \"{}\"\n ProxyCommand ssh gate -W %h:%p\n\
         Host gate\n HostName {}\n Port {}\n AddressFamily inet\n User rsa256\n IdentityFile \"{}\"\n\
         Host *\n IdentityAgent none\n IdentitiesOnly yes\n",
        key("rsa512"), host("ONE"), port("ONE"), key("rsa256"),
    )).unwrap();
    let preview = crate::ssh_config::preview(Some(path.to_string_lossy().into_owned())).unwrap();
    let prod = preview.entries.iter().find(|e| e.alias == "prod").unwrap();
    assert!(prod.importable, "{:?}", prod.diagnostics);
    let hops = &prod.config.jump_hosts;
    assert_eq!(hops.len(), 2);
    assert_eq!(hops[0].address_family, Some(AddressFamily::Inet));
    assert_eq!(hops[1].address_family, None);
    let mut cfg = config(2);
    cfg.tunnel = crate::commands::build_jump_chain(hops, &Default::default()).unwrap();
    check_ssh_and_sftp(&cfg, None).await;
}

#[tokio::test]
#[ignore = "requires disposable Docker OpenSSH fixtures"]
async fn every_hop_verifies_host_keys_and_trust_is_scoped_to_one_endpoint() {
    let dir = tempfile::tempdir().unwrap();
    let known = dir.path().join("known_hosts");
    TEST_KNOWN_HOSTS
        .scope(known.clone(), async {
            let mut cfg = config(2);
            cfg.host_key_policy = HostKeyPolicy::Strict;
            let fake =
                PrivateKey::random(&mut rand::rng(), russh::keys::Algorithm::Ed25519).unwrap();
            for (host, port) in [
                (host("ONE"), port("ONE")),
                ("two".into(), 22),
                ("target".into(), 22),
            ] {
                std::fs::write(&known, "").unwrap();
                russh::keys::known_hosts::learn_known_hosts_path(
                    &host,
                    port,
                    fake.public_key(),
                    &known,
                )
                .unwrap();
                let error = connect(&cfg).await.err().unwrap();
                let changed = error.downcast_ref::<HostKeyChanged>().unwrap();
                assert_eq!(changed.host, host);
                assert_eq!(changed.port, port);
                cfg.host_key_policy = HostKeyPolicy::AcceptNew {
                    host: "unrelated".into(),
                    port: 22,
                };
                assert!(connect(&cfg)
                    .await
                    .err()
                    .unwrap()
                    .downcast_ref::<HostKeyChanged>()
                    .is_some());
                cfg.host_key_policy = HostKeyPolicy::AcceptNew { host, port };
                let mut client = connect(&cfg).await.unwrap();
                assert!(matches!(
                    client.config.as_ref().unwrap().host_key_policy,
                    HostKeyPolicy::Strict
                ));
                client.disconnect().await.unwrap();
                cfg.host_key_policy = HostKeyPolicy::Strict;
            }
        })
        .await;
}

#[tokio::test]
#[ignore = "requires disposable Docker OpenSSH fixtures"]
async fn direct_single_and_double_jump_terminal_command_sftp_editor_and_parallel_transfer() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let scratch = tempfile::tempdir().unwrap();
    let upload = scratch.path().join("upload.bin");
    let download = scratch.path().join("download.bin");
    let body: Vec<u8> = (0..2 * 1024 * 1024).map(|i| (i % 251) as u8).collect();
    std::fs::write(&upload, &body).unwrap();
    for hops in 0..=2 {
        let cfg = config(hops);
        let mut client = connect(&cfg).await.unwrap();
        assert_eq!(
            client.execute_command("whoami").await.unwrap().trim(),
            "target"
        );
        let pty = client
            .create_pty_session(80, 24, "import-fixture", None)
            .await
            .unwrap();
        pty.input_tx
            .send(b"printf 'import-terminal-%s\\n' ok\n".to_vec())
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(10), async {
            let mut output = Vec::new();
            while !output
                .windows(b"import-terminal-ok".len())
                .any(|w| w == b"import-terminal-ok")
            {
                output.extend(pty.output_rx.lock().await.recv().await.unwrap());
            }
        })
        .await
        .unwrap();
        pty.cancel.cancel();
        let sftp = client.open_sftp_session().await.unwrap();
        let path = format!("/home/target/import-{hops}.txt");
        let mut file = sftp.create(&path).await.unwrap();
        file.write_all(b"editor round trip\n").await.unwrap();
        file.shutdown().await.unwrap();
        let mut bytes = Vec::new();
        sftp.open(&path)
            .await
            .unwrap()
            .read_to_end(&mut bytes)
            .await
            .unwrap();
        assert_eq!(bytes, b"editor round trip\n");

        let cancel = CancellationToken::new();
        let extra = client
            .open_extra_transfer_sessions(1, CHANNEL_WINDOW_SIZE, &cancel)
            .await;
        assert_eq!(
            extra.len(),
            1,
            "parallel terminal transfer must rebuild all {hops} hops"
        );
        SshClient::close_extra_sessions(extra).await;
        let remote = format!("/home/target/import-{hops}.bin");
        client
            .upload_file_with_progress(upload.to_str().unwrap(), &remote, None, &cancel)
            .await
            .unwrap();
        client
            .download_file_with_progress(&remote, download.to_str().unwrap(), None, &cancel)
            .await
            .unwrap();
        assert_eq!(std::fs::read(&download).unwrap(), body);

        let manager = crate::connection_manager::ConnectionManager::new();
        manager
            .create_sftp_connection("files".into(), sftp_config(&cfg))
            .await
            .unwrap();
        assert!(crate::remote_editor::write_file(
            &manager,
            "files",
            &path,
            b"changed through editor\r\n"
        )
        .await
        .unwrap());
        assert_eq!(
            crate::remote_editor::read_file(&manager, "files", &path)
                .await
                .unwrap()
                .unwrap(),
            b"changed through editor\r\n"
        );
        {
            let map = manager.get_sftp_connection().await;
            let guard = map.read().await;
            let standalone = guard.get("files").unwrap();
            let sessions = standalone
                .prepare_upload_transfer_sessions(upload.to_str().unwrap(), &cancel)
                .await
                .unwrap();
            assert_eq!(
                sessions.len(),
                2,
                "parallel standalone SFTP must rebuild all {hops} hops"
            );
            SshClient::close_extra_sessions(sessions.into_iter().skip(1).collect()).await;
            standalone
                .upload_file(upload.to_str().unwrap(), &remote)
                .await
                .unwrap();
            standalone
                .download_file(&remote, download.to_str().unwrap())
                .await
                .unwrap();
            assert_eq!(std::fs::read(&download).unwrap(), body);
        }
        manager.close_sftp_connection("files").await.unwrap();
        client.disconnect().await.unwrap();
    }
}

#[tokio::test]
#[ignore = "requires disposable Docker OpenSSH fixtures"]
async fn encrypted_keys_wrong_passphrase_skip_missing_key_and_hop_failure() {
    let mut cfg = config(2);
    cfg.auth_method = auth("target-locked", "target");
    let error = connect(&cfg).await.err().unwrap();
    let challenge = error.downcast_ref::<AuthRequired>().unwrap();
    assert_eq!(challenge.endpoint, "target");
    assert_eq!(challenge.reason, "encrypted_key");
    let AuthMethod::AutoKey { options } = &mut cfg.auth_method else {
        unreachable!()
    };
    options.replies.push(AuthReply {
        endpoint: "target".into(),
        key_path: key("target-locked"),
        passphrase: Some("wrong".into()),
        ..Default::default()
    });
    let error = connect(&cfg).await.err().unwrap();
    assert_eq!(
        error.downcast_ref::<AuthRequired>().unwrap().reason,
        "incorrect_passphrase"
    );
    let AuthMethod::AutoKey { options } = &mut cfg.auth_method else {
        unreachable!()
    };
    options.replies[0].passphrase = Some("fixture-passphrase".into());
    let mut client = connect(&cfg).await.unwrap();
    let sessions = client
        .open_extra_transfer_sessions(1, CHANNEL_WINDOW_SIZE, &CancellationToken::new())
        .await;
    assert_eq!(
        sessions.len(),
        1,
        "temporary unlock must be available to this session's transfers"
    );
    SshClient::close_extra_sessions(sessions).await;
    client.disconnect().await.unwrap();
    assert!(
        client.config.is_none(),
        "disconnect must discard unlock replies"
    );
    let AuthMethod::AutoKey { options } = &mut cfg.auth_method else {
        unreachable!()
    };
    options.identity_files = Some(vec![key("missing"), key("target-locked"), key("target")]);
    options.replies[0].skip = true;
    options.replies[0].passphrase = None;
    connect(&cfg).await.unwrap().disconnect().await.unwrap();
    cfg.tunnel.as_mut().unwrap().auth_method = auth("target-locked", "jump 2");
    let error = connect(&cfg).await.err().unwrap();
    assert_eq!(
        error.downcast_ref::<AuthRequired>().unwrap().endpoint,
        "jump 2"
    );
}

#[tokio::test]
#[ignore = "requires disposable Docker OpenSSH fixtures"]
async fn remembered_passphrase_reconnects_with_the_same_key_file_contents() {
    use super::passphrase_store::PassphraseAttempt;
    use crate::ConnectionManager;

    let dir = tempfile::tempdir().unwrap();
    let vault = dir.path().join("passphrases");
    let mut cfg = config(2);
    cfg.auth_method = auth("target-locked", "target");
    let locked = connect(&cfg).await.err().unwrap();
    let challenge = locked.downcast_ref::<AuthRequired>().unwrap();
    let attempt = PassphraseAttempt::for_test(vault.clone());
    let AuthMethod::AutoKey { options } = &mut cfg.auth_method else {
        unreachable!()
    };
    options.passphrases = Some(attempt.clone());
    options.replies.push(AuthReply {
        endpoint: challenge.endpoint.clone(),
        key_path: challenge.key_path.clone(),
        key_digest: Some(challenge.key_digest.clone()),
        managed_key_id: None,
        attempt_id: None,
        passphrase: Some("wrong".into()),
        remember: true,
        skip: false,
    });
    let error = connect(&cfg).await.err().unwrap();
    assert_eq!(
        error.downcast_ref::<AuthRequired>().unwrap().reason,
        "incorrect_passphrase"
    );
    assert!(attempt.load(&challenge.key_digest).is_none());
    assert!(!vault.exists());

    let AuthMethod::AutoKey { options } = &mut cfg.auth_method else {
        unreachable!()
    };
    options.replies[0].passphrase = Some("fixture-passphrase".into());
    let mut first = connect(&cfg).await.unwrap();
    first.disconnect().await.unwrap();
    assert!(!attempt.save().await.failed);

    let copy = dir.path().join("copied-key");
    std::fs::copy(&challenge.key_path, &copy).unwrap();
    let AuthMethod::AutoKey { options } = &mut cfg.auth_method else {
        unreachable!()
    };
    options.endpoint = "different connection".into();
    options.replies.clear();
    options.passphrases = Some(PassphraseAttempt::for_test(vault.clone()));
    options.identity_files = Some(vec![copy.to_string_lossy().into_owned()]);

    let manager = ConnectionManager::new();
    manager
        .create_sftp_connection("remembered".into(), sftp_config(&cfg))
        .await
        .unwrap();
    manager.close_sftp_connection("remembered").await.unwrap();

    // Same private key with different file bytes must request consent again.
    let text = std::fs::read_to_string(&copy).unwrap();
    std::fs::write(&copy, text.replace('\n', "\r\n")).unwrap();
    let changed = connect(&cfg).await.err().unwrap();
    let changed = changed.downcast_ref::<AuthRequired>().unwrap();
    assert_eq!(changed.reason, "encrypted_key");
    assert_ne!(changed.key_digest, challenge.key_digest);
}

#[cfg(unix)]
struct AgentProcess(std::process::Child);
#[cfg(unix)]
impl Drop for AgentProcess {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[cfg(unix)]
async fn start_agent(socket: &std::path::Path, identities: &[&str]) -> AgentProcess {
    assert!(
        !identities.is_empty(),
        "ssh-add needs explicit fixture keys"
    );
    let agent = AgentProcess(
        std::process::Command::new("ssh-agent")
            .args(["-D", "-a"])
            .arg(socket)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap(),
    );
    for _ in 0..100 {
        if socket.exists() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(std::process::Command::new("ssh-add")
        .env("SSH_AUTH_SOCK", socket)
        .args(identities.iter().copied().map(key))
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .unwrap()
        .success());
    agent
}

#[cfg(unix)]
#[tokio::test]
#[ignore = "requires local ssh-agent and disposable Docker OpenSSH fixtures"]
async fn real_agent_public_only_identity_constraints_and_file_fallback() {
    let dir = tempfile::tempdir().unwrap();
    let socket = dir.path().join("agent.sock");
    let _agent = start_agent(&socket, &["target"]).await;
    let mut cfg = config(0);
    let AuthMethod::AutoKey { options } = &mut cfg.auth_method else {
        unreachable!()
    };
    options.identity_agent = Some(socket.to_string_lossy().into_owned());
    options.identity_files = Some(vec![key("target.pub")]);
    connect(&cfg).await.unwrap().disconnect().await.unwrap();
    let AuthMethod::AutoKey { options } = &mut cfg.auth_method else {
        unreachable!()
    };
    options.identity_files = Some(vec![]); // none + IdentitiesOnly must refuse the unrelated agent key
    assert!(connect(&cfg).await.is_err());
    let AuthMethod::AutoKey { options } = &mut cfg.auth_method else {
        unreachable!()
    };
    options.identities_only = false;
    connect(&cfg).await.unwrap().disconnect().await.unwrap();
    let AuthMethod::AutoKey { options } = &mut cfg.auth_method else {
        unreachable!()
    };
    options.identity_files = Some(vec![key("target")]);
    options.identity_agent = Some(
        dir.path()
            .join("missing-agent")
            .to_string_lossy()
            .into_owned(),
    );
    connect(&cfg).await.unwrap().disconnect().await.unwrap();
}

#[cfg(unix)]
#[tokio::test]
#[ignore = "requires disposable Docker OpenSSH fixtures"]
async fn agent_refusing_signature_falls_back_to_local_private_key() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let dir = tempfile::tempdir().unwrap();
    let socket = dir.path().join("refusing-agent.sock");
    let listener = tokio::net::UnixListener::bind(&socket).unwrap();
    let key = russh::keys::load_secret_key(key("target"), None).unwrap();
    let blob = key.public_key().to_bytes().unwrap();
    let signed = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let sign_count = signed.clone();
    let server = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        while let Ok(size) = stream.read_u32().await {
            let mut packet = vec![0u8; size as usize];
            stream.read_exact(&mut packet).await.unwrap();
            let reply = if packet[0] == 11 {
                let mut out = vec![12];
                out.extend(1u32.to_be_bytes());
                out.extend((blob.len() as u32).to_be_bytes());
                out.extend(&blob);
                out.extend(0u32.to_be_bytes());
                out
            } else {
                if packet[0] == 13 {
                    sign_count.fetch_add(1, Ordering::Relaxed);
                }
                vec![5]
            };
            stream.write_u32(reply.len() as u32).await.unwrap();
            stream.write_all(&reply).await.unwrap();
        }
    });
    let mut cfg = config(0);
    let AuthMethod::AutoKey { options } = &mut cfg.auth_method else {
        unreachable!()
    };
    options.identity_agent = Some(socket.to_string_lossy().into_owned());
    connect(&cfg).await.unwrap().disconnect().await.unwrap();
    assert_eq!(signed.load(Ordering::Relaxed), 1);
    server.abort();
}

#[cfg(unix)]
#[tokio::test]
#[ignore = "requires local ssh-agent and disposable Docker OpenSSH fixtures"]
async fn rsa_agent_keeps_legacy_algorithm_fallback() {
    let mut cfg = config(0);
    cfg.username = "legacyrsa".into();
    cfg.auth_method = auth("legacyrsa", "target");
    // This account accepts only ssh-rsa. First authenticate with the local
    // key before loading that same key into the agent.
    connect(&cfg).await.unwrap().disconnect().await.unwrap();

    let dir = tempfile::tempdir().unwrap();
    let socket = dir.path().join("agent.sock");
    let _agent = start_agent(&socket, &["legacyrsa"]).await;

    for files in [vec![key("legacyrsa")], vec![key("legacyrsa.pub")], vec![]] {
        let AuthMethod::AutoKey { options } = &mut cfg.auth_method else {
            unreachable!()
        };
        options.identity_agent = Some(socket.to_string_lossy().into_owned());
        options.identities_only = !files.is_empty();
        options.identity_files = Some(files);
        connect(&cfg).await.unwrap().disconnect().await.unwrap();
    }
}

#[cfg(unix)]
fn rsa_route(username: &str, jump: bool, agent: Option<&str>, files: &[&str]) -> SshConfig {
    let mut cfg = config(usize::from(jump));
    let (user, auth) = if let Some(first) = &mut cfg.tunnel {
        (&mut first.username, &mut first.auth_method)
    } else {
        (&mut cfg.username, &mut cfg.auth_method)
    };
    *user = username.into();
    let AuthMethod::AutoKey { options } = auth else {
        unreachable!()
    };
    options.identity_agent = Some(agent.unwrap_or("none").into());
    options.identity_files = Some(
        files
            .iter()
            .map(|name| {
                if agent.is_some() && *name != "target-locked" {
                    key(&format!("{name}.pub"))
                } else {
                    key(name)
                }
            })
            .collect(),
    );
    cfg
}

#[cfg(unix)]
#[tokio::test]
#[ignore = "requires local ssh-agent and disposable Docker OpenSSH fixtures"]
async fn two_rejected_rsa_keys_leave_room_for_interactive_unlock() {
    use std::sync::atomic::AtomicUsize;
    let dir = tempfile::tempdir().unwrap();
    let socket = dir.path().join("agent.sock");
    let _agent = start_agent(&socket, &["rsa512", "rsa256"]).await;
    for jump in [false, true] {
        for agent in [None, socket.to_str()] {
            let cfg = rsa_route(
                "target",
                jump,
                agent,
                &["rsa256", "rsa512", "target-locked"],
            );
            let prompts = Arc::new(AtomicUsize::new(0));
            let count = prompts.clone();
            let sink: auth_prompt::PromptSink = Arc::new(move |event| {
                if let auth_prompt::PromptEvent::Ask(request) = event {
                    let unlock = request.unlock.as_ref().unwrap();
                    assert_eq!(unlock.key_path, key("target-locked"));
                    assert_eq!(unlock.endpoint, if jump { "jump 1" } else { "target" });
                    assert_eq!(count.fetch_add(1, Ordering::SeqCst), 0);
                    assert!(auth_prompt::respond(
                        &request.id,
                        Some(vec!["fixture-passphrase".into(), "once".into()])
                    ));
                }
                Ok(())
            });
            let mut client = SshClient::new();
            client
                .connect_with_prompt(&cfg, Some(sink))
                .await
                .unwrap_or_else(|e| panic!("jump={jump}, agent={}: {e}", agent.is_some()));
            assert_eq!(prompts.load(Ordering::SeqCst), 1);
            client.disconnect().await.unwrap();
        }
    }
}

#[cfg(unix)]
#[tokio::test]
#[ignore = "requires local ssh-agent and disposable Docker OpenSSH fixtures"]
async fn rsa_retries_rotate_identities_within_six_attempts() {
    let dir = tempfile::tempdir().unwrap();
    let socket = dir.path().join("agent.sock");
    let _agent = start_agent(&socket, &["legacyrsa", "rsa512", "rsa256"]).await;

    // Two SHA-2 rounds fit three keys. Legacy needs a third round until
    // russh exposes the account policy (#452). Keep MaxAuthTries at six.
    for (username, mut files) in [
        ("rsa512", vec!["legacyrsa", "rsa512", "rsa256"]),
        ("rsa256", vec!["legacyrsa", "rsa512", "rsa256"]),
        ("legacyrsa", vec!["legacyrsa", "rsa512"]),
    ] {
        for _ in 0..files.len() {
            for jump in [false, true] {
                for agent in [None, socket.to_str()] {
                    let cfg = rsa_route(username, jump, agent, &files);
                    let mut client = connect(&cfg).await.unwrap_or_else(|e| {
                        panic!(
                            "{username}, {files:?}, jump={jump}, agent={}: {e}",
                            agent.is_some()
                        )
                    });
                    client.disconnect().await.unwrap();
                }
            }
            files.rotate_left(1);
        }
    }
}

#[cfg(unix)]
#[tokio::test]
#[ignore = "requires local ssh-agent and disposable Docker OpenSSH fixtures"]
async fn a_matching_first_signature_avoids_an_unrelated_unlock_for_ssh_and_sftp() {
    let dir = tempfile::tempdir().unwrap();
    let socket = dir.path().join("agent.sock");
    let _agent = start_agent(&socket, &["rsa256"]).await;
    for (username, agent) in [("rsa512", None), ("rsa256", socket.to_str())] {
        let cfg = rsa_route(username, false, agent, &[username, "target-locked"]);
        // No prompt sink. Asking for a passphrase would return AuthRequired.
        check_ssh_and_sftp(&cfg, None).await;
    }
}

#[cfg(unix)]
#[tokio::test]
#[ignore = "requires local ssh-agent and disposable Docker OpenSSH fixtures"]
async fn skipping_an_unrelated_locked_key_allows_rsa_fallback_for_ssh_and_sftp() {
    let dir = tempfile::tempdir().unwrap();
    let socket = dir.path().join("agent.sock");
    let _agent = start_agent(&socket, &["rsa512"]).await;
    // The account requires the opposite of the signer's first choice. Until
    // #452, standalone callers can get a challenge before the second round.
    for (username, agent) in [("rsa256", None), ("rsa512", socket.to_str())] {
        let mut cfg = rsa_route(username, false, agent, &[username, "target-locked"]);
        let error = connect(&cfg).await.err().expect("expected unlock request");
        let challenge = error.downcast_ref::<AuthRequired>().unwrap();
        assert_eq!(challenge.key_path, key("target-locked"));
        let AuthMethod::AutoKey { options } = &mut cfg.auth_method else {
            unreachable!()
        };
        options.replies.push(AuthReply {
            endpoint: challenge.endpoint.clone(),
            key_path: challenge.key_path.clone(),
            key_digest: Some(challenge.key_digest.clone()),
            skip: true,
            ..Default::default()
        });
        check_ssh_and_sftp(&cfg, None).await;
    }
}

/// All authentication after import uses restored vault records. The target
/// deliberately omits its saved passphrase to exercise the interactive retry;
/// both bastions and the standalone SFTP connection also use managed IDs.
#[tokio::test]
#[ignore = "requires disposable Docker OpenSSH fixtures"]
async fn managed_keys_restore_and_authenticate_ssh_and_standalone_sftp_via_two_hops() {
    use crate::managed_keys::{ManagedAuth, Vault};
    let dir = tempfile::tempdir().unwrap();
    let origin = Vault::for_test(dir.path().join("a/vault.enc"), [11; 32]);
    let destination = Vault::for_test(dir.path().join("b/vault.enc"), [22; 32]);
    let import = |name, phrase: Option<&str>| {
        origin
            .import(
                std::fs::read_to_string(key(name)).unwrap(),
                name.into(),
                phrase.map(String::from),
                false,
                true,
                None,
            )
            .unwrap()
            .id
    };
    let target_id = import("target-locked", Some("fixture-passphrase"));
    let first_id = import("jumpone", None);
    let second_id = import("jumptwo", None);
    destination
        .restore_missing(
            "restore",
            origin.snapshot(false).unwrap().keys.into_values().collect(),
        )
        .unwrap();
    let managed = |id: &str, endpoint: &str, phrase: Option<&str>| {
        let reply = phrase.map(|p| AuthReply {
            endpoint: endpoint.into(),
            managed_key_id: Some(id.into()),
            attempt_id: Some("managed-attempt".into()),
            key_path: id.into(),
            key_digest: Some(id.into()),
            passphrase: Some(p.into()),
            ..Default::default()
        });
        AuthMethod::ManagedKey {
            id: id.into(),
            revision: destination.revision_for_key(id).unwrap(),
            runtime: Some(ManagedAuth::new(
                destination.clone(),
                "managed-attempt".into(),
                endpoint.into(),
                reply,
                None,
            )),
        }
    };
    let mut cfg = config(2);
    let second = cfg.tunnel.as_mut().unwrap();
    second.auth_method = managed(&second_id, "jump 2", None);
    second.via.as_mut().unwrap().auth_method = managed(&first_id, "jump 1", None);
    cfg.auth_method = managed(&target_id, "target", None);
    let error = connect(&cfg).await.err().unwrap();
    let prompt = error.downcast_ref::<AuthRequired>().unwrap();
    assert_eq!(prompt.managed_key_id.as_deref(), Some(target_id.as_str()));
    assert_eq!(prompt.endpoint, "target");
    cfg.auth_method = managed(&target_id, "target", Some("fixture-passphrase"));
    let mut client = connect(&cfg).await.unwrap();
    assert_eq!(
        client.execute_command("whoami").await.unwrap().trim(),
        "target"
    );
    client.disconnect().await.unwrap();
    let manager = crate::ConnectionManager::new();
    manager
        .create_sftp_connection("managed-files".into(), sftp_config(&cfg))
        .await
        .unwrap();
    let file = "/home/target/managed-key-sftp.txt";
    assert!(
        crate::remote_editor::write_file(&manager, "managed-files", file, b"managed")
            .await
            .unwrap()
    );
    assert_eq!(
        crate::remote_editor::read_file(&manager, "managed-files", file)
            .await
            .unwrap()
            .unwrap(),
        b"managed"
    );
    manager
        .close_sftp_connection("managed-files")
        .await
        .unwrap();
}
