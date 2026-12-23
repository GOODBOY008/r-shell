#[cfg(test)]
#[allow(clippy::module_inception)]
mod tests {
    use crate::ssh::{AuthMethod, SshClient, SshConfig};
    use std::sync::Arc;
    use tokio::sync::RwLock;

    // Test credentials - Replace with your own test server credentials
    const TEST_HOST: &str = "localhost"; // Replace with your test SSH server
    const TEST_USERNAME: &str = "testuser"; // Replace with your test username
    const TEST_PASSWORD: &str = "testpass"; // Replace with your test password
    const TEST_PORT: u16 = 22;

    fn create_test_config() -> SshConfig {
        SshConfig {
            host: TEST_HOST.to_string(),
            port: TEST_PORT,
            username: TEST_USERNAME.to_string(),
            auth_method: AuthMethod::Password {
                password: TEST_PASSWORD.to_string(),
            },
            compression: true,
            keepalive_interval: None,
            keepalive_max: None,
            proxy: None,
            host_key_policy: crate::ssh::HostKeyPolicy::default(),
            require_known_host_key: false,
            connect_timeout: 3,
            tunnel: None,
            terminal_only: false,
            x11: None,
        }
    }

    // Unit test - doesn't require external SSH server
    #[test]
    fn test_ssh_config_creation() {
        let config = create_test_config();
        assert_eq!(config.host, "localhost");
        assert_eq!(config.port, 22);
        assert_eq!(config.username, "testuser");
        assert!(config.tunnel.is_none());
    }

    #[tokio::test]
    async fn jump_tcp_only_dials_addresses_in_the_requested_family() {
        use crate::ssh::{connect_ssh_tcp, AddressFamily};
        use tokio::net::TcpListener;

        let v4 = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let v6 = TcpListener::bind(("::1", 0)).await.unwrap();
        let a = v4.local_addr().unwrap();
        let b = v6.local_addr().unwrap();
        for (addresses, family, expected) in [
            ([a, b], None, a),
            ([a, b], Some(AddressFamily::Inet6), b),
            ([b, a], Some(AddressFamily::Inet), a),
        ] {
            let stream = connect_ssh_tcp(addresses.as_slice(), family).await.unwrap();
            assert_eq!(stream.peer_addr().unwrap(), expected);
        }
        let mapped = std::net::Ipv4Addr::LOCALHOST.to_ipv6_mapped();
        for (address, family) in [
            (a, AddressFamily::Inet6),
            (b, AddressFamily::Inet),
            ((mapped, a.port()).into(), AddressFamily::Inet6),
        ] {
            let err = connect_ssh_tcp(address, Some(family)).await.unwrap_err();
            assert_eq!(err.kind(), std::io::ErrorKind::AddrNotAvailable);
        }
        // Even if every matching address fails, the reachable IPv4 address
        // must not be used as an IPv6 fallback.
        let mut unreachable = b;
        unreachable.set_port(0);
        let addresses = [unreachable, a];
        assert!(
            connect_ssh_tcp(addresses.as_slice(), Some(AddressFamily::Inet6))
                .await
                .is_err()
        );
    }

    // Unit test - tunnel config carries the jump host credentials
    #[test]
    fn test_tunnel_config_creation() {
        let config = SshConfig {
            host_key_policy: crate::ssh::HostKeyPolicy::default(),
            require_known_host_key: false,
            connect_timeout: 3,
            tunnel: Some(crate::ssh::TunnelConfig {
                via: None,
                options: None,
                host: "bastion.example.com".to_string(),
                port: 2222,
                username: "jumpuser".to_string(),
                auth_method: AuthMethod::Password {
                    password: "jumppass".to_string(),
                },
            }),
            ..create_test_config()
        };

        let tunnel = config.tunnel.as_ref().unwrap();
        assert_eq!(tunnel.host, "bastion.example.com");
        assert_eq!(tunnel.port, 2222);
        assert_eq!(tunnel.username, "jumpuser");
    }

    // Note: The following tests are integration tests that require running SSH
    // fixture containers. They are marked as ignored to prevent CI failures.
    // To run the whole suite: pnpm test:e2e (scripts/e2e-docker.sh — builds
    // and starts the fixtures, wires the RSHELL_TEST_* endpoints, cleans stale
    // known_hosts entries) — or start a server manually and run
    // cargo test -- --ignored --nocapture.

    #[tokio::test]
    #[ignore]
    async fn test_ssh_connection() {
        let client = Arc::new(RwLock::new(SshClient::new()));
        let mut client_write = client.write().await;
        let config = create_test_config();

        let result = client_write.connect(&config).await;

        assert!(
            result.is_ok(),
            "SSH connection should succeed: {:?}",
            result.err()
        );

        // Disconnect
        let disconnect_result = client_write.disconnect().await;
        assert!(disconnect_result.is_ok(), "Disconnect should succeed");
    }

    #[tokio::test]
    #[ignore]
    async fn test_execute_command() {
        let client = Arc::new(RwLock::new(SshClient::new()));
        let mut client_write = client.write().await;
        let config = create_test_config();

        // Connect
        client_write
            .connect(&config)
            .await
            .expect("Failed to connect");

        // Execute command
        let output = client_write
            .execute_command("echo 'test'")
            .await
            .expect("Failed to execute command");

        assert!(
            output.contains("test"),
            "Command output should contain 'test'"
        );

        // Disconnect
        client_write.disconnect().await.ok();
    }

    #[tokio::test]
    #[ignore]
    async fn test_invalid_credentials() {
        let client = Arc::new(RwLock::new(SshClient::new()));
        let mut client_write = client.write().await;

        let config = SshConfig {
            host: TEST_HOST.to_string(),
            port: TEST_PORT,
            username: TEST_USERNAME.to_string(),
            auth_method: AuthMethod::Password {
                password: "wrongpassword".to_string(),
            },
            compression: true,
            keepalive_interval: None,
            keepalive_max: None,
            proxy: None,
            host_key_policy: crate::ssh::HostKeyPolicy::default(),
            require_known_host_key: false,
            connect_timeout: 3,
            tunnel: None,
            terminal_only: false,
            x11: None,
        };

        let result = client_write.connect(&config).await;

        assert!(
            result.is_err(),
            "Connection with invalid password should fail"
        );
    }

    #[tokio::test]
    #[ignore]
    async fn test_get_system_stats() {
        let client = Arc::new(RwLock::new(SshClient::new()));
        let mut client_write = client.write().await;
        let config = create_test_config();

        // Connect
        client_write
            .connect(&config)
            .await
            .expect("Failed to connect");

        // Get CPU usage
        let cpu_output = client_write
            .execute_command("top -bn1 | grep 'Cpu(s)' | awk '{print $2}' | cut -d'%' -f1")
            .await;
        assert!(cpu_output.is_ok(), "Should get CPU stats");

        // Get memory usage
        let mem_output = client_write
            .execute_command("free | grep Mem | awk '{print ($3/$2) * 100.0}'")
            .await;
        assert!(mem_output.is_ok(), "Should get memory stats");

        // Disconnect
        client_write.disconnect().await.ok();
    }

    #[tokio::test]
    #[ignore]
    async fn test_process_list() {
        let client = Arc::new(RwLock::new(SshClient::new()));
        let mut client_write = client.write().await;
        let config = create_test_config();

        // Connect
        client_write
            .connect(&config)
            .await
            .expect("Failed to connect");

        // Get process list
        let output = client_write
            .execute_command("ps aux --sort=-%cpu | head -10")
            .await
            .expect("Failed to get process list");

        assert!(!output.is_empty(), "Process list should not be empty");
        assert!(
            output.contains("PID") || output.contains("USER"),
            "Output should contain process info"
        );

        // Disconnect
        client_write.disconnect().await.ok();
    }

    // ============ Passwordless-host integration tests (issue #122) ============
    // Fixture: src-tauri/docker/empty-password-sshd/Dockerfile — an Alpine
    // OpenSSH server with user 'pi' whose password is EMPTY and
    // PermitEmptyPasswords enabled, mirroring the Raspberry Pi style devices
    // users report. Build & run:
    //   docker build -t rshell-empty-pass-sshd src-tauri/docker/empty-password-sshd
    //   docker run -d --name rshell-sshd-empty -p 2222:22 rshell-empty-pass-sshd
    // (scripts/e2e-docker.sh publishes it on 2223 and overrides via RSHELL_EMPTY_PASS_PORT)
    // The endpoint is overridable via RSHELL_EMPTY_PASS_HOST /
    // RSHELL_EMPTY_PASS_PORT (mirrors the RSHELL_TEST_SSH_* pattern).
    //
    // Note on coverage: authenticate_session sends the blank password request
    // first (PermitEmptyPasswords hosts accept it directly), then falls back
    // to the SSH "none" method for hosts that need no credentials at all.
    // OpenSSH cannot be configured to reject a blank password while GRANTING
    // "none" — empty-password accounts grant "none" together with
    // PermitEmptyPasswords, and an explicit AuthenticationMethods list makes
    // sshd disconnect on the blank password itself — so the "none" fallback
    // branch has no OpenSSH fixture and is kept deliberately simple.
    fn empty_password_endpoint() -> (String, u16) {
        let host =
            std::env::var("RSHELL_EMPTY_PASS_HOST").unwrap_or_else(|_| "127.0.0.1".to_string());
        let port = std::env::var("RSHELL_EMPTY_PASS_PORT")
            .ok()
            .and_then(|p| p.parse().ok())
            .unwrap_or(2222);
        (host, port)
    }

    const EMPTY_PASS_USER: &str = "pi";

    fn empty_password_config(host: &str, port: u16, password: &str) -> SshConfig {
        SshConfig {
            host: host.to_string(),
            port,
            username: EMPTY_PASS_USER.to_string(),
            auth_method: AuthMethod::Password {
                password: password.to_string(),
            },
            compression: true,
            keepalive_interval: None,
            keepalive_max: None,
            proxy: None,
            host_key_policy: crate::ssh::HostKeyPolicy::default(),
            require_known_host_key: false,
            connect_timeout: 3,
            tunnel: None,
            terminal_only: false,
            x11: None,
        }
    }

    // The exact path r-shell takes for a stored connection with a blank
    // password: authenticate_session sends the empty-password request first;
    // hosts with PermitEmptyPasswords accept it directly.
    #[tokio::test]
    #[ignore]
    async fn test_empty_password_connect() {
        let (host, port) = empty_password_endpoint();
        let client = Arc::new(RwLock::new(SshClient::new()));
        let mut client_write = client.write().await;

        let result = client_write
            .connect(&empty_password_config(&host, port, ""))
            .await;

        assert!(
            result.is_ok(),
            "Blank-password connect should succeed: {:?}",
            result.err()
        );

        client_write.disconnect().await.ok();
    }

    // Control group: a wrong password must still be rejected by the server,
    // proving the empty-password success above is meaningful.
    #[tokio::test]
    #[ignore]
    async fn test_empty_password_host_rejects_wrong_password() {
        let (host, port) = empty_password_endpoint();
        let client = Arc::new(RwLock::new(SshClient::new()));
        let mut client_write = client.write().await;

        let result = client_write
            .connect(&empty_password_config(&host, port, "definitely-wrong"))
            .await;

        assert!(
            result.is_err(),
            "Wrong password should not authenticate on an empty-password host"
        );
    }
}

#[cfg(test)]
mod shell_integration_tests {
    use crate::sftp_client::list_sftp_dir;
    use crate::ssh::{
        bash_shell_integration_command, bash_version_from_probe, remote_shell_from_probe,
        shell_integration_command, zsh_version_from_probe, AuthMethod, BashVersion, PtySession,
        RemoteShell, SshClient, SshConfig, TunnelConfig,
    };
    use std::time::Duration;
    use tokio::time::{timeout, Instant};

    /// Test SSH server endpoint, overridable for local runs (e.g. a container
    /// mapped to 127.0.0.1:2222). The tunnelled test uses the same server as
    /// both jump host and final target.
    fn test_server_endpoint() -> (String, u16) {
        let host =
            std::env::var("RSHELL_TEST_SSH_HOST").unwrap_or_else(|_| "rshell-test-ssh".to_string());
        let port = std::env::var("RSHELL_TEST_SSH_PORT")
            .ok()
            .and_then(|p| p.parse().ok())
            .unwrap_or(22);
        (host, port)
    }

    /// Final-target endpoint as seen *from inside the jump host*: the same
    /// server, but on its internal SSH port. When the test server is reachable
    /// from the host on a forwarded port (e.g. 127.0.0.1:2222 → container 22),
    /// the tunnel target must still use the in-container port 22.
    fn test_target_endpoint(jump_host: &str) -> (String, u16) {
        let port = std::env::var("RSHELL_TEST_TARGET_PORT")
            .ok()
            .and_then(|p| p.parse().ok())
            .unwrap_or(22);
        (jump_host.to_string(), port)
    }

    #[test]
    fn parses_major_and_minor_from_bash_probe_results() {
        assert_eq!(
            bash_version_from_probe("__RSHELL_BASH_VERSION__5.2.37(1)-release"),
            Some(BashVersion { major: 5, minor: 2 })
        );
        assert_eq!(
            bash_version_from_probe("profile output\n__RSHELL_BASH_VERSION__4.4.20(1)-release"),
            Some(BashVersion { major: 4, minor: 4 })
        );
        assert_eq!(
            bash_version_from_probe("__RSHELL_BASH_VERSION__5.1.0"),
            Some(BashVersion { major: 5, minor: 1 })
        );
    }

    #[test]
    fn rejects_missing_or_malformed_bash_probe_results() {
        for output in [
            "__RSHELL_BASH_VERSION__",
            "__RSHELL_BASH_VERSION__five.two",
            "__RSHELL_BASH_VERSION__5",
            "5.2.37",
        ] {
            assert_eq!(bash_version_from_probe(output), None, "output: {output:?}");
        }
    }

    #[test]
    fn detects_zsh_from_the_combined_version_probe() {
        assert_eq!(
            zsh_version_from_probe("__RSHELL_BASH_VERSION____RSHELL_ZSH_VERSION__5.9"),
            Some("5.9")
        );
        assert_eq!(
            remote_shell_from_probe("__RSHELL_BASH_VERSION____RSHELL_ZSH_VERSION__5.9"),
            Some(RemoteShell::Zsh)
        );
    }

    #[test]
    fn prefers_bash_when_both_version_variables_are_set() {
        assert_eq!(
            remote_shell_from_probe("__RSHELL_BASH_VERSION__5.2.15__RSHELL_ZSH_VERSION__5.9"),
            Some(RemoteShell::Bash(BashVersion { major: 5, minor: 2 }))
        );
    }

    #[test]
    fn does_not_detect_unsupported_or_missing_shells() {
        for output in [
            "",
            "__RSHELL_BASH_VERSION____RSHELL_ZSH_VERSION__",
            "__RSHELL_ZSH_VERSION__",
        ] {
            assert_eq!(remote_shell_from_probe(output), None, "output: {output:?}");
        }
    }

    #[test]
    fn zsh_integration_installs_precmd_hook_and_emits_osc_7() {
        let command = String::from_utf8(shell_integration_command(RemoteShell::Zsh)).unwrap();
        assert!(command.starts_with(" stty echo;"));
        assert!(command.contains("precmd_functions+=(__rshell_report_cwd)"));
        assert!(command.contains("]7;file://"));
        assert!(command.ends_with('\n'));
    }

    #[cfg(unix)]
    #[test]
    fn installed_prompt_hooks_round_trip_cwd_in_real_shells() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let paths = [("ordinary", "ordinary"), ("空 格%#?", "空%20格%25%23%3F")];
        for (name, _) in paths {
            std::fs::create_dir(root.join(name)).unwrap();
        }

        let bash = RemoteShell::Bash(BashVersion { major: 3, minor: 2 });
        for (program, shell, hook) in [
            ("bash", bash, "\"$PROMPT_COMMAND\""),
            ("zsh", RemoteShell::Zsh, "\"${precmd_functions[@]}\""),
        ] {
            let mut script = String::from_utf8(shell_integration_command(shell)).unwrap();
            script.push_str(hook);
            for (name, encoded_name) in paths {
                let cwd = root.join(name);
                let output = std::process::Command::new(program)
                    .args(["-c", &script])
                    .current_dir(&cwd)
                    .env_clear()
                    .env("HOSTNAME", "rshell.test")
                    .env("ZDOTDIR", &root)
                    .output();
                let output = match output {
                    // macOS ships both shells. Other Unix hosts may have only one.
                    Err(err)
                        if !cfg!(target_os = "macos")
                            && err.kind() == std::io::ErrorKind::NotFound =>
                    {
                        break
                    }
                    result => result.unwrap(),
                };
                assert!(output.status.success(), "{program}: {:?}", output.stderr);
                let stdout = String::from_utf8(output.stdout).unwrap();
                let path = stdout
                    .strip_prefix("\r\x1b[2K\x1b]7;file://rshell.test")
                    .and_then(|s| s.strip_suffix("\x1b\\"))
                    .unwrap_or_else(|| panic!("{program} emitted {stdout:?}"));
                assert!(path.ends_with(encoded_name), "{program} emitted {path:?}");
                let decoded = percent_encoding::percent_decode_str(path)
                    .decode_utf8()
                    .unwrap();
                assert_eq!(decoded.as_ref(), cwd.to_str().unwrap(), "{program}");
            }
        }
    }

    #[test]
    fn uses_scalar_prompt_command_before_bash_5_1() {
        for version in [
            BashVersion { major: 3, minor: 2 },
            BashVersion { major: 4, minor: 4 },
            BashVersion { major: 5, minor: 0 },
        ] {
            let command = String::from_utf8(bash_shell_integration_command(version)).unwrap();
            assert!(command.contains("PROMPT_COMMAND+=$'\\n__rshell_report_cwd'"));
            assert!(!command.contains("PROMPT_COMMAND=(\"${PROMPT_COMMAND[@]}\""));
        }
    }

    #[test]
    fn uses_prompt_command_array_from_bash_5_1() {
        for version in [
            BashVersion { major: 5, minor: 1 },
            BashVersion { major: 5, minor: 2 },
            BashVersion { major: 6, minor: 0 },
        ] {
            let command = String::from_utf8(bash_shell_integration_command(version)).unwrap();
            assert!(
                command.contains("PROMPT_COMMAND=(\"${PROMPT_COMMAND[@]}\" __rshell_report_cwd)")
            );
        }
    }

    #[test]
    fn shell_integration_restores_echo_and_emits_osc_7() {
        for version in [
            BashVersion { major: 4, minor: 4 },
            BashVersion { major: 5, minor: 2 },
        ] {
            let command = bash_shell_integration_command(version);
            assert!(command.starts_with(b" stty echo;"));
            assert!(!command
                .windows(b"history -d".len())
                .any(|window| window == b"history -d"));
            assert!(command
                .windows(b"]7;file://".len())
                .any(|window| window == b"]7;file://"));
            assert!(command.ends_with(b"\n"));
        }
    }

    async fn read_until(pty: &PtySession, needle: &[u8]) -> Vec<u8> {
        let deadline = Instant::now() + Duration::from_secs(10);
        let mut output = Vec::new();
        while !output.windows(needle.len()).any(|window| window == needle) {
            let remaining = deadline.saturating_duration_since(Instant::now());
            assert!(!remaining.is_zero(), "timed out waiting for PTY output");
            let chunk = timeout(remaining, async { pty.output_rx.lock().await.recv().await })
                .await
                .expect("timed out waiting for PTY output")
                .expect("PTY output channel closed");
            output.extend_from_slice(&chunk);
        }
        output
    }

    async fn send_and_expect_cwd(pty: &PtySession, command: &str, expected_path: &str) {
        let mut input = command.as_bytes().to_vec();
        input.push(b'\n');
        pty.input_tx.send(input).await.expect("send shell command");

        let output = read_until(pty, b"\x1b\\").await;
        assert!(
            String::from_utf8_lossy(&output).contains(expected_path),
            "OSC 7 output should contain {expected_path:?}"
        );
    }

    #[tokio::test]
    #[ignore]
    async fn docker_ssh_resize_propagates_to_remote_shell() {
        // Issue #88: the PTY size must track the terminal's size at all
        // times. A resize that never reaches the remote tty leaves bash
        // redrawing wrapped command lines with a stale width model — the
        // display then silently diverges from the remote input buffer (the
        // user sees one command but executes another). This guards the
        // end-to-end resize path: window_change must reach the remote shell
        // and `stty size` must report the new geometry.
        let (host, port) = test_server_endpoint();
        let mut client = SshClient::new();
        client
            .connect(&SshConfig {
                host,
                port,
                username: "testuser".to_string(),
                auth_method: AuthMethod::Password {
                    password: "testpass".to_string(),
                },
                compression: true,
                keepalive_interval: Some(60),
                keepalive_max: Some(3),
                proxy: None,
                host_key_policy: crate::ssh::HostKeyPolicy::default(),
                require_known_host_key: false,
                connect_timeout: 3,
                tunnel: None,
                terminal_only: false,
                x11: None,
            })
            .await
            .expect("connect to Docker SSH server");

        let pty = client
            .create_pty_session(80, 24, "test-conn", None)
            .await
            .expect("create PTY");
        let _ = read_until(&pty, b"\x1b\\").await; // first prompt is up

        pty.resize_tx
            .send((120, 40))
            .await
            .expect("send resize request");

        // `stty size` prints "<rows> <cols>" — expect the new geometry.
        let mut input = b"stty size".to_vec();
        input.push(b'\n');
        pty.input_tx.send(input).await.expect("send stty command");
        let output = read_until(&pty, b"40 120").await;
        assert!(
            String::from_utf8_lossy(&output).contains("40 120"),
            "remote tty should report the resized geometry"
        );
    }

    #[tokio::test]
    #[ignore]
    async fn docker_ssh_reports_cwd_and_lists_sftp_directories() {
        let (host, port) = test_server_endpoint();
        let mut client = SshClient::new();
        client
            .connect(&SshConfig {
                host,
                port,
                username: "testuser".to_string(),
                auth_method: AuthMethod::Password {
                    password: "testpass".to_string(),
                },
                compression: true,
                keepalive_interval: Some(60),
                keepalive_max: Some(3),
                proxy: None,
                host_key_policy: crate::ssh::HostKeyPolicy::default(),
                require_known_host_key: false,
                connect_timeout: 3,
                tunnel: None,
                terminal_only: false,
                x11: None,
            })
            .await
            .expect("connect to Docker SSH server");

        let pty = client
            .create_pty_session(80, 24, "test-conn", None)
            .await
            .expect("create PTY");
        let initial_output = read_until(&pty, b"\x1b\\").await;
        assert!(
            String::from_utf8_lossy(&initial_output).contains("/home/testuser"),
            "initial OSC 7 should report the login directory"
        );

        send_and_expect_cwd(
            &pty,
            "cd '/srv/release files/子目录'",
            "/srv/release%20files/子目录",
        )
        .await;
        send_and_expect_cwd(&pty, "cd ..", "/srv/release%20files").await;
        send_and_expect_cwd(&pty, "cd '子目录'", "/srv/release%20files/子目录").await;
        send_and_expect_cwd(&pty, "cd -", "/srv/release%20files").await;
        send_and_expect_cwd(&pty, "cd ~", "/home/testuser").await;
        send_and_expect_cwd(
            &pty,
            "pushd '/srv/release files/子目录'",
            "/srv/release%20files/子目录",
        )
        .await;
        send_and_expect_cwd(&pty, "popd", "/home/testuser").await;

        let sftp = client.open_sftp_session().await.expect("open SFTP");
        let root_entries = list_sftp_dir(&sftp, "/srv/release files")
            .await
            .expect("list directory over SFTP");
        assert!(root_entries.iter().any(|entry| entry.name == "子目录"));
        let nested_entries = list_sftp_dir(&sftp, "/srv/release files/子目录")
            .await
            .expect("list nested directory over SFTP");
        assert!(nested_entries
            .iter()
            .any(|entry| entry.name == "report 1.txt"));
    }

    #[tokio::test]
    #[ignore]
    async fn docker_ssh_tunnel_connects_terminal_and_sftp_through_jump_host() {
        let (host, port) = test_server_endpoint();
        let (target_host, target_port) = test_target_endpoint(&host);
        let mut client = SshClient::new();
        client
            .connect(&SshConfig {
                host: target_host,
                port: target_port,
                username: "testuser".to_string(),
                auth_method: AuthMethod::Password {
                    password: "testpass".to_string(),
                },
                compression: true,
                keepalive_interval: Some(60),
                keepalive_max: Some(3),
                proxy: None,
                host_key_policy: crate::ssh::HostKeyPolicy::default(),
                require_known_host_key: false,
                connect_timeout: 3,
                tunnel: Some(TunnelConfig {
                    via: None,
                    options: None,
                    host,
                    port,
                    username: "testuser".to_string(),
                    auth_method: AuthMethod::Password {
                        password: "testpass".to_string(),
                    },
                }),
                terminal_only: false,
                x11: None,
            })
            .await
            .expect("connect through SSH tunnel to Docker SSH server");

        // The terminal session must work over the tunnel (OSC 7 cwd report).
        let pty = client
            .create_pty_session(80, 24, "test-conn", None)
            .await
            .expect("create PTY");
        let initial_output = read_until(&pty, b"\x1b\\").await;
        assert!(
            String::from_utf8_lossy(&initial_output).contains("/home/testuser"),
            "initial OSC 7 should report the login directory over the tunnel"
        );

        // Create a marker file through the tunnelled shell (synchronised via
        // `send_and_expect_cwd`, which only returns after the command ran),
        // then verify it is visible over tunnelled SFTP. Data-independent so
        // the test runs on any test server.
        let marker = "/home/testuser/tunnel-e2e-marker.txt";
        send_and_expect_cwd(&pty, &format!("touch {marker}; cd ~"), "/home/testuser").await;
        let sftp = client
            .open_sftp_session()
            .await
            .expect("open SFTP over tunnel");
        let home_entries = list_sftp_dir(&sftp, "/home/testuser")
            .await
            .expect("list home directory over tunnelled SFTP");
        assert!(
            home_entries
                .iter()
                .any(|entry| entry.name == "tunnel-e2e-marker.txt"),
            "marker file created over the tunnel should be visible over SFTP"
        );

        send_and_expect_cwd(&pty, &format!("rm {marker}; cd ~"), "/home/testuser").await;
    }

    // ── Default-key fallback (issue #103) ─────────────────────────────────────
    // Fixture: src-tauri/docker/default-key-sshd/Dockerfile — an Alpine OpenSSH
    // server with user 'testuser' whose ONLY credential is the committed E2E
    // keypair (PasswordAuthentication no). Build & run:
    //   docker build -t rshell-default-key-sshd src-tauri/docker/default-key-sshd
    //   docker run -d --name rshell-sshd-default-key -p 2224:22 rshell-default-key-sshd
    // The endpoint is overridable via RSHELL_DEFAULT_KEY_HOST /
    // RSHELL_DEFAULT_KEY_PORT. Targets Unix hosts: $HOME repointing is how the
    // default-key resolution (dirs::home_dir) picks up the temp key.
    fn default_key_endpoint() -> (String, u16) {
        let host =
            std::env::var("RSHELL_DEFAULT_KEY_HOST").unwrap_or_else(|_| "127.0.0.1".to_string());
        let port = std::env::var("RSHELL_DEFAULT_KEY_PORT")
            .ok()
            .and_then(|p| p.parse().ok())
            .unwrap_or(2224);
        (host, port)
    }

    // The exact path a user hits when creating a connection with publickey auth
    // and no key path: commands.rs resolves the empty key path to "" and
    // authentication offers id_rsa, id_ecdsa, id_ed25519 in turn. Only the last
    // one is authorized here, so the login must walk past a rejected key and an
    // unreadable file, like OpenSSH does.
    #[tokio::test]
    #[ignore]
    async fn docker_ssh_default_keypath_fallback() {
        let home = tempfile::tempdir().expect("tempdir for fake HOME");
        let ssh_dir = home.path().join(".ssh");
        std::fs::create_dir_all(&ssh_dir).expect("create $HOME/.ssh");
        // File names only set the order; the decoder reads the key type from
        // the content. id_rsa: a key the server rejects. id_ecdsa: not a key.
        // id_ed25519: the authorized fixture key.
        let rejected =
            russh::keys::PrivateKey::random(&mut rand::rng(), russh::keys::Algorithm::Ed25519)
                .expect("generate unauthorized key");
        let mut pem = Vec::new();
        russh::keys::encode_pkcs8_pem(&rejected, &mut pem).expect("encode unauthorized key");
        std::fs::write(ssh_dir.join("id_rsa"), &pem).expect("write unauthorized key");
        std::fs::write(ssh_dir.join("id_ecdsa"), "not a key").expect("write unreadable key");
        let fixture_key =
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("docker/default-key-sshd/id_rsa");
        std::fs::copy(&fixture_key, ssh_dir.join("id_ed25519"))
            .expect("copy fixture key to fake HOME");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            for name in ["id_rsa", "id_ecdsa", "id_ed25519"] {
                std::fs::set_permissions(
                    ssh_dir.join(name),
                    std::fs::Permissions::from_mode(0o600),
                )
                .expect("chmod 600 the test keys");
            }
        }

        struct RestoreHome(Option<std::ffi::OsString>);
        impl Drop for RestoreHome {
            fn drop(&mut self) {
                match &self.0 {
                    Some(home) => std::env::set_var("HOME", home),
                    None => std::env::remove_var("HOME"),
                }
            }
        }
        let previous_home = std::env::var_os("HOME");
        std::env::set_var("HOME", home.path());
        let _restore = RestoreHome(previous_home);

        // The exact production resolution for an empty key path.
        let resolved =
            crate::os_keypath::resolve_private_key_path(None).expect("default key resolves");
        assert_eq!(
            resolved, "",
            "a blank key path means: offer the default keys"
        );

        let (host, port) = default_key_endpoint();
        let mut client = SshClient::new();
        client
            .connect(&SshConfig {
                host,
                port,
                username: "testuser".to_string(),
                auth_method: AuthMethod::PublicKey {
                    key_path: resolved,
                    passphrase: None,
                },
                compression: true,
                keepalive_interval: Some(60),
                keepalive_max: Some(3),
                proxy: None,
                host_key_policy: crate::ssh::HostKeyPolicy::default(),
                require_known_host_key: false,
                connect_timeout: 3,
                tunnel: None,
                terminal_only: false,
                x11: None,
            })
            .await
            .expect("connect using the default-key fallback");

        let output = client
            .execute_command("echo default-keypath-e2e-ok")
            .await
            .expect("run command over the fallback connection");
        assert!(
            output.contains("default-keypath-e2e-ok"),
            "command output: {output}"
        );

        client.disconnect().await.ok();
    }

    // ── System Monitor commands on the BusyBox fixture (issue #190) ──────────
    // Same fixture as the default-key tests above (Alpine ⇒ BusyBox userland).
    // Exercises the exact production path get_system_stats uses every poll:
    // detect_os → OsInfo::cpu_cmd()/swap_cmd() → execute_command → the
    // frontend-facing parse. The CPU command must return a bounded number
    // (the old `top -bn1` reported the since-boot average on BusyBox), and
    // the swap command must select the `Swap:` row by its leading token —
    // old BusyBox free (≤1.30) prints an extra `-/+ buffers/cache:` row where
    // row-number matching grabbed garbage.
    #[tokio::test]
    #[ignore]
    async fn docker_alpine_monitor_commands_parse() {
        let (host, port) = default_key_endpoint();
        let fixture_key =
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("docker/default-key-sshd/id_rsa");
        let mut client = SshClient::new();
        client
            .connect(&SshConfig {
                host,
                port,
                username: "testuser".to_string(),
                auth_method: AuthMethod::PublicKey {
                    key_path: fixture_key.to_string_lossy().to_string(),
                    passphrase: None,
                },
                compression: true,
                keepalive_interval: Some(60),
                keepalive_max: Some(3),
                proxy: None,
                terminal_only: false,
                x11: None,
                host_key_policy: crate::ssh::HostKeyPolicy::default(),
                require_known_host_key: false,
                connect_timeout: 3,
                tunnel: None,
            })
            .await
            .expect("connect to the alpine fixture");

        // The real detection path — the fixture is Alpine with BusyBox userland.
        let os_info = crate::os_detect::detect_os(&client).await;
        assert_eq!(os_info.family, crate::os_detect::OsFamily::Alpine);
        // The probe must recognise BusyBox top through the option-error line
        // its `top -v` prints before the banner (#244): a misdetection here
        // routed process_cmd down the procps branch, whose `ps aux --sort`
        // outputs nothing on BusyBox and empties the process panel.
        assert!(
            !os_info.has_procps_top,
            "fixture runs BusyBox top; probe must not read it as procps"
        );

        // Exercise the same parser as the UI command: a nonempty BusyBox ps
        // response alone is insufficient if its columns are misread as ps aux.
        let ps_out = client
            .execute_command(&os_info.process_cmd("cpu"))
            .await
            .expect("process_cmd executes");
        let processes = crate::commands::parse_process_output(&ps_out);
        assert!(!processes.is_empty(), "no usable processes: {ps_out:?}");
        assert_eq!(processes.len(), ps_out.lines().count());
        assert!(processes
            .iter()
            .any(|process| process.command.contains("sshd")));
        for process in &processes {
            assert!(process.pid.parse::<u32>().unwrap() > 0);
            assert!(process.cpu.parse::<f64>().unwrap().is_finite());
            assert!(process.mem.parse::<f64>().unwrap().is_finite());
        }

        // CPU: parse the same pair of snapshots as get_system_stats, including
        // individual logical CPUs on BusyBox.
        let cpu_out = client
            .execute_command(os_info.cpu_cmd())
            .await
            .expect("cpu_cmd executes");
        let stats = crate::cpu_stats::parse_cpu_stats(&cpu_out);
        let cpu = stats.percent.expect("aggregate CPU usage");
        assert!(
            (0.0..=100.0).contains(&cpu),
            "cpu reading out of range: {cpu}"
        );
        assert!(!stats.cores.is_empty());
        assert_eq!(stats.logical_count, Some(stats.cores.len()));
        assert!(stats.cores.iter().all(|core| core
            .percent
            .is_some_and(|value| (0.0..=100.0).contains(&value))));

        // Swap: `Swap:`-token selection must yield `total used free` numbers.
        // Empty output is ALSO valid: BusyBox free omits the Swap: row on
        // hosts with no swap configured, and get_system_stats leniently
        // parses that to 0-0-0 — the correct reading for a swap-less host
        // (e.g. docker VMs with swap disabled). Only demand the 3-number
        // shape when the row is present.
        let swap_out = client
            .execute_command(os_info.swap_cmd())
            .await
            .expect("swap_cmd executes");
        if !swap_out.trim().is_empty() {
            let parts: Vec<u64> = swap_out
                .split_whitespace()
                .map(|p| p.parse().expect("swap values must be numeric"))
                .collect();
            assert_eq!(
                parts.len(),
                3,
                "swap_cmd must print exactly 'total used free': {swap_out:?}"
            );
            assert!(
                parts[0] >= parts[1],
                "swap total ({}) below used ({}): {swap_out:?}",
                parts[0],
                parts[1]
            );
        }

        client.disconnect().await.ok();
    }

    // Regression for the review comment on the default-key fallback: when a
    // real key is rejected by the server, the error must name the key file
    // that was attempted — otherwise a user whose default key is not
    // authorized cannot tell which of their identities the server rejected.
    #[tokio::test]
    #[ignore]
    async fn docker_ssh_auth_failure_names_attempted_key() {
        use russh::keys::{encode_pkcs8_pem, Algorithm, PrivateKey};
        use std::io::Write;

        let (host, port) = default_key_endpoint();

        // A fresh key the fixture server does NOT authorize.
        let key = PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519)
            .expect("generate unauthorized key");
        let mut pem = Vec::new();
        encode_pkcs8_pem(&key, &mut pem).expect("encode unauthorized key");
        let mut wrong_key = tempfile::NamedTempFile::new().expect("temp unauthorized key");
        wrong_key.write_all(&pem).expect("write unauthorized key");
        let wrong_key_path = wrong_key.path().to_string_lossy().into_owned();

        let mut client = SshClient::new();
        let err = client
            .connect(&SshConfig {
                host,
                port,
                username: "testuser".to_string(),
                auth_method: AuthMethod::PublicKey {
                    key_path: wrong_key_path.clone(),
                    passphrase: None,
                },
                compression: true,
                keepalive_interval: Some(60),
                keepalive_max: Some(3),
                proxy: None,
                host_key_policy: crate::ssh::HostKeyPolicy::default(),
                require_known_host_key: false,
                connect_timeout: 3,
                tunnel: None,
                terminal_only: false,
                x11: None,
            })
            .await
            .expect_err("an unauthorized key must be rejected");

        let msg = err.to_string();
        assert!(
            msg.contains(&wrong_key_path) && msg.contains("authorized"),
            "error should name the attempted key file, got: {msg}"
        );
    }

    // ── Streaming transfer engine (progress + throughput) ────────────────────
    // Reuses the default-key fixture (src-tauri/docker/default-key-sshd on
    // :2224). Exercises the pipelined download/upload paths end-to-end:
    // byte-for-byte round trip, progress events (monotonic, final == size),
    // and prints observed throughput with --nocapture.
    mod transfer_engine {
        use super::*;
        use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
        use std::sync::Arc;
        use std::time::Instant;

        /// FNV-1a fold — cheap mismatch diagnostics; the test still does a
        /// full byte-for-byte comparison.
        fn fold_hash(data: &[u8]) -> u64 {
            data.iter().fold(0xcbf29ce484222325u64, |h, b| {
                (h ^ *b as u64).wrapping_mul(0x100000001b3)
            })
        }

        async fn fixture_client() -> SshClient {
            let (host, port) = super::default_key_endpoint();
            fixture_client_on(&host, port).await
        }

        /// Same fixture credentials against an explicit endpoint — used by
        /// the relay roundtrip, which reaches the bench container through
        /// the latency-injecting relay instead of the shared :2224 fixture.
        async fn fixture_client_on(host: &str, port: u16) -> SshClient {
            let fixture_key = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("docker/default-key-sshd/id_rsa");
            let mut client = SshClient::new();
            client
                .connect(&SshConfig {
                    host: host.to_string(),
                    port,
                    username: "testuser".to_string(),
                    auth_method: AuthMethod::PublicKey {
                        key_path: fixture_key.to_string_lossy().into_owned(),
                        passphrase: None,
                    },
                    compression: false,
                    keepalive_interval: None,
                    keepalive_max: None,
                    proxy: None,
                    host_key_policy: crate::ssh::HostKeyPolicy::default(),
                    require_known_host_key: false,
                    connect_timeout: 3,
                    tunnel: None,
                    terminal_only: false,
                    x11: None,
                })
                .await
                .expect("connect to default-key fixture");
            client
        }

        #[tokio::test]
        #[ignore]
        async fn docker_sftp_transfer_roundtrip_with_progress() {
            let mut client = fixture_client().await;
            let size: u64 = 256 * 1024 * 1024;

            // Deterministic payload (not zeros — zeros would hide offset bugs
            // only partially; a pseudo-random pattern catches any mismatch).
            let mut payload = Vec::with_capacity(size as usize);
            let mut x: u64 = 0x9E3779B97F4A7C15;
            while payload.len() < size as usize {
                x ^= x << 13;
                x ^= x >> 7;
                x ^= x << 17;
                payload.extend_from_slice(&x.to_le_bytes());
            }
            let payload = &payload[..size as usize];
            let expected_hash = fold_hash(payload);

            let local_src = tempfile::NamedTempFile::new().expect("temp source");
            tokio::fs::write(local_src.path(), payload)
                .await
                .expect("write source file");

            let remote_path = "/tmp/rshell-transfer-e2e.bin";
            let downloaded = tempfile::NamedTempFile::new().expect("temp dest");

            // Upload with progress
            let up_bytes = Arc::new(AtomicU64::new(0));
            let up_total = Arc::new(AtomicU64::new(0));
            let up_events = Arc::new(AtomicU64::new(0));
            {
                let (up_bytes, up_total, up_events) =
                    (up_bytes.clone(), up_total.clone(), up_events.clone());
                let progress = move |transferred: u64, total: u64| {
                    up_bytes.store(transferred, Ordering::Relaxed);
                    up_total.store(total, Ordering::Relaxed);
                    up_events.fetch_add(1, Ordering::Relaxed);
                };
                let started = Instant::now();
                let n = client
                    .upload_file_with_progress(
                        local_src.path().to_string_lossy().as_ref(),
                        remote_path,
                        Some(&progress),
                        &tokio_util::sync::CancellationToken::new(),
                    )
                    .await
                    .expect("upload");
                let elapsed = started.elapsed().as_secs_f64();
                println!(
                    "upload: {n} bytes in {elapsed:.2}s = {:.1} MB/s",
                    n as f64 / 1024.0 / 1024.0 / elapsed
                );
                assert_eq!(n, size);
            }
            assert_eq!(
                up_bytes.load(Ordering::Relaxed),
                size,
                "final upload progress"
            );
            assert_eq!(up_total.load(Ordering::Relaxed), size, "upload total");
            assert!(
                up_events.load(Ordering::Relaxed) >= 2,
                "progress events must stream (got {})",
                up_events.load(Ordering::Relaxed)
            );

            // Download with progress
            let down_bytes = Arc::new(AtomicU64::new(0));
            let down_events = Arc::new(AtomicU64::new(0));
            let seen_monotonic = Arc::new(AtomicBool::new(true));
            {
                let (down_bytes, down_events, seen_monotonic) = (
                    down_bytes.clone(),
                    down_events.clone(),
                    seen_monotonic.clone(),
                );
                let progress = move |transferred: u64, _total: u64| {
                    if transferred < down_bytes.load(Ordering::Relaxed) {
                        seen_monotonic.store(false, Ordering::Relaxed);
                    }
                    down_bytes.store(transferred, Ordering::Relaxed);
                    down_events.fetch_add(1, Ordering::Relaxed);
                };
                let started = Instant::now();
                let n = client
                    .download_file_with_progress(
                        remote_path,
                        downloaded.path().to_string_lossy().as_ref(),
                        Some(&progress),
                        &tokio_util::sync::CancellationToken::new(),
                    )
                    .await
                    .expect("download");
                let elapsed = started.elapsed().as_secs_f64();
                println!(
                    "download: {n} bytes in {elapsed:.2}s = {:.1} MB/s",
                    n as f64 / 1024.0 / 1024.0 / elapsed
                );
                assert_eq!(n, size);
            }
            assert!(
                seen_monotonic.load(Ordering::Relaxed),
                "progress must be monotonic"
            );
            assert_eq!(
                down_bytes.load(Ordering::Relaxed),
                size,
                "final download progress"
            );
            assert!(down_events.load(Ordering::Relaxed) >= 2);

            // Byte-for-byte round trip
            let got = tokio::fs::read(downloaded.path()).await.expect("read back");
            assert_eq!(got.len(), size as usize);
            assert_eq!(fold_hash(&got), expected_hash, "round trip hash must match");
            assert_eq!(got.as_slice(), payload, "round trip must be byte-exact");

            client
                .execute_command(&format!("rm {remote_path}"))
                .await
                .ok();
            client.disconnect().await.ok();
        }

        /// Repro for "uploading a large file kills the whole SSH connection".
        /// russh 0.44.1 client-rekeys every `rekey_write_limit` bytes written
        /// to the wire; `Limits::new` asserts the limit ≤ 1 GiB so it cannot
        /// be raised, and the read limit is never checked anywhere — which is
        /// why only uploads (bytes SENT) cross the threshold in the field
        /// while downloads never do. Shrink the limit to 32 MiB so a 256 MB
        /// upload crosses 8 mid-transfer rekeys: the same code path a
        /// multi-GiB real-world upload hits exactly once, at localhost speed.
        #[tokio::test]
        #[ignore]
        async fn docker_sftp_upload_survives_mid_transfer_rekeys() {
            let size: u64 = 256 * 1024 * 1024;
            let mut payload = Vec::with_capacity(size as usize);
            let mut x: u64 = 0x9E3779B97F4A7C15;
            while payload.len() < size as usize {
                x ^= x << 13;
                x ^= x >> 7;
                x ^= x << 17;
                payload.extend_from_slice(&x.to_le_bytes());
            }
            let payload = &payload[..size as usize];
            let expected_hash = fold_hash(payload);

            let local_src = tempfile::NamedTempFile::new().expect("temp source");
            tokio::fs::write(local_src.path(), payload)
                .await
                .expect("write source file");

            let compression =
                std::env::var("RSHELL_REKEY_COMPRESSION").ok().as_deref() == Some("1");
            let session =
                Arc::new(rekey_fixture_session_on(None, 32 * 1024 * 1024, compression).await);
            let remote_path = "/tmp/rshell-rekey-upload-e2e.bin";
            let n = crate::sftp_transfer::upload_file(
                std::slice::from_ref(&session),
                local_src.path().to_string_lossy().as_ref(),
                remote_path,
                None,
                &tokio_util::sync::CancellationToken::new(),
            )
            .await
            .expect("upload must survive 8 mid-transfer rekeys");
            assert_eq!(n, size);

            // The transport must still be healthy after the rekeys: download
            // the file back through the same session and compare bytes.
            let downloaded = tempfile::NamedTempFile::new().expect("temp dest");
            let back = crate::sftp_transfer::download_file(
                std::slice::from_ref(&session),
                remote_path,
                downloaded.path().to_string_lossy().as_ref(),
                None,
                &tokio_util::sync::CancellationToken::new(),
            )
            .await
            .expect("download on the rekeyed session must still work");
            assert_eq!(back, size);
            let got = tokio::fs::read(downloaded.path()).await.expect("read back");
            assert_eq!(fold_hash(&got), expected_hash, "bytes must survive rekeys");
        }

        /// Connect to the default-key fixture with a custom russh config whose
        /// data-rekey limit is shrunk — `SshClient::connect` hardcodes its
        /// limits inside `connect()`, so this bypasses it and mirrors the
        /// connect + authenticate sequence directly. `port_override` points at
        /// a fixture variant (e.g. an sshd with a tiny server-side RekeyLimit).
        async fn rekey_fixture_session_on(
            port_override: Option<u16>,
            rekey_write_limit: usize,
            compression: bool,
        ) -> russh::client::Handle<crate::ssh::Client> {
            let (host, port) = super::default_key_endpoint();
            let port = port_override.unwrap_or(port);
            let ssh_config = russh::client::Config {
                preferred: russh::Preferred {
                    compression: std::borrow::Cow::Borrowed(crate::ssh::compression_preferences(
                        compression,
                    )),
                    ..russh::Preferred::DEFAULT
                },
                limits: russh::Limits::new(
                    rekey_write_limit,
                    1 << 30,
                    std::time::Duration::from_secs(7 * 24 * 60 * 60),
                ),
                ..russh::client::Config::default()
            };
            let (handler, _host_key_report) = crate::ssh::Client::new(
                &host,
                port,
                crate::ssh::HostKeyPolicy::default(),
                crate::ssh::fresh_x11_registry(),
            );
            let mut session =
                russh::client::connect(Arc::new(ssh_config), (&host[..], port), handler)
                    .await
                    .expect("connect to default-key fixture");
            let fixture_key = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("docker/default-key-sshd/id_rsa");
            crate::ssh::authenticate_session(
                &mut session,
                "testuser",
                &AuthMethod::PublicKey {
                    key_path: fixture_key.to_string_lossy().into_owned(),
                    passphrase: None,
                },
                crate::ssh::auth_timeout_for(3),
                None,
            )
            .await
            .expect("authenticate to default-key fixture");
            session
        }

        /// Same connection as the field: the SERVER decides when to rekey.
        /// OpenSSH's sshd rekeys after ~1 GiB of traffic by default, which a
        /// multi-GiB upload crosses — so mid-upload the server sends KEXINIT
        /// while the client still has queued channel writes. Run against a
        /// fixture started with `-o RekeyLimit=32M -o LogLevel=VERBOSE`
        /// (docker run --name rshell-sshd-rekey-test -p 2298:22
        /// rshell-default-key-sshd /usr/sbin/sshd -D -e -o RekeyLimit=32M
        /// -o LogLevel=VERBOSE) so a 256 MB upload crosses ~8 server-initiated
        /// rekeys. Client limits stay at the production values.
        #[tokio::test]
        #[ignore]
        async fn docker_sftp_upload_survives_server_initiated_rekeys() {
            let port: u16 = std::env::var("RSHELL_REKEY_SERVER_PORT")
                .ok()
                .and_then(|p| p.parse().ok())
                .unwrap_or(2298);
            // RSHELL_REKEY_COMPRESSION=1 turns SSH compression on (a user
            // setting), so one test binary covers the compression × rekey
            // matrix against the default and the RekeyLimit fixtures.
            let compression =
                std::env::var("RSHELL_REKEY_COMPRESSION").ok().as_deref() == Some("1");
            let size: u64 = 256 * 1024 * 1024;
            let mut payload = Vec::with_capacity(size as usize);
            let mut x: u64 = 0x9E3779B97F4A7C15;
            while payload.len() < size as usize {
                x ^= x << 13;
                x ^= x >> 7;
                x ^= x << 17;
                payload.extend_from_slice(&x.to_le_bytes());
            }
            let payload = &payload[..size as usize];
            let expected_hash = fold_hash(payload);

            let local_src = tempfile::NamedTempFile::new().expect("temp source");
            tokio::fs::write(local_src.path(), payload)
                .await
                .expect("write source file");

            let session =
                Arc::new(rekey_fixture_session_on(Some(port), 1 << 30, compression).await);
            let remote_path = "/tmp/rshell-server-rekey-upload-e2e.bin";
            let n = crate::sftp_transfer::upload_file(
                std::slice::from_ref(&session),
                local_src.path().to_string_lossy().as_ref(),
                remote_path,
                None,
                &tokio_util::sync::CancellationToken::new(),
            )
            .await
            .expect("upload must survive server-initiated rekeys");
            assert_eq!(n, size);

            let downloaded = tempfile::NamedTempFile::new().expect("temp dest");
            let back = crate::sftp_transfer::download_file(
                std::slice::from_ref(&session),
                remote_path,
                downloaded.path().to_string_lossy().as_ref(),
                None,
                &tokio_util::sync::CancellationToken::new(),
            )
            .await
            .expect("download on the rekeyed session must still work");
            assert_eq!(back, size);
            let got = tokio::fs::read(downloaded.path()).await.expect("read back");
            assert_eq!(fold_hash(&got), expected_hash, "bytes must survive rekeys");
        }

        /// End-to-end multi-CONNECTION segmented upload through the real
        /// `SshClient::upload_file_with_progress` path: `RSHELL_UPLOAD_
        /// STREAMS=3` makes the wrapper dial 2 extra SSH connections (own
        /// TCP socket, own handshake and auth), the engine segments the file
        /// across all three, and the roundtrip must be byte-exact. This is
        /// the bbcp/Globus path — separate connections, not just channels.
        #[tokio::test]
        #[ignore]
        async fn docker_sftp_upload_multi_connection_roundtrip() {
            let size: u64 = 96 * 1024 * 1024;
            let mut payload = Vec::with_capacity(size as usize);
            let mut x: u64 = 0x9E3779B97F4A7C15;
            while payload.len() < size as usize {
                x ^= x << 13;
                x ^= x >> 7;
                x ^= x << 17;
                payload.extend_from_slice(&x.to_le_bytes());
            }
            let payload = &payload[..size as usize];
            let expected_hash = fold_hash(payload);

            let local_src = tempfile::NamedTempFile::new().expect("temp source");
            tokio::fs::write(local_src.path(), payload)
                .await
                .expect("write source file");

            let mut client = fixture_client().await;
            let remote_path = "/tmp/rshell-multi-conn-e2e.bin";
            let n = client
                .upload_file_with_progress(
                    local_src.path().to_string_lossy().as_ref(),
                    remote_path,
                    None,
                    &tokio_util::sync::CancellationToken::new(),
                )
                .await
                .expect("multi-connection upload");
            assert_eq!(n, size);

            let downloaded = tempfile::NamedTempFile::new().expect("temp dest");
            let back = client
                .download_file_with_progress(
                    remote_path,
                    downloaded.path().to_string_lossy().as_ref(),
                    None,
                    &tokio_util::sync::CancellationToken::new(),
                )
                .await
                .expect("download back on the main connection");
            assert_eq!(back, size);
            let got = tokio::fs::read(downloaded.path()).await.expect("read back");
            assert_eq!(
                fold_hash(&got),
                expected_hash,
                "roundtrip must be byte-exact"
            );

            client
                .execute_command(&format!("rm {remote_path}"))
                .await
                .ok();
            client.disconnect().await.ok();
        }

        /// Multi-CONNECTION segmented download through the real
        /// `SshClient::download_file_with_progress` path: seed-upload once
        /// over the main connection, then download with
        /// `RSHELL_DOWNLOAD_STREAMS=3` — the wrapper stats the remote file,
        /// dials 2 extra SSH connections and the engine segments the file
        /// across all three. Byte-exact roundtrip; the caller asserts the
        /// server-side auth delta (fixture connect + 2 extra = 3).
        #[tokio::test]
        #[ignore]
        async fn docker_sftp_download_multi_connection_roundtrip() {
            let size: u64 = 96 * 1024 * 1024;
            let mut payload = Vec::with_capacity(size as usize);
            let mut x: u64 = 0x9E3779B97F4A7C15;
            while payload.len() < size as usize {
                x ^= x << 13;
                x ^= x >> 7;
                x ^= x << 17;
                payload.extend_from_slice(&x.to_le_bytes());
            }
            let payload = &payload[..size as usize];
            let expected_hash = fold_hash(payload);

            let local_src = tempfile::NamedTempFile::new().expect("temp source");
            tokio::fs::write(local_src.path(), payload)
                .await
                .expect("write source file");

            let mut client = fixture_client().await;
            let remote_path = "/tmp/rshell-multi-conn-download-e2e.bin";
            let up = client
                .upload_file_with_progress(
                    local_src.path().to_string_lossy().as_ref(),
                    remote_path,
                    None,
                    &tokio_util::sync::CancellationToken::new(),
                )
                .await
                .expect("seed upload");
            assert_eq!(up, size);

            let downloaded = tempfile::NamedTempFile::new().expect("temp dest");
            let back = client
                .download_file_with_progress(
                    remote_path,
                    downloaded.path().to_string_lossy().as_ref(),
                    None,
                    &tokio_util::sync::CancellationToken::new(),
                )
                .await
                .expect("multi-connection download");
            assert_eq!(back, size);
            let got = tokio::fs::read(downloaded.path()).await.expect("read back");
            assert_eq!(
                fold_hash(&got),
                expected_hash,
                "downloaded content must be byte-exact"
            );

            client
                .execute_command(&format!("rm {remote_path}"))
                .await
                .ok();
            client.disconnect().await.ok();
        }

        /// Latency-injected roundtrip through the userspace relay
        /// (`docker/latency-relay.py`), self-contained: ensures the bench
        /// container listens on 127.0.0.1:12224, spawns the relay on
        /// 127.0.0.1:12324, and runs the full byte-exact roundtrip through
        /// `SshClient`. The shared :2224 fixture is never touched, so this
        /// runs next to it.
        ///
        /// One-way delay comes from `RSHELL_RELAY_ONE_WAY_MS` (default 5 →
        /// 10 ms RTT; the earlier 100 ms scenarios used 50). Throughput is
        /// printed, not asserted — the relay adds pure latency, so it is a
        /// latency/behaviour fixture, not a bandwidth oracle.
        #[tokio::test]
        #[ignore]
        async fn docker_sftp_transfer_roundtrip_relay() {
            const RELAY_LISTEN: u16 = 12324;
            const BENCH_PORT: u16 = 12224;

            // 1) Bench container on 12224 — reused when already running.
            let have_bench = std::process::Command::new("docker")
                .args(["ps", "--format", "{{.Names}}"])
                .output()
                .map(|o| {
                    String::from_utf8_lossy(&o.stdout)
                        .lines()
                        .any(|l| l.trim() == "rshell-sshd-relay-bench")
                })
                .unwrap_or(false);
            if !have_bench {
                let _ = std::process::Command::new("docker")
                    .args(["rm", "-f", "rshell-sshd-relay-bench"])
                    .output();
                let started = std::process::Command::new("docker")
                    .args([
                        "run",
                        "-d",
                        "--name",
                        "rshell-sshd-relay-bench",
                        "-p",
                        // Loopback only: well-known test credentials must
                        // not be reachable from the LAN.
                        "127.0.0.1:12224:22",
                        "rshell-default-key-sshd:latest",
                    ])
                    .output()
                    .expect("docker must be available to start the bench container");
                assert!(
                    started.status.success(),
                    "bench container failed to start: {}",
                    String::from_utf8_lossy(&started.stderr)
                );
            }
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;

            // 2) Relay process with the requested one-way delay.
            let one_way_ms = std::env::var("RSHELL_RELAY_ONE_WAY_MS")
                .ok()
                .and_then(|v| v.parse::<u64>().ok())
                .unwrap_or(5);
            let relay_script =
                std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("docker/latency-relay.py");
            let mut relay = std::process::Command::new("python3")
                .args([
                    relay_script.to_string_lossy().as_ref(),
                    &RELAY_LISTEN.to_string(),
                    &BENCH_PORT.to_string(),
                    &one_way_ms.to_string(),
                ])
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .expect("spawn latency relay (python3)");
            struct KillGuard<'a>(&'a mut std::process::Child);
            impl Drop for KillGuard<'_> {
                fn drop(&mut self) {
                    let _ = self.0.kill();
                    let _ = self.0.wait();
                }
            }
            let _relay_guard = KillGuard(&mut relay);
            let mut relay_up = false;
            for _ in 0..50 {
                if tokio::net::TcpStream::connect(("127.0.0.1", RELAY_LISTEN))
                    .await
                    .is_ok()
                {
                    relay_up = true;
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            }
            assert!(relay_up, "relay did not start listening on {RELAY_LISTEN}");

            // 3) Full roundtrip through the relay.
            let size: u64 = 256 * 1024 * 1024;
            let mut payload = Vec::with_capacity(size as usize);
            let mut x: u64 = 0x9E3779B97F4A7C15;
            while payload.len() < size as usize {
                x ^= x << 13;
                x ^= x >> 7;
                x ^= x << 17;
                payload.extend_from_slice(&x.to_le_bytes());
            }
            let payload = &payload[..size as usize];
            let expected_hash = fold_hash(payload);

            let local_src = tempfile::NamedTempFile::new().expect("temp source");
            tokio::fs::write(local_src.path(), payload)
                .await
                .expect("write source file");

            let mut client = fixture_client_on("127.0.0.1", RELAY_LISTEN).await;
            let remote_path = "/tmp/rshell-relay-e2e.bin";

            let started = Instant::now();
            let n = client
                .upload_file_with_progress(
                    local_src.path().to_string_lossy().as_ref(),
                    remote_path,
                    None,
                    &tokio_util::sync::CancellationToken::new(),
                )
                .await
                .expect("upload through relay");
            let elapsed = started.elapsed().as_secs_f64();
            println!(
                "upload ({one_way_ms}ms one-way): {n} bytes in {elapsed:.2}s = {:.1} MB/s",
                n as f64 / 1024.0 / 1024.0 / elapsed
            );
            assert_eq!(n, size);

            let downloaded = tempfile::NamedTempFile::new().expect("temp dest");
            let started = Instant::now();
            let back = client
                .download_file_with_progress(
                    remote_path,
                    downloaded.path().to_string_lossy().as_ref(),
                    None,
                    &tokio_util::sync::CancellationToken::new(),
                )
                .await
                .expect("download through relay");
            let elapsed = started.elapsed().as_secs_f64();
            println!(
                "download ({one_way_ms}ms one-way): {back} bytes in {elapsed:.2}s = {:.1} MB/s",
                back as f64 / 1024.0 / 1024.0 / elapsed
            );
            assert_eq!(back, size);

            let got = tokio::fs::read(downloaded.path()).await.expect("read back");
            assert_eq!(
                fold_hash(&got),
                expected_hash,
                "roundtrip through the relay must be byte-exact"
            );

            client
                .execute_command(&format!("rm {remote_path}"))
                .await
                .ok();
            client.disconnect().await.ok();
        }
    }
}

// ── Key-loading unit tests (no SSH server required) ──────────────────────────

#[cfg(test)]
mod key_loading_tests {
    use russh::keys::{decode_secret_key, encode_pkcs8_pem, Algorithm, PrivateKey};
    use std::io::Write;
    use tempfile::NamedTempFile;

    /// Generate a fresh Ed25519 key pair and return its PKCS#8 PEM encoding as a
    /// `String` with Unix (`\n`) line endings.
    fn generate_pem_lf() -> String {
        let key = PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519)
            .expect("Ed25519 generation must succeed");
        let mut buf = Vec::new();
        encode_pkcs8_pem(&key, &mut buf).expect("PEM encoding must succeed");
        String::from_utf8(buf).expect("PEM is valid UTF-8")
    }

    // ── 1. Baseline: decode from key content with LF line endings ────────────

    #[test]
    fn test_decode_secret_key_with_lf_content() {
        let pem = generate_pem_lf();
        assert!(pem.contains("-----BEGIN"), "Should be a PEM-encoded key");
        let result = decode_secret_key(&pem, None);
        assert!(
            result.is_ok(),
            "decode_secret_key should succeed with LF-only PEM content: {:?}",
            result.err()
        );
    }

    // ── 2. CRLF fix: key content normalised from \r\n to \n must parse OK ───

    #[test]
    fn test_decode_secret_key_after_crlf_normalisation() {
        let pem_lf = generate_pem_lf();
        // Simulate a Windows-created file by converting every \n to \r\n.
        let pem_crlf = pem_lf.replace('\n', "\r\n");

        // Sanity check: raw CRLF content should fail (or at least shows the
        // parser is sensitive to line endings on some platforms — we normalise
        // before calling decode_secret_key so users never hit this).
        // We don't assert failure here because behaviour may vary; what matters
        // is that after normalisation it always succeeds.

        let normalised = pem_crlf.replace("\r\n", "\n");
        let result = decode_secret_key(&normalised, None);
        assert!(
            result.is_ok(),
            "decode_secret_key should succeed after CRLF→LF normalisation: {:?}",
            result.err()
        );
    }

    // ── 3. Bug repro: passing a file *path* string directly fails ────────────
    //    This confirms why the old code was broken on every platform.

    #[test]
    fn test_decode_secret_key_rejects_file_path_string() {
        // A file path is not valid PEM content — decode must fail.
        let fake_path = if cfg!(windows) {
            r"C:\Users\leeec\.ssh\id_rsa"
        } else {
            "/home/user/.ssh/id_rsa"
        };
        let result = decode_secret_key(fake_path, None);
        assert!(
            result.is_err(),
            "decode_secret_key should reject a bare file path string"
        );
    }

    // ── 4. Missing key file returns a clear error ─────────────────────────────

    #[tokio::test]
    async fn test_connect_missing_key_file_returns_error() {
        use crate::ssh::{AuthMethod, SshClient, SshConfig};

        // Complete the handshake without relying on a local sshd or the user's known_hosts.
        let port = super::keyboard_interactive_tests::spawn_key_server().await;
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("missing_key");
        let config = SshConfig {
            host: "127.0.0.1".to_string(),
            port,
            username: "user".to_string(),
            auth_method: AuthMethod::PublicKey {
                key_path: missing.to_string_lossy().into_owned(),
                passphrase: None,
            },
            compression: true,
            keepalive_interval: None,
            keepalive_max: None,
            proxy: None,
            host_key_policy: crate::ssh::HostKeyPolicy::Off,
            require_known_host_key: false,
            connect_timeout: 3,
            tunnel: None,
            terminal_only: false,
            x11: None,
        };

        let mut client = SshClient::new();
        let err = client.connect(&config).await.unwrap_err();
        let msg = err.to_string();
        assert!(
            msg.contains("SSH key file not found") && msg.contains("missing_key"),
            "Error should mention the missing file, got: {msg}"
        );
    }

    // ── 5. Key loaded from a temp file (via read+decode) succeeds ────────────
    //    This mirrors the code path that was fixed: read file → normalise → decode.

    #[test]
    fn test_key_round_trip_via_file() {
        let pem = generate_pem_lf();

        let mut tmp = NamedTempFile::new().expect("tempfile creation must succeed");
        tmp.write_all(pem.as_bytes()).expect("write must succeed");
        tmp.flush().unwrap();

        // Replicate the fixed code path exactly.
        let content = std::fs::read_to_string(tmp.path()).expect("read_to_string must succeed");
        let content = content.replace("\r\n", "\n");
        let result = decode_secret_key(&content, None);
        assert!(
            result.is_ok(),
            "Key round-tripped through a file should decode successfully: {:?}",
            result.err()
        );
    }

    // ── 6. CRLF key written to file still loads correctly after normalisation ─

    #[test]
    fn test_crlf_key_file_round_trip() {
        let pem_crlf = generate_pem_lf().replace('\n', "\r\n");

        let mut tmp = NamedTempFile::new().expect("tempfile creation must succeed");
        tmp.write_all(pem_crlf.as_bytes())
            .expect("write must succeed");
        tmp.flush().unwrap();

        let content = std::fs::read_to_string(tmp.path()).expect("read_to_string must succeed");
        let normalised = content.replace("\r\n", "\n");
        let result = decode_secret_key(&normalised, None);
        assert!(
            result.is_ok(),
            "CRLF key written to file should parse after normalisation: {:?}",
            result.err()
        );
    }

    // ── 7. Tilde expansion: ~\ (Windows) and ~/ (Unix) both expand ───────────

    #[test]
    fn test_tilde_expansion_unix_style() {
        // ~/some/path — the tilde portion must be replaced with the home dir.
        let path = "~/.ssh/id_rsa".to_string();
        let expanded = expand_tilde(&path);
        assert!(
            !expanded.starts_with('~'),
            "Unix-style tilde should be expanded, got: {expanded}"
        );
    }

    #[test]
    fn test_tilde_expansion_windows_style() {
        // ~\some\path — Windows convention.
        let path = r"~\.ssh\id_rsa".to_string();
        let expanded = expand_tilde(&path);
        assert!(
            !expanded.starts_with('~'),
            "Windows-style tilde should be expanded, got: {expanded}"
        );
    }

    #[test]
    fn test_no_tilde_path_unchanged() {
        let path = "/absolute/path/to/key".to_string();
        let expanded = expand_tilde(&path);
        assert_eq!(expanded, path, "Path without tilde should be unchanged");
    }

    /// Replication of the tilde-expansion logic from `SshClient::connect` so it
    /// can be tested independently without constructing a full `SshConfig`.
    fn expand_tilde(key_path: &str) -> String {
        if key_path.starts_with("~/") || key_path.starts_with("~\\") {
            if let Some(home) = dirs::home_dir() {
                let home_str = home.to_string_lossy();
                return key_path.replacen('~', &home_str, 1);
            }
        }
        key_path.to_string()
    }
}

#[cfg(test)]
mod compression_pref_tests {
    use crate::ssh::compression_preferences;
    use russh::compression::{NONE, ZLIB, ZLIB_LEGACY};

    /// Mirror russh's client-side negotiation: pick the first algorithm in our
    /// preferred list that the server also advertises (see negotiation.rs).
    fn negotiate<'a>(
        our_list: &'a [russh::compression::Name],
        server_list: &str,
    ) -> Option<&'a str> {
        for ours in our_list {
            if server_list.split(',').any(|s| s == ours.as_ref()) {
                return Some(ours.as_ref());
            }
        }
        None
    }

    #[test]
    fn enabled_prefers_zlib_over_none() {
        let prefs = compression_preferences(true);
        assert_eq!(
            prefs[0], ZLIB,
            "zlib must come before none or russh picks none"
        );
        assert!(prefs.contains(&ZLIB_LEGACY));
        assert!(prefs.contains(&NONE));

        // OpenSSH with `Compression delayed` advertises none,zlib@openssh.com.
        assert_eq!(
            negotiate(prefs, "none,zlib@openssh.com"),
            Some("zlib@openssh.com")
        );
        // OpenSSH with `Compression yes` advertises none,zlib.
        assert_eq!(negotiate(prefs, "none,zlib"), Some("zlib"));
    }

    #[test]
    fn disabled_only_offers_none() {
        let prefs = compression_preferences(false);
        assert_eq!(prefs, &[NONE]);
        assert_eq!(negotiate(prefs, "none,zlib@openssh.com"), Some("none"));
    }
}

// ── Compression round-trip (vendored russh patch regression) ─────────────────

#[cfg(test)]
mod compression_roundtrip_tests {
    use russh::compression::{Compress, Compression, Decompress, ZLIB};

    /// russh 0.44.1's compressor broke out of its loop on `Status::Ok` even
    /// when the output buffer was full, silently truncating packets whose
    /// compressed size exceeded the `input_len + 10` reserve — exactly what
    /// incompressible ~16–64 KiB payloads (bulk SFTP WRITEs) produce. With
    /// SSH compression enabled this corrupted every bulk upload and the
    /// server disconnected the whole session ("channel_input_data: get data:
    /// incomplete message"). The fix landed upstream in newer russh (compress
    /// retries while the buffer is full); this round-trip over incompressible
    /// sizes spanning the stored-block boundary is the regression guard that
    /// motivated the 0.63 upgrade. Sizes stay under russh 0.63's decompressed
    /// packet limit (256 KiB); real SSH packets are chunked to ≤32 KiB
    /// payloads anyway, so the bound never bites in production.
    #[test]
    fn incompressible_packets_survive_compress_roundtrip() {
        for &len in &[1usize, 1024, 16 * 1024, 32 * 1024, 64 * 1024, 128 * 1024] {
            // xorshift pattern: deterministic and incompressible, so deflate
            // emits stored blocks and hits the +10 reserve boundary.
            let input: Vec<u8> = {
                let mut x = 0x9E3779B97F4A7C15u64;
                (0..len)
                    .map(|_| {
                        x ^= x << 13;
                        x ^= x >> 7;
                        x ^= x << 17;
                        x as u8
                    })
                    .collect()
            };

            let mut comp = Compress::None;
            Compression::new(&ZLIB).init_compress(&mut comp);
            let mut compressed = Vec::new();
            let compressed = comp
                .compress(&input, &mut compressed)
                .expect("compress must succeed");

            let mut decomp = Decompress::None;
            Compression::new(&ZLIB).init_decompress(&mut decomp);
            let mut out = Vec::new();
            let roundtripped = decomp
                .decompress(compressed, &mut out)
                .expect("decompress must succeed");
            assert_eq!(
                roundtripped.len(),
                len,
                "packet of {len} bytes was truncated by the compressor"
            );
            assert_eq!(roundtripped, &input[..], "packet of {len} bytes corrupted");
        }
    }
}

/// E2E integration tests for X11 forwarding against a real sshd.
///
/// These require the Dockerized SSH server from `tests/x11-e2e/`:
///
/// ```bash
/// docker compose -f tests/x11-e2e/docker-compose.yml up -d --build
/// # wait for healthy: docker inspect --format='{{.State.Health.Status}}' r-shell-sshd-x11
/// cargo test --features x11-e2e -- --ignored --nocapture x11_e2e
/// ```
///
/// Marked `#[ignore]` (like the other live-server tests above) so they never
/// run in CI without an explicit `--ignored` flag.
#[cfg(all(test, feature = "x11-e2e"))]
mod x11_e2e_tests {
    use crate::ssh::{AuthMethod, HostKeyPolicy, SshClient, SshConfig};
    use crate::x11::X11Config;
    use std::sync::Once;
    use std::time::{Duration, Instant};

    const E2E_USER: &str = "testuser";
    const E2E_PASS: &str = "testpass";

    /// X11 E2E endpoint, following the `RSHELL_TEST_*` convention of the other
    /// live-server fixtures. The port MUST match the container's mapped port —
    /// `tests/x11-e2e/run.sh` picks a free port, exports
    /// `RSHELL_TEST_X11_SSH_PORT` for the test and `X11_E2E_PORT` for
    /// docker-compose, so concurrent fixture runs never collide (2223/2224
    /// are used by other local fixtures).
    fn e2e_endpoint() -> (String, u16) {
        let host =
            std::env::var("RSHELL_TEST_X11_SSH_HOST").unwrap_or_else(|_| "127.0.0.1".to_string());
        let port = std::env::var("RSHELL_TEST_X11_SSH_PORT")
            .ok()
            .and_then(|p| p.parse().ok())
            .unwrap_or(2222);
        (host, port)
    }

    // Initialise tracing once per process so `--nocapture` surfaces the X11
    // handshake logs ([X11] forwarding requested / request_x11 rejected / ...).
    // Uses the plain fmt subscriber (no env-filter feature required).
    static TRACING_INIT: Once = Once::new();
    fn init_tracing() {
        TRACING_INIT.call_once(|| {
            let _ = tracing_subscriber::fmt().with_test_writer().try_init();
        });
    }

    fn x11_config(enabled: bool, display: Option<&str>) -> SshConfig {
        let (host, port) = e2e_endpoint();
        let host_key_policy = HostKeyPolicy::AcceptNew {
            host: host.clone(),
            port,
        };
        SshConfig {
            host,
            port,
            username: E2E_USER.to_string(),
            auth_method: AuthMethod::Password {
                password: E2E_PASS.to_string(),
            },
            compression: true,
            keepalive_interval: Some(60),
            keepalive_max: Some(3),
            proxy: None,
            // The container regenerates its host keys on every rebuild, so a
            // Strict policy would refuse the second run against the same
            // port. AcceptNew is the fixture's documented "host-key
            // auto-accepted" contract (tests/x11-e2e/Dockerfile).
            host_key_policy,
            require_known_host_key: false,
            connect_timeout: 10,
            tunnel: None,
            terminal_only: false,
            x11: Some(X11Config {
                enabled,
                display: display.map(str::to_string),
            }),
        }
    }

    /// Read PTY output until `needle` appears or `timeout` elapses.
    ///
    /// Returns the concatenated bytes seen, so callers can assert on content.
    async fn read_until(
        session: &crate::ssh::PtySession,
        needle: &str,
        timeout: Duration,
    ) -> String {
        let deadline = Instant::now() + timeout;
        let mut buf = String::new();
        let mut rx = session.output_rx.lock().await;
        loop {
            let remaining = deadline.checked_duration_since(Instant::now());
            match remaining {
                None => break,
                Some(r) => match tokio::time::timeout(r, rx.recv()).await {
                    Ok(Some(chunk)) => {
                        buf.push_str(&String::from_utf8_lossy(&chunk));
                        if buf.contains(needle) {
                            break;
                        }
                    }
                    Ok(None) => break, // channel closed
                    Err(_) => break,   // timed out
                },
            }
        }
        buf
    }

    /// Send a command that prints `$DISPLAY` between two sentinels and return
    /// the expanded value. Robust to the noise an interactive bash PTY emits.
    ///
    /// The echoed command line would otherwise also contain the sentinels,
    /// making string-search ambiguous. The fix: turn off terminal echo
    /// (`stty -echo`) and bracketed paste *before* the probe, so only the
    /// command's *output* reaches the buffer. We then read between START and
    /// END, stripping any residual ANSI/CR.
    async fn read_remote_display(session: &crate::ssh::PtySession) -> String {
        // Silence echo + bracketed paste so the buffer holds only command output.
        session
            .input_tx
            .send(b"stty -echo 2>/dev/null; printf '\\0033[?2004l'\n".to_vec())
            .await
            .ok();
        // Let the stty line take effect and be (not) echoed.
        let _ = read_until(session, "NO_SUCH_MARKER_FLUSH", Duration::from_millis(400)).await;

        session
            .input_tx
            .send(b"printf 'X11PROBE_START\\n%s\\nX11PROBE_END\\n' \"$DISPLAY\"\n".to_vec())
            .await
            .expect("send input");

        let buf = read_until(session, "X11PROBE_END", Duration::from_secs(10)).await;

        // With echo off, START and END each appear once (in the output). Take
        // the text strictly between them.
        let start_tag = "X11PROBE_START";
        let end_tag = "X11PROBE_END";
        let between = match (buf.find(start_tag), buf.find(end_tag)) {
            (Some(s), Some(e)) if s + start_tag.len() <= e => {
                buf[s + start_tag.len()..e].to_string()
            }
            _ => return String::new(),
        };

        let stripped = strip_ansi(&between);
        stripped
            .lines()
            .map(str::trim)
            .find(|l| !l.is_empty())
            .unwrap_or("")
            .to_string()
    }

    /// Strip ANSI CSI escape sequences and carriage returns from a PTY buffer.
    fn strip_ansi(s: &str) -> String {
        let mut out = String::with_capacity(s.len());
        let bytes = s.as_bytes();
        let mut i = 0;
        while i < bytes.len() {
            if bytes[i] == 0x1b && i + 1 < bytes.len() && bytes[i + 1] == b'[' {
                // CSI: ESC '[' ... (terminated by 0x40..=0x7e)
                i += 2;
                while i < bytes.len() && !(0x40..=0x7e).contains(&bytes[i]) {
                    i += 1;
                }
                i += 1; // consume the terminator
            } else if bytes[i] == b'\r' {
                i += 1;
            } else {
                out.push(bytes[i] as char);
                i += 1;
            }
        }
        out
    }

    /// The core X11 E2E assertion: with X11 enabled, `create_pty_session`
    /// succeeds (so sshd accepted the `request_x11`) AND the remote shell's
    /// `$DISPLAY` is set by sshd to the forwarded value (`localhost:10.0`
    /// given `X11DisplayOffset 10`).
    ///
    /// Both conditions are meaningful:
    /// - If `X11Forwarding no`, `create_pty_session` returns an error (the
    ///   request_x11 Err branch).
    /// - If X11 is off, `$DISPLAY` is empty in the non-interactive PTY shell.
    #[tokio::test]
    #[ignore = "requires the Dockerized sshd from tests/x11-e2e/"]
    async fn x11_forwarding_sets_remote_display() {
        init_tracing();
        let mut client = SshClient::new();
        let config = x11_config(true, None);

        client
            .connect(&config)
            .await
            .expect("SSH connect should succeed against the test sshd");

        // This is the X11 handshake: registers the dispatcher, calls
        // request_x11, then request_shell. A server with X11Forwarding off
        // makes request_x11 return Err, failing here.
        let session = client
            .create_pty_session(80, 24, "x11-e2e-1", None)
            .await
            .expect("PTY session (incl. request_x11) should succeed");

        // Drain the MOTD/prompt before issuing the probe.
        let _ = read_until(&session, "MARKER_UNUSED_DRAIN", Duration::from_millis(600)).await;

        let display = read_remote_display(&session).await;

        // sshd with X11Forwarding yes + X11DisplayOffset 10 sets DISPLAY to a
        // forwarded value of the form `<host>:<N>.0`. sshd picks the first free
        // display number starting at the offset, so across multiple test runs
        // (each establishes its own X11 forwarding) the number increments
        // (10, 11, 12, ...). The essential proof is a value matching
        // `<host>:<N>=10>.0`, i.e. at or above the configured offset.
        let proof = display
            .rsplit(':')
            .next()
            .and_then(|tail| tail.split('.').next())
            .and_then(|n| n.parse::<u32>().ok())
            .map(|n| n >= 10)
            .unwrap_or(false);
        assert!(
            proof && display.ends_with(".0"),
            "remote $DISPLAY should be set to a forwarded value '<host>:<N>=10>.0' by sshd; got display={display:?}"
        );

        session.cancel.cancel();
        let _ = client.disconnect().await;
    }

    /// Negative control: with X11 disabled, the remote `$DISPLAY` is empty
    /// (no forwarding established). This proves the positive test above is
    /// actually testing X11 behaviour, not just "sshd sets DISPLAY anyway".
    #[tokio::test]
    #[ignore = "requires the Dockerized sshd from tests/x11-e2e/"]
    async fn x11_disabled_leaves_display_empty() {
        init_tracing();
        let mut client = SshClient::new();
        let config = x11_config(false, None);

        client
            .connect(&config)
            .await
            .expect("SSH connect should succeed");

        let session = client
            .create_pty_session(80, 24, "x11-e2e-2", None)
            .await
            .expect("PTY session should succeed without X11");

        let _ = read_until(&session, "MARKER_UNUSED_DRAIN", Duration::from_millis(600)).await;

        let display = read_remote_display(&session).await;

        assert!(
            display.is_empty(),
            "with X11 disabled, remote $DISPLAY should be empty; got display={display:?}"
        );

        session.cancel.cancel();
        let _ = client.disconnect().await;
    }

    /// Problem #2 diagnostic: drive the FULL R-Shell X11 path end-to-end and
    /// capture evidence of where it breaks. Connects with X11 enabled, opens a
    /// PTY (which runs request_x11 + installs the dispatcher), then launches
    /// an X client inside the container (`xdpyinfo`) — which connects to the
    /// remote $DISPLAY and forces sshd to open an inbound X11 channel back to
    /// R-Shell. We then observe, via tracing, whether:
    ///   - the inbound channel reached the dispatcher,
    ///   - connect_local_x_server succeeded (local XQuartz reachable),
    ///   - the bridge streamed bytes.
    ///
    /// This is a DIAGNOSTIC (not a strict assertion): it prints what happened
    /// so the failure point is visible. Run with:
    ///   cargo test --features x11-e2e -- --nocapture --ignored x11_end_to_end
    #[tokio::test]
    #[ignore = "requires the Dockerized sshd from tests/x11-e2e/ + a local X server"]
    async fn x11_end_to_end_dispatcher_receives_channel() {
        init_tracing();
        let mut client = SshClient::new();
        // Forwarding is always trusted (-Y): the real local xauth cookie is
        // passed. Untrusted (fake cookie) was removed — it is rejected by the
        // local X server, causing instant EOF.
        let config = x11_config(true, None);

        client.connect(&config).await.expect("connect");
        let session = client
            .create_pty_session(80, 24, "x11-e2e-3", None)
            .await
            .expect("PTY + request_x11");

        // Drain MOTD.
        let _ = read_until(&session, "NO_SUCH", Duration::from_millis(500)).await;

        // Launch an X client that talks to the remote $DISPLAY. xlogo opens a
        // window via the SSH-forwarded X11 channel, so it exercises the full
        // inbound path: sshd -> inbound X11 channel -> R-Shell dispatcher ->
        // connect_local_x_server -> bridge. Run it backgrounded so the PTY
        // prompt returns; the window (if forwarding works) appears on the
        // local XQuartz.
        session
            .input_tx
            .send(b"(xlogo >/tmp/xlogo.out 2>&1 &); sleep 1; echo XLOGO_LAUNCHED_RC=$?\n".to_vec())
            .await
            .ok();
        let _ = read_until(&session, "XLOGO_LAUNCHED_RC=", Duration::from_secs(6)).await;

        // Give sshd + the dispatcher + the local X connect a moment to happen.
        tokio::time::sleep(Duration::from_secs(4)).await;

        // Read back any error output from xlogo.
        session
            .input_tx
            .send(
                b"echo XLOGO_OUT_START; cat /tmp/xlogo.out 2>/dev/null; echo; echo XLOGO_OUT_END\n"
                    .to_vec(),
            )
            .await
            .ok();
        let out = read_until(&session, "XLOGO_OUT_END", Duration::from_secs(5)).await;
        println!("---- xlogo output ----\n{out}\n---- (watch the [X11] tracing logs above for the dispatcher path) ----");

        session.cancel.cancel();
        let _ = client.disconnect().await;
    }
}

#[cfg(test)]
mod auth_timeout_tests {
    use crate::ssh::{
        auth_timeout_for, authenticate_session, AuthMethod, AuthPromptContext, Client,
        HostKeyPolicy,
    };
    use russh::keys::{Algorithm, PrivateKey};
    use russh::server::Server;
    use std::sync::Arc;
    use std::time::{Duration, Instant};

    /// The authentication deadline keeps the Settings slider value but never
    /// drops below the floor (the 3 s connect default must not become a 3 s
    /// auth budget — server-side PAM / reverse-DNS work is invisible to the
    /// client and legitimately slower than the transport phases).
    #[test]
    fn auth_timeout_has_a_floor_and_passes_larger_settings_through() {
        assert_eq!(auth_timeout_for(3), Duration::from_secs(10));
        assert_eq!(auth_timeout_for(10), Duration::from_secs(10));
        assert_eq!(auth_timeout_for(45), Duration::from_secs(45));
    }

    /// A server that completes the SSH handshake but never answers any
    /// authentication request — the "silent after key exchange" failure of
    /// issue #220. Without the deadline inside `authenticate_session` the
    /// client parks in russh's `wait_recv_reply` forever and the UI stays
    /// "connecting" until the user clicks Stop.
    struct SilentAuth;

    impl russh::server::Handler for SilentAuth {
        type Error = russh::Error;

        fn auth_none(
            &mut self,
            _user: &str,
        ) -> impl std::future::Future<Output = Result<russh::server::Auth, Self::Error>> + Send
        {
            std::future::pending()
        }

        fn auth_password(
            &mut self,
            _user: &str,
            _password: &str,
        ) -> impl std::future::Future<Output = Result<russh::server::Auth, Self::Error>> + Send
        {
            std::future::pending()
        }
    }

    struct SilentAuthServer;

    impl russh::server::Server for SilentAuthServer {
        type Handler = SilentAuth;

        fn new_client(&mut self, _peer_addr: Option<std::net::SocketAddr>) -> Self::Handler {
            SilentAuth
        }
    }

    #[tokio::test]
    async fn authentication_errors_promptly_when_the_server_stays_silent() {
        let (message, elapsed) = silent_login_outcome(None)
            .await
            .expect_err("silent server must surface a timeout, not hang");
        assert!(message.contains("Authentication timed out"), "{message}");
        assert!(
            elapsed < Duration::from_secs(2),
            "timeout must fire near its deadline, took {elapsed:?}"
        );
    }

    /// A connect that *may* prompt must not buy the extended deadline up front:
    /// only a login that actually parks on a prompt may wait for a code, so a
    /// server that never asks anything still fails in seconds.
    #[tokio::test]
    async fn a_capable_prompt_does_not_stretch_a_silent_login() {
        let (prompt, _requests) = crate::ssh::auth_prompt::test_context("127.0.0.1", 22);
        let (message, elapsed) = silent_login_outcome(Some(&prompt))
            .await
            .expect_err("silent server must surface a timeout, not hang");
        assert!(message.contains("Authentication timed out"), "{message}");
        assert!(
            elapsed < Duration::from_secs(2),
            "prompt capability must not stretch the deadline, took {elapsed:?}"
        );
    }

    /// Run one password login against a server that never answers and return
    /// the error message with how long the deadline took to fire.
    async fn silent_login_outcome(
        prompt: Option<&AuthPromptContext>,
    ) -> Result<(), (String, Duration)> {
        // In-process SSH server on an ephemeral port whose auth callbacks
        // never resolve.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let key = PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap();
        let server_config = Arc::new(russh::server::Config {
            keys: vec![key],
            ..russh::server::Config::default()
        });
        tokio::spawn(async move {
            let mut server = SilentAuthServer;
            let running = server.run_on_socket(server_config, &listener);
            let _ = running.await;
        });

        // The handshake completes; the first userauth request then hangs.
        let (handler, _report) = Client::with_known_hosts(
            "127.0.0.1",
            port,
            None,
            HostKeyPolicy::Off,
            crate::ssh::fresh_x11_registry(),
        );
        let mut session = russh::client::connect(
            Arc::new(russh::client::Config::default()),
            ("127.0.0.1", port),
            handler,
        )
        .await
        .expect("handshake against the in-process server");

        let start = Instant::now();
        match authenticate_session(
            &mut session,
            "user",
            &AuthMethod::Password {
                password: "secret".to_string(),
            },
            Duration::from_millis(300),
            prompt,
        )
        .await
        {
            Ok(()) => panic!("silent server must surface a timeout, not hang"),
            Err(error) => Err((error.to_string(), start.elapsed())),
        }
    }

    #[test]
    fn rsa_public_key_auth_prefers_sha512_then_sha256_then_legacy_sha1() {
        use crate::ssh::{defer_legacy, rsa_signature_hashes};
        use russh::keys::HashAlg::{Sha256, Sha512};
        for advertised in [None, Some(Some(Sha512))] {
            let offers = rsa_signature_hashes(advertised);
            assert_eq!(offers, &[Some(Sha512), Some(Sha256), None]);
            let (primary, retry) = defer_legacy(offers);
            assert_eq!(primary, &[Some(Sha512), Some(Sha256)]);
            assert!(retry);
        }
        let offers = rsa_signature_hashes(Some(Some(Sha256)));
        assert_eq!(offers, &[Some(Sha256), None]);
        let legacy = rsa_signature_hashes(Some(None));
        assert_eq!(legacy, &[None]);
        assert_eq!(defer_legacy(legacy), (legacy, false));
    }

    #[test]
    fn output_cap_accepts_the_20mb_base64_preview() {
        // `read_remote_file_base64` supports files up to 20 MB, which travel
        // as base64 (~26.7 MiB). A smaller cap would turn a supported image
        // preview into a "command output exceeded" error.
        let twenty_mb_as_base64 = 20 * 1024 * 1024 * 4 / 3;
        assert!(!crate::ssh::output_exceeds_cap(0, twenty_mb_as_base64));
    }

    #[test]
    fn output_cap_rejects_growth_past_the_limit() {
        assert!(!crate::ssh::output_exceeds_cap(
            crate::ssh::MAX_COMMAND_OUTPUT_BYTES,
            0
        ));
        assert!(crate::ssh::output_exceeds_cap(
            crate::ssh::MAX_COMMAND_OUTPUT_BYTES,
            1
        ));
        // Saturating arithmetic: an absurd incoming length still reports
        // "over the cap" instead of wrapping to a small number or panicking.
        assert!(crate::ssh::output_exceeds_cap(usize::MAX, usize::MAX));
    }

    #[test]
    fn summarize_command_truncates_only_long_commands() {
        let long = "x".repeat(200);
        let summary = crate::ssh::summarize_command(&long);
        assert_eq!(summary.chars().count(), 121);
        assert!(summary.ends_with('…'));
        assert_eq!(crate::ssh::summarize_command("echo hi"), "echo hi");
    }
}

#[cfg(test)]
mod keyboard_interactive_tests {
    use crate::ssh::{
        auth_prompt, authenticate_session, auto_auth::AutoKeyOptions, connect_via_ssh_tunnel,
        AuthMethod, Client, HostKeyPolicy, TunnelConfig,
    };
    use russh::keys::{Algorithm, PrivateKey};
    use russh::server::{Auth, Response, VerifiedPublicKey};
    use russh::MethodKind;
    use std::borrow::Cow;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use std::time::Duration;
    use tokio::time::timeout;

    #[derive(Clone, Copy)]
    enum Flow {
        Rounds(usize),
        FirstFactor(MethodKind),
        RequirePublicKey,
        AfterInteractive(MethodKind),
        RepeatWithoutQuestions,
        NoQuestions(&'static str),
        SilentAfterReply,
        WithdrawInteractive,
    }

    struct InteractiveAuth(Flow, Arc<AtomicUsize>);

    impl InteractiveAuth {
        fn first_factor(&mut self, method: MethodKind) -> Auth {
            let next = match self.0 {
                Flow::FirstFactor(expected) if method == expected => {
                    MethodKind::KeyboardInteractive
                }
                Flow::RequirePublicKey if method == MethodKind::Password => MethodKind::PublicKey,
                _ => return Auth::reject(),
            };
            self.0 = Flow::Rounds(1);
            Self::require_next(next)
        }

        fn require_next(next: MethodKind) -> Auth {
            Auth::Reject {
                proceed_with_methods: Some([next].as_slice().into()),
                partial_success: true,
            }
        }
    }

    impl russh::server::Handler for InteractiveAuth {
        type Error = russh::Error;

        async fn auth_password(
            &mut self,
            _user: &str,
            _password: &str,
        ) -> Result<Auth, Self::Error> {
            Ok(self.first_factor(MethodKind::Password))
        }

        async fn auth_publickey(
            &mut self,
            _user: &str,
            _key: VerifiedPublicKey<'_>,
        ) -> Result<Auth, Self::Error> {
            Ok(self.first_factor(MethodKind::PublicKey))
        }

        async fn auth_keyboard_interactive<'a>(
            &'a mut self,
            _user: &str,
            _submethods: &str,
            response: Option<Response<'a>>,
        ) -> Result<Auth, Self::Error> {
            if response.is_none() {
                self.1.fetch_add(1, Ordering::SeqCst);
            }
            if matches!(self.0, Flow::FirstFactor(_) | Flow::RequirePublicKey) {
                return Ok(Auth::reject());
            }
            if matches!(self.0, Flow::RepeatWithoutQuestions) {
                return Ok(Self::require_next(MethodKind::KeyboardInteractive));
            }
            if let Flow::NoQuestions(instructions) = self.0 {
                return Ok(match response {
                    None => Auth::Partial {
                        name: Cow::Borrowed(""),
                        instructions: Cow::Borrowed(instructions),
                        prompts: Cow::Borrowed(&[]),
                    },
                    Some(mut answers) => {
                        if answers.next().is_none() {
                            Auth::Accept
                        } else {
                            Auth::reject()
                        }
                    }
                });
            }
            if let Some(mut answers) = response {
                if answers.next().as_deref() != Some(&b"123456"[..]) || answers.next().is_some() {
                    return Ok(Auth::Reject {
                        partial_success: false,
                        proceed_with_methods: Some(
                            [MethodKind::KeyboardInteractive].as_slice().into(),
                        ),
                    });
                }
                match self.0 {
                    Flow::WithdrawInteractive => {
                        return Ok(Auth::Reject {
                            partial_success: false,
                            proceed_with_methods: Some([MethodKind::PublicKey].as_slice().into()),
                        })
                    }
                    Flow::AfterInteractive(next) => {
                        self.0 = Flow::Rounds(1);
                        return Ok(Self::require_next(next));
                    }
                    Flow::SilentAfterReply => return std::future::pending().await,
                    Flow::Rounds(1) => return Ok(Auth::Accept),
                    Flow::Rounds(left) => self.0 = Flow::Rounds(left - 1),
                    _ => unreachable!(),
                }
            }
            Ok(Auth::Partial {
                name: Cow::Borrowed("two-step"),
                instructions: Cow::Borrowed(""),
                prompts: Cow::Owned(vec![(Cow::Borrowed("Verification code: "), false)]),
            })
        }
    }

    async fn connect(
        port: u16,
        prompt: Option<&mut crate::ssh::AuthPromptContext>,
    ) -> russh::client::Handle<Client> {
        crate::ssh::dial_ssh(
            russh::client::Config::default(),
            "127.0.0.1",
            port,
            None,
            HostKeyPolicy::Off,
            false,
            None,
            None,
            crate::ssh::fresh_x11_registry(),
            Duration::from_secs(5),
            prompt,
        )
        .await
        .expect("handshake against the in-process server")
        .0
    }

    pub(super) async fn spawn_key_server() -> u16 {
        spawn_server(Flow::FirstFactor(MethodKind::PublicKey)).await
    }

    async fn spawn_server(flow: Flow) -> u16 {
        spawn_server_with_handle(flow).await.0
    }

    async fn spawn_server_with_handle(
        flow: Flow,
    ) -> (
        u16,
        tokio::sync::oneshot::Receiver<russh::server::Handle>,
        Arc<AtomicUsize>,
    ) {
        let (tx, handle) = tokio::sync::oneshot::channel();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let config = Arc::new(russh::server::Config {
            keys: vec![PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap()],
            auth_rejection_time: Duration::ZERO,
            ..Default::default()
        });
        let starts = Arc::new(AtomicUsize::new(0));
        let handler = InteractiveAuth(flow, starts.clone());
        tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let connection = russh::server::run_stream(config, stream, handler)
                .await
                .unwrap();
            let _ = tx.send(connection.handle());
            let _ = connection.await;
        });
        (port, handle, starts)
    }

    fn password() -> AuthMethod {
        AuthMethod::Password {
            password: "secret".into(),
        }
    }

    /// Answer through the same pending request map as the UI. A late response
    /// to one round must never be delivered to the next round.
    async fn login(flow: Flow, method: AuthMethod, dialogs: usize) -> anyhow::Result<()> {
        let port = spawn_server(flow).await;
        let (mut prompt, mut requests) = auth_prompt::test_context("127.0.0.1", port);
        let mut session = connect(port, Some(&mut prompt)).await;
        let login = authenticate_session(
            &mut session,
            "user",
            &method,
            Duration::from_secs(2),
            Some(&prompt),
        );
        tokio::pin!(login);
        timeout(Duration::from_secs(5), async {
            let mut previous = None;
            let mut count = 0;
            let result = loop {
                tokio::select! {
                    result = &mut login => break result,
                    Some(request) = requests.recv() => {
                        assert!(count < dialogs, "unexpected authentication prompt");
                        assert_eq!(request.host, "127.0.0.1");
                        assert_eq!(request.port, port);
                        assert_eq!(request.username, "user");
                        if let Some(id) = previous.as_deref() {
                            assert!(!auth_prompt::respond(id, None));
                        }
                        let answers = if let Flow::NoQuestions(message) = flow {
                            assert_eq!(request.instructions, message);
                            assert!(request.prompts.is_empty());
                            vec![]
                        } else {
                            assert_eq!(request.prompts.len(), 1);
                            assert_eq!(request.prompts[0].prompt, "Verification code: ");
                            assert!(!request.prompts[0].echo);
                            vec!["123456".into()]
                        };
                        assert!(auth_prompt::respond(&request.id, Some(answers)));
                        previous = Some(request.id);
                        count += 1;
                    }
                }
            };
            assert_eq!(count, dialogs, "unexpected prompt count for {result:?}");
            result
        })
        .await
        .expect("the login must finish")
    }

    #[tokio::test]
    async fn server_disconnect_closes_pending_challenge_and_rejects_late_answers() {
        use auth_prompt::PromptEvent;

        let (port, server, _) = spawn_server_with_handle(Flow::Rounds(1)).await;
        let (tx, mut events) = tokio::sync::mpsc::unbounded_channel();
        let mut prompt = crate::ssh::AuthPromptContext {
            watch: None,
            host: "127.0.0.1".into(),
            port,
            sink: Arc::new(move |event| tx.send(event).map_err(|_| anyhow::anyhow!("UI dropped"))),
        };
        let mut session = connect(port, Some(&mut prompt)).await;
        let login = authenticate_session(
            &mut session,
            "user",
            &AuthMethod::KeyboardInteractive,
            Duration::from_secs(5),
            Some(&prompt),
        );
        let disconnect = async {
            assert!(matches!(
                events.recv().await,
                Some(PromptEvent::Interactive)
            ));
            let Some(PromptEvent::Ask(request)) = events.recv().await else {
                panic!("expected a challenge")
            };
            server
                .await
                .unwrap()
                .disconnect(
                    russh::Disconnect::ByApplication,
                    "Login expired".into(),
                    String::new(),
                )
                .await
                .unwrap();
            assert!(
                matches!(events.recv().await, Some(PromptEvent::Closed(id)) if id == request.id)
            );
            assert!(!auth_prompt::respond(
                &request.id,
                Some(vec!["123456".into()])
            ));
        };
        let (result, ()) = timeout(Duration::from_secs(3), async {
            tokio::join!(login, disconnect)
        })
        .await
        .expect("server disconnect must release the login and close the prompt");
        assert!(result.is_err());
    }

    #[tokio::test]
    async fn rejected_answers_need_one_fresh_confirmation_per_retry_and_stop_at_two() {
        for succeed in [true, false] {
            let (port, _, starts) = spawn_server_with_handle(Flow::Rounds(1)).await;
            let (mut prompt, mut requests) = auth_prompt::test_context("127.0.0.1", port);
            let mut session = connect(port, Some(&mut prompt)).await;
            let login = authenticate_session(
                &mut session,
                "user",
                &AuthMethod::KeyboardInteractive,
                Duration::from_secs(3),
                Some(&prompt),
            );
            let respond = async {
                for attempt in 1..=3 {
                    let question = requests.recv().await.unwrap();
                    assert_eq!(question.kind, "challenge");
                    let value = if attempt == 3 && succeed {
                        "123456"
                    } else {
                        "wrong"
                    };
                    assert!(auth_prompt::respond(&question.id, Some(vec![value.into()])));
                    if attempt == 3 {
                        break;
                    }
                    let retry = requests.recv().await.unwrap();
                    assert_eq!(retry.kind, "retry");
                    assert!(!auth_prompt::respond(&question.id, None));
                    assert!(!auth_prompt::respond(
                        &retry.id,
                        Some(vec!["123456".into()])
                    ));
                    tokio::time::sleep(Duration::from_millis(30)).await;
                    assert_eq!(starts.load(Ordering::SeqCst), attempt);
                    assert!(auth_prompt::respond(&retry.id, Some(vec!["yes".into()])));
                    assert!(!auth_prompt::respond(&retry.id, Some(vec!["yes".into()])));
                }
            };
            let (result, ()) = timeout(Duration::from_secs(5), async {
                tokio::join!(login, respond)
            })
            .await
            .expect("retry authorization cannot loop");
            assert_eq!(result.is_ok(), succeed, "{result:?}");
            assert_eq!(starts.load(Ordering::SeqCst), 3);
            assert!(requests.try_recv().is_err());
        }
    }

    #[tokio::test]
    async fn retry_is_unavailable_before_questions_and_after_method_withdrawal() {
        for (flow, prompts) in [
            (Flow::FirstFactor(MethodKind::Password), 0),
            (Flow::WithdrawInteractive, 1),
        ] {
            let error = login(flow, AuthMethod::KeyboardInteractive, prompts)
                .await
                .unwrap_err();
            assert!(
                error.to_string().contains("authentication failed"),
                "{error}"
            );
        }
    }

    #[tokio::test]
    async fn disconnect_while_waiting_to_retry_revokes_the_button() {
        let (port, server, starts) = spawn_server_with_handle(Flow::Rounds(1)).await;
        let (mut prompt, mut requests) = auth_prompt::test_context("127.0.0.1", port);
        let mut session = connect(port, Some(&mut prompt)).await;
        let login = authenticate_session(
            &mut session,
            "user",
            &AuthMethod::KeyboardInteractive,
            Duration::from_secs(5),
            Some(&prompt),
        );
        let disconnect = async {
            let question = requests.recv().await.unwrap();
            assert!(auth_prompt::respond(
                &question.id,
                Some(vec![String::new()])
            ));
            let retry = requests.recv().await.unwrap();
            assert_eq!(retry.kind, "retry");
            server
                .await
                .unwrap()
                .disconnect(
                    russh::Disconnect::ByApplication,
                    "Closed".into(),
                    String::new(),
                )
                .await
                .unwrap();
            retry.id
        };
        let (result, id) = timeout(Duration::from_secs(3), async {
            tokio::join!(login, disconnect)
        })
        .await
        .expect("disconnect must end the retry wait");
        assert!(result.is_err());
        assert!(!auth_prompt::respond(&id, Some(vec!["yes".into()])));
        assert_eq!(starts.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn dropping_a_submitted_login_closes_the_verifying_round() {
        use auth_prompt::PromptEvent;
        let port = spawn_server(Flow::SilentAfterReply).await;
        let (tx, mut events) = tokio::sync::mpsc::unbounded_channel();
        let mut prompt = crate::ssh::AuthPromptContext {
            watch: None,
            host: "127.0.0.1".into(),
            port,
            sink: Arc::new(move |event| tx.send(event).map_err(|_| anyhow::anyhow!("UI dropped"))),
        };
        let mut session = connect(port, Some(&mut prompt)).await;
        let login = tokio::spawn(async move {
            authenticate_session(
                &mut session,
                "user",
                &AuthMethod::KeyboardInteractive,
                Duration::from_secs(5),
                Some(&prompt),
            )
            .await
        });
        timeout(Duration::from_secs(3), async {
            assert!(matches!(
                events.recv().await,
                Some(PromptEvent::Interactive)
            ));
            let Some(PromptEvent::Ask(question)) = events.recv().await else {
                panic!("expected challenge")
            };
            assert!(auth_prompt::respond(
                &question.id,
                Some(vec!["123456".into()])
            ));
            assert!(
                matches!(events.recv().await, Some(PromptEvent::Verifying(id)) if id == question.id)
            );
            login.abort();
            assert!(login.await.unwrap_err().is_cancelled());
            assert!(
                matches!(events.recv().await, Some(PromptEvent::Closed(id)) if id == question.id)
            );
            assert!(!auth_prompt::respond(&question.id, None));
        })
        .await
        .expect("dropping a login should dismiss verification");
    }

    #[tokio::test]
    async fn the_fourth_reply_can_succeed_but_the_fifth_prompt_is_refused() {
        login(Flow::Rounds(4), AuthMethod::KeyboardInteractive, 4)
            .await
            .unwrap();
        let error = login(Flow::Rounds(5), AuthMethod::KeyboardInteractive, 4)
            .await
            .unwrap_err();
        assert!(error.to_string().contains("4 rounds"), "{error}");
    }

    #[tokio::test]
    async fn partial_password_and_public_key_logins_continue_with_the_advertised_challenge() {
        login(Flow::FirstFactor(MethodKind::Password), password(), 1)
            .await
            .unwrap();

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("identity");
        let key = PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap();
        std::fs::write(
            &path,
            key.to_openssh(Default::default()).unwrap().as_bytes(),
        )
        .unwrap();
        let key_path = path.to_string_lossy().into_owned();
        for method in [
            AuthMethod::PublicKey {
                key_path: key_path.clone(),
                passphrase: None,
            },
            AuthMethod::AutoKey {
                options: AutoKeyOptions {
                    identity_files: Some(vec![key_path]),
                    identity_agent: Some("none".into()),
                    identities_only: true,
                    ..Default::default()
                },
            },
        ] {
            login(Flow::FirstFactor(MethodKind::PublicKey), method, 1)
                .await
                .unwrap();
        }
    }

    #[tokio::test]
    async fn disabled_agent_and_empty_identity_list_report_no_available_identities() {
        let method = AuthMethod::AutoKey {
            options: AutoKeyOptions {
                endpoint: "target".into(),
                identity_files: Some(vec![]),
                identity_agent: Some("none".into()),
                ..Default::default()
            },
        };
        let error = login(Flow::Rounds(0), method, 0).await.unwrap_err();
        let text = error.to_string();
        assert!(text.contains("No SSH identities available"), "{text}");
        assert!(!text.contains("Agent unavailable"), "{text}");
        assert!(!text.contains("not accepted"), "{text}");
    }

    #[tokio::test]
    async fn rejected_identities_include_both_ready_and_interactively_unlocked_keys() {
        use openssl::{rsa::Rsa, symm::Cipher};

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("identity");
        let key = PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap();
        std::fs::write(
            &path,
            key.to_openssh(Default::default()).unwrap().as_bytes(),
        )
        .unwrap();
        let phrase = "fixture passphrase";
        let locked = dir.path().join("locked");
        let pem = Rsa::generate(2048)
            .unwrap()
            .private_key_to_pem_passphrase(Cipher::aes_256_cbc(), phrase.as_bytes())
            .unwrap();
        std::fs::write(&locked, pem).unwrap();
        let paths = [path.display().to_string(), locked.display().to_string()];
        let method = AuthMethod::AutoKey {
            options: AutoKeyOptions {
                endpoint: "target".into(),
                identity_files: Some(paths.to_vec()),
                identity_agent: Some("none".into()),
                identities_only: true,
                ..Default::default()
            },
        };
        let port = spawn_server(Flow::Rounds(0)).await;
        let (mut prompt, mut requests) = auth_prompt::test_context("127.0.0.1", port);
        let mut session = connect(port, Some(&mut prompt)).await;
        let login = authenticate_session(
            &mut session,
            "user",
            &method,
            Duration::from_secs(5),
            Some(&prompt),
        );
        let unlock = async {
            let request = requests.recv().await.unwrap();
            assert_eq!(request.unlock.unwrap().key_path, paths[1]);
            assert!(auth_prompt::respond(
                &request.id,
                Some(vec![phrase.into(), "once".into()])
            ));
        };
        let (result, ()) = timeout(Duration::from_secs(10), async {
            tokio::join!(login, unlock)
        })
        .await
        .expect("the server should reject both identities");
        let text = result.unwrap_err().to_string();
        assert!(!text.contains("Agent unavailable"), "{text}");
        assert!(!text.contains(phrase), "{text}");
        for path in paths {
            let rejection = format!("{path}: public key not accepted by the server");
            assert_eq!(text.matches(&rejection).count(), 1, "{text}");
        }
    }

    #[tokio::test]
    async fn encrypted_file_and_managed_keys_unlock_in_place_before_the_second_factor() {
        use crate::managed_keys::{ManagedAuth, Vault};
        use crate::ssh::passphrase_store::PassphraseAttempt;
        use openssl::{rsa::Rsa, symm::Cipher};

        let directory = tempfile::tempdir().unwrap();
        let phrase = "fixture passphrase";
        let pem = Rsa::generate(2048)
            .unwrap()
            .private_key_to_pem_passphrase(Cipher::aes_256_cbc(), phrase.as_bytes())
            .unwrap();
        let path = directory.path().join("identity");
        let skipped = directory.path().join("skip");
        std::fs::write(&path, &pem).unwrap();
        std::fs::write(&skipped, b"-----BEGIN ENCRYPTED PRIVATE KEY-----\n").unwrap();
        let vault = Vault::for_test(directory.path().join("vault/keys"), [7; 32]);
        let id = vault
            .import(
                String::from_utf8(pem).unwrap(),
                "fixture".into(),
                Some(phrase.into()),
                false,
                true,
                None,
            )
            .unwrap()
            .id;
        let store = || PassphraseAttempt::for_test(directory.path().join("store"));
        for managed in [false, true] {
            let attempt = store();
            let method = if managed {
                AuthMethod::ManagedKey {
                    revision: vault.revision_for_key(&id).unwrap(),
                    id: id.clone(),
                    runtime: Some(ManagedAuth::new(
                        vault.clone(),
                        "attempt".into(),
                        "target".into(),
                        None,
                        Some(attempt.clone()),
                    )),
                }
            } else {
                AuthMethod::AutoKey {
                    options: AutoKeyOptions {
                        attempt_id: "attempt".into(),
                        endpoint: "target".into(),
                        identity_files: Some(vec![
                            skipped.display().to_string(),
                            path.display().to_string(),
                        ]),
                        identity_agent: Some("none".into()),
                        identities_only: true,
                        passphrases: Some(attempt.clone()),
                        ..Default::default()
                    },
                }
            };
            let port = spawn_key_server().await;
            let (mut prompt, mut requests) = auth_prompt::test_context("127.0.0.1", port);
            let mut session = connect(port, Some(&mut prompt)).await;
            let login = authenticate_session(
                &mut session,
                "operator",
                &method,
                Duration::from_secs(5),
                Some(&prompt),
            );
            let respond = async {
                if !managed {
                    let skip = requests.recv().await.unwrap();
                    assert_eq!(skip.unlock.unwrap().key_path, skipped.display().to_string());
                    assert!(auth_prompt::respond(&skip.id, Some(vec![])));
                }
                let first = requests.recv().await.unwrap();
                assert_eq!(first.kind, "unlock");
                assert_eq!(first.username, "operator");
                let required = first.unlock.unwrap();
                assert_eq!(required.attempt_id, "attempt");
                assert_eq!(required.managed_key_id.as_ref(), managed.then_some(&id));
                assert_eq!(required.reason, "encrypted_key");
                if managed {
                    assert!(!auth_prompt::respond(&first.id, Some(vec![])));
                }
                assert!(auth_prompt::respond(
                    &first.id,
                    Some(vec!["incorrect".into(), "once".into()])
                ));
                let second = requests.recv().await.unwrap();
                assert_eq!(second.unlock.unwrap().reason, "incorrect_passphrase");
                assert!(!auth_prompt::respond(&first.id, None));
                assert!(auth_prompt::respond(
                    &second.id,
                    Some(vec![phrase.into(), "remember".into()])
                ));
                let challenge = requests.recv().await.unwrap();
                assert_eq!(challenge.kind, "challenge");
                assert!(store().load(&required.key_digest).is_none());
                assert!(vault.snapshot(true).unwrap().keys[&id].passphrase.is_none());
                assert!(auth_prompt::respond(
                    &challenge.id,
                    Some(vec!["123456".into()])
                ));
                required.key_digest
            };
            let (result, digest) = timeout(Duration::from_secs(15), async {
                tokio::join!(login, respond)
            })
            .await
            .expect("unlocking should resume the same SSH session");
            result.unwrap();
            assert!(!attempt.save().await.failed);
            if managed {
                assert_eq!(
                    vault.snapshot(true).unwrap().keys[&id]
                        .passphrase
                        .as_deref(),
                    Some(phrase)
                );
            } else {
                assert_eq!(store().load(&digest).as_deref(), Some(phrase));
            }
        }
    }

    #[tokio::test]
    async fn disconnect_while_unlocking_invalidates_the_decision() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("locked");
        std::fs::write(&path, b"-----BEGIN ENCRYPTED PRIVATE KEY-----\n").unwrap();
        let method = AuthMethod::AutoKey {
            options: AutoKeyOptions {
                identity_files: Some(vec![path.display().to_string()]),
                identity_agent: Some("none".into()),
                ..Default::default()
            },
        };
        let (port, server, _) =
            spawn_server_with_handle(Flow::FirstFactor(MethodKind::PublicKey)).await;
        let (mut prompt, mut requests) = auth_prompt::test_context("127.0.0.1", port);
        let mut session = connect(port, Some(&mut prompt)).await;
        let login = authenticate_session(
            &mut session,
            "user",
            &method,
            Duration::from_secs(5),
            Some(&prompt),
        );
        let disconnect = async {
            let request = requests.recv().await.unwrap();
            assert_eq!(request.kind, "unlock");
            server
                .await
                .unwrap()
                .disconnect(
                    russh::Disconnect::ByApplication,
                    "Closed".into(),
                    String::new(),
                )
                .await
                .unwrap();
            request.id
        };
        let (result, id) = timeout(Duration::from_secs(3), async {
            tokio::join!(login, disconnect)
        })
        .await
        .expect("disconnect must end the unlock wait");
        assert!(result.is_err());
        assert!(!auth_prompt::respond(
            &id,
            Some(vec!["late".into(), "once".into()])
        ));
    }

    #[tokio::test]
    async fn partial_interactive_success_restarts_only_when_the_server_allows_it() {
        login(
            Flow::AfterInteractive(MethodKind::KeyboardInteractive),
            AuthMethod::KeyboardInteractive,
            2,
        )
        .await
        .unwrap();
        let error = login(
            Flow::AfterInteractive(MethodKind::PublicKey),
            AuthMethod::KeyboardInteractive,
            1,
        )
        .await
        .unwrap_err()
        .to_string();
        assert!(error.contains("additional authentication"), "{error}");
        assert!(error.contains("publickey"), "{error}");
    }

    #[tokio::test]
    async fn partial_success_without_questions_cannot_restart_indefinitely() {
        let error = login(
            Flow::RepeatWithoutQuestions,
            AuthMethod::KeyboardInteractive,
            0,
        )
        .await
        .unwrap_err();
        assert!(error.to_string().contains("4 rounds"), "{error}");
    }

    #[tokio::test]
    async fn rejected_password_does_not_fall_back_to_an_interactive_prompt() {
        let error = login(Flow::Rounds(1), password(), 0).await.unwrap_err();
        assert!(
            error.to_string().contains("Authentication failed"),
            "{error}"
        );
    }

    #[tokio::test]
    async fn partial_password_does_not_prompt_when_only_public_key_is_allowed() {
        let error = login(Flow::RequirePublicKey, password(), 0)
            .await
            .unwrap_err()
            .to_string();
        assert!(error.contains("additional authentication"), "{error}");
        assert!(error.contains("publickey"), "{error}");
    }

    #[tokio::test]
    async fn zero_questions_only_needs_confirmation_when_there_is_a_message() {
        login(Flow::NoQuestions(""), AuthMethod::KeyboardInteractive, 0)
            .await
            .unwrap();
        login(
            Flow::NoQuestions("Check your phone"),
            AuthMethod::KeyboardInteractive,
            1,
        )
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn waiting_for_the_user_pauses_only_the_network_deadline() {
        let port = spawn_server(Flow::SilentAfterReply).await;
        let (mut prompt, mut requests) = auth_prompt::test_context("127.0.0.1", port);
        let mut session = connect(port, Some(&mut prompt)).await;
        let budget = Duration::from_millis(500);
        let login = authenticate_session(
            &mut session,
            "user",
            &AuthMethod::KeyboardInteractive,
            budget,
            Some(&prompt),
        );
        let answer = async {
            let request = requests.recv().await.unwrap();
            tokio::time::sleep(budget * 2).await;
            assert!(auth_prompt::respond(
                &request.id,
                Some(vec!["123456".into()])
            ));
        };
        let (result, ()) = timeout(Duration::from_secs(4), async {
            tokio::join!(login, answer)
        })
        .await
        .expect("a silent server must time out after a reply");
        let error = result.unwrap_err();
        assert!(
            error.to_string().contains("Authentication timed out"),
            "{error}"
        );
    }

    #[tokio::test]
    async fn headless_logins_fail_fast_when_a_prompt_is_required() {
        for (flow, method) in [
            (Flow::Rounds(1), AuthMethod::KeyboardInteractive),
            (Flow::FirstFactor(MethodKind::Password), password()),
        ] {
            let port = spawn_server(flow).await;
            let mut session = connect(port, None).await;
            let error = timeout(
                Duration::from_secs(2),
                authenticate_session(&mut session, "user", &method, Duration::from_secs(5), None),
            )
            .await
            .expect("headless login must not wait for user input")
            .unwrap_err();
            assert!(error.is::<auth_prompt::NeedsInput>(), "{error}");
            assert!(
                error
                    .to_string()
                    .contains("requires interactive authentication"),
                "{error}"
            );
        }
    }

    #[tokio::test]
    async fn cancelling_a_jump_prompt_identifies_the_hop_and_stops_the_tunnel() {
        let port = spawn_server(Flow::FirstFactor(MethodKind::Password)).await;
        let jump = TunnelConfig {
            host: "127.0.0.1".into(),
            port,
            username: "jump".into(),
            auth_method: password(),
            options: None,
            via: None,
        };
        let (prompt, mut requests) = auth_prompt::test_context("target.example", 22);
        let tunnel = connect_via_ssh_tunnel(
            &jump,
            "target.example",
            22,
            Duration::from_secs(2),
            HostKeyPolicy::Off,
            Some(&prompt),
        );
        let cancel = async {
            let request = requests.recv().await.unwrap();
            assert_eq!(request.host, jump.host);
            assert_eq!(request.port, jump.port);
            assert_eq!(request.username, jump.username);
            assert!(auth_prompt::respond(&request.id, None));
        };
        let (result, ()) = timeout(Duration::from_secs(5), async {
            tokio::join!(tunnel, cancel)
        })
        .await
        .expect("cancellation must stop the jump connection");
        let Err(error) = result else {
            panic!("cancelled jump host opened a tunnel")
        };
        assert!(error.is::<auth_prompt::Cancelled>(), "{error:#}");
        assert!(error.to_string().contains("Jump host"), "{error:#}");
    }
}

#[cfg(test)]
mod pty_exit_tests {
    use crate::ssh::{Client, HostKeyPolicy, PtyEnd, PtyRead, SshClient};
    use russh::keys::{Algorithm, PrivateKey};
    use russh::{client, server, Channel, ChannelId};
    use std::{sync::Arc, time::Duration};

    /// Two prompt levels on a real SSH channel over an in-memory transport.
    struct ShellPeer {
        inner: bool,
    }

    impl server::Handler for ShellPeer {
        type Error = russh::Error;

        async fn auth_none(&mut self, _user: &str) -> Result<server::Auth, Self::Error> {
            Ok(server::Auth::Accept)
        }

        async fn channel_open_session(
            &mut self,
            _: Channel<server::Msg>,
            reply: server::ChannelOpenHandle,
            _: &mut server::Session,
        ) -> Result<(), Self::Error> {
            reply.accept().await;
            Ok(())
        }

        async fn exec_request(
            &mut self,
            id: ChannelId,
            _: &[u8],
            session: &mut server::Session,
        ) -> Result<(), Self::Error> {
            // The shell probe runs on a separate channel. Use the plain PTY path.
            session.exit_status_request(id, 1)?;
            session.close(id)
        }

        async fn shell_request(
            &mut self,
            id: ChannelId,
            session: &mut server::Session,
        ) -> Result<(), Self::Error> {
            session.channel_success(id)
        }

        async fn data(
            &mut self,
            id: ChannelId,
            data: &[u8],
            session: &mut server::Session,
        ) -> Result<(), Self::Error> {
            assert_eq!(data, b"\x04");
            if self.inner {
                self.inner = false;
                return session.data(id, b"parent$ ".as_slice());
            }
            session.data(id, b"logout\r\n".as_slice())?;
            session.eof(id)?;
            session.exit_status_request(id, 0)?;
            session.close(id)
        }
    }

    #[tokio::test]
    async fn ssh_ctrl_d_reaches_the_peer_and_only_top_level_exit_ends_the_pty() {
        tokio::time::timeout(Duration::from_secs(5), async {
            let (local, remote) = tokio::io::duplex(64 * 1024);
            let config = server::Config {
                keys: vec![PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap()],
                ..Default::default()
            };
            let peer = tokio::spawn(async move {
                server::run_stream(Arc::new(config), remote, ShellPeer { inner: true })
                    .await
                    .unwrap()
                    .await
            });
            let mut ssh = SshClient::new();
            let (client, _) = Client::with_known_hosts(
                "shell-test",
                22,
                None,
                HostKeyPolicy::Off,
                ssh.x11_registry.clone(),
            );
            let mut handle =
                client::connect_stream(Arc::new(client::Config::default()), local, client)
                    .await
                    .unwrap();
            assert!(handle.authenticate_none("test").await.unwrap().success());
            ssh.session = Some(Arc::new(handle));
            let pty = ssh.create_pty_session(80, 24, "tab", None).await.unwrap();

            for output in [b"parent$ ".as_slice(), b"logout\r\n".as_slice()] {
                pty.input_tx.send(vec![4]).await.unwrap();
                assert_eq!(pty.read_output(None).await, PtyRead::Data(output.to_vec()));
            }
            assert_eq!(
                pty.read_output(None).await,
                PtyRead::Ended(PtyEnd::Exited { exit_code: Some(0) })
            );
            ssh.disconnect().await.unwrap();
            peer.await.unwrap().unwrap();
        })
        .await
        .expect("SSH shell lifecycle should complete");
    }
}
