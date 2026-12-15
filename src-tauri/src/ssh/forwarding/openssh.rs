//! Real OpenSSH, without exposing the test services on the LAN. In src-tauri:
//!
//! ```sh
//! docker build -t rshell-default-key-sshd docker/default-key-sshd
//! docker run -d --rm --name rshell-forward-test -p 127.0.0.1:2224:22 \
//!   rshell-default-key-sshd /usr/sbin/sshd -D -e -o AllowTcpForwarding=yes \
//!   -o 'PermitListen=127.0.0.1:31971 127.0.0.1:31972'
//! cargo test --lib ssh::forwarding::openssh -- --ignored
//! docker stop rshell-forward-test
//! ```

use crate::connection_manager::ConnectionManager;
use crate::forwarding::{ForwardKind, ForwardRule, ForwardRun, ForwardState};
use crate::ssh::{AuthMethod, HostKeyPolicy, SshConfig};
use anyhow::Result;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::time::{sleep, timeout};

const IP: &str = "127.0.0.1";
// Serialize reuse of the fixture's two permitted listener ports.
static PORT_31971: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
static PORT_31972: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn config() -> SshConfig {
    SshConfig {
        host: IP.into(),
        port: std::env::var("RSHELL_TEST_SSH_PORT")
            .map(|port| port.parse().unwrap())
            .unwrap_or(2224),
        username: "testuser".into(),
        auth_method: AuthMethod::PublicKey {
            key_path: concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/docker/default-key-sshd/id_rsa"
            )
            .into(),
            passphrase: None,
        },
        compression: false,
        keepalive_interval: None,
        keepalive_max: None,
        connect_timeout: 5,
        proxy: None,
        tunnel: None,
        // Never write a disposable fixture's host key to the user's known_hosts.
        host_key_policy: HostKeyPolicy::Off,
        require_known_host_key: false,
        x11: None,
        terminal_only: false,
    }
}

fn rule(kind: ForwardKind, bind_port: u16, target_port: u16) -> ForwardRule {
    ForwardRule {
        rule_id: format!("fixture-{bind_port}"),
        name: format!("test-{bind_port}"),
        kind,
        bind_address: IP.into(),
        bind_port,
        target_host: Some(IP.into()),
        target_port: Some(target_port),
        start_on_connect: false,
    }
}

// A local and a remote forward form one complete circuit through sshd.
// Both ends stay in the test process, so assertions need no remote tools.
async fn circuit(
    manager: &ConnectionManager,
    remote_port: u16,
    target_port: u16,
) -> Result<(ForwardRun, ForwardRun)> {
    let local_port = TcpListener::bind((IP, 0)).await?.local_addr()?.port();
    let remote = rule(ForwardKind::Remote, remote_port, target_port);
    let local = rule(ForwardKind::Local, local_port, remote_port);
    let remote = manager.start_forward("A", None, remote).await?;
    let local = manager.start_forward("A", None, local).await?;
    Ok((local, remote))
}

async fn wait_for(manager: &ConnectionManager, condition: impl Fn(&[ForwardRun]) -> bool) {
    for _ in 0..150 {
        if condition(&manager.list_forwards().await) {
            return;
        }
        sleep(Duration::from_millis(30)).await;
    }
    panic!(
        "Unexpected forwarding state: {:?}",
        manager.list_forwards().await
    );
}

async fn assert_traffic(manager: &ConnectionManager, run: &ForwardRun, sent: u64, received: u64) {
    // A socket read may complete just before the relay task publishes its count.
    let traffic = || {
        let details = manager
            .get_forward_details(&run.run_id)
            .expect("run details");
        (details.bytes_sent, details.bytes_received)
    };
    for _ in 0..150 {
        if traffic() == (sent, received) {
            return;
        }
        sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(
        traffic(),
        (sent, received),
        "traffic for {:?}",
        run.rule.kind
    );
}

async fn expect_closed(socket: &mut TcpStream) {
    // A refused destination can surface as EOF or a TCP reset.
    assert!(!matches!(socket.read(&mut [0]).await, Ok(n) if n > 0));
}

#[tokio::test]
#[ignore = "requires the OpenSSH forwarding fixture"]
async fn bidirectional_data_half_close_cancel_rebind_and_transport_loss() -> Result<()> {
    let _port = PORT_31971.lock().await;
    timeout(Duration::from_secs(30), async {
        // The relay lets us drop just this transport without stopping Docker
        // or affecting concurrent tests on the same sshd.
        let mut config = config();
        let ssh_port = config.port;
        let proxy = TcpListener::bind((IP, 0)).await?;
        config.port = proxy.local_addr()?.port();
        let transport = tokio::spawn(async move {
            let (mut incoming, _) = proxy.accept().await.unwrap();
            let mut sshd = TcpStream::connect((IP, ssh_port)).await.unwrap();
            let _ = tokio::io::copy_bidirectional(&mut incoming, &mut sshd).await;
        });
        let manager = ConnectionManager::new();
        manager.create_connection("A".into(), config).await?;
        let service = TcpListener::bind((IP, 0)).await?;
        let (local, remote) = circuit(&manager, 31971, service.local_addr()?.port()).await?;
        let mut peer = TcpStream::connect((IP, local.actual_port)).await?;
        let (mut target, _) = service.accept().await?;
        wait_for(&manager, |runs| {
            runs.len() == 2 && runs.iter().all(|run| run.active_streams == 1)
        })
        .await;

        // Both halves remain open while the relay publishes midstream totals.
        let payload = vec![0x9c; 150_000];
        peer.write_all(&payload).await?;
        let mut request = vec![0; payload.len()];
        target.read_exact(&mut request).await?;
        assert_eq!(request, payload);
        target.write_all(b"ok").await?;
        let mut reply = [0; 2];
        peer.read_exact(&mut reply).await?;
        assert_eq!(&reply, b"ok");
        for run in [&local, &remote] {
            assert_traffic(&manager, run, payload.len() as u64, 2).await;
        }

        // The service can still return its final response after the client's EOF.
        peer.shutdown().await?;
        assert_eq!(target.read(&mut [0]).await?, 0);
        target.write_all(b"ack").await?;
        target.shutdown().await?;
        let mut response = Vec::new();
        peer.read_to_end(&mut response).await?;
        assert_eq!(response, b"ack");
        wait_for(&manager, |runs| {
            runs.iter().all(|run| run.active_streams == 0)
        })
        .await;
        for run in [&local, &remote] {
            assert_traffic(&manager, run, payload.len() as u64, 5).await;
        }

        let mut peer = TcpStream::connect((IP, local.actual_port)).await?;
        let (mut target, _) = service.accept().await?;
        peer.write_all(b"!").await?;
        assert_eq!(target.read_u8().await?, b'!');
        for run in [&local, &remote] {
            assert_traffic(&manager, run, payload.len() as u64 + 1, 5).await;
        }
        manager.stop_forward(&remote.run_id).await?;
        assert!(manager.get_forward_details(&remote.run_id).is_none());
        expect_closed(&mut target).await;
        expect_closed(&mut peer).await;

        // The local listener remains up even though its remote target is now closed.
        let mut refused = TcpStream::connect((IP, local.actual_port)).await?;
        expect_closed(&mut refused).await;
        wait_for(&manager, |runs| {
            runs.iter().any(|run| {
                run.run_id == local.run_id
                    && run
                        .last_error
                        .as_deref()
                        .is_some_and(|error| error.starts_with("Target connection failed"))
            })
        })
        .await;
        let details = manager.get_forward_details(&local.run_id).unwrap();
        assert!(details.recent_errors[0]
            .message
            .starts_with("Target connection failed"));
        assert_traffic(&manager, &local, payload.len() as u64 + 1, 5).await;

        let replacement = manager.start_forward("A", None, remote.rule).await?;
        assert_ne!(remote.run_id, replacement.run_id);
        assert_traffic(&manager, &replacement, 0, 0).await;

        let mut peer = TcpStream::connect((IP, local.actual_port)).await?;
        let (mut target, _) = service.accept().await?;
        transport.abort();
        expect_closed(&mut target).await;
        expect_closed(&mut peer).await;
        wait_for(&manager, |runs| runs.is_empty()).await;
        assert!(manager.get_forward_details(&local.run_id).is_none());
        assert!(manager.get_forward_details(&replacement.run_id).is_none());
        TcpListener::bind((IP, local.actual_port)).await?;
        manager.close_connection("A").await?;
        Ok(())
    })
    .await?
}

#[tokio::test]
#[ignore = "requires the OpenSSH forwarding fixture"]
async fn target_failure_recovery_and_unconfirmed_cancellation() -> Result<()> {
    let _port = PORT_31972.lock().await;
    timeout(Duration::from_secs(30), async {
        let manager = ConnectionManager::new();
        manager.create_connection("A".into(), config()).await?;
        let client = manager.get_connection("A").await.unwrap();
        let handle = client.read().await.get_session_handle().unwrap();
        let unavailable = TcpListener::bind((IP, 0)).await?.local_addr()?.port();
        let (local, remote) = circuit(&manager, 31972, unavailable).await?;
        let mut peer = TcpStream::connect((IP, local.actual_port)).await?;
        expect_closed(&mut peer).await;
        wait_for(&manager, |runs| {
            runs.iter().any(|run| {
                run.run_id == remote.run_id
                    && matches!(run.state, ForwardState::Listening)
                    && run.last_error.is_some()
            })
        })
        .await;

        let details = manager.get_forward_details(&remote.run_id).unwrap();
        assert_eq!(details.recent_errors.len(), 1);
        let failure = &details.recent_errors[0];
        assert!(failure.timestamp_ms > 0);
        assert!(!failure.message.is_empty());
        assert_traffic(&manager, &remote, 0, 0).await;

        let service = TcpListener::bind((IP, unavailable)).await?;
        let mut peer = TcpStream::connect((IP, local.actual_port)).await?;
        let (mut target, _) = service.accept().await?;
        target.write_all(b"ok").await?;
        let mut bytes = [0; 2];
        peer.read_exact(&mut bytes).await?;
        assert_eq!(&bytes, b"ok");
        assert_traffic(&manager, &remote, 0, 2).await;
        let recovered = manager.get_forward_details(&remote.run_id).unwrap();
        assert_eq!(recovered.recent_errors[0].message, failure.message);

        // Release out of band so the supervisor's cancel receives denial.
        // A late open on the same port must not reach the old target.
        handle.cancel_tcpip_forward(IP, 31972).await?;
        assert!(manager.stop_forward(&remote.run_id).await.is_err());
        expect_closed(&mut target).await;
        wait_for(&manager, |runs| {
            runs.iter().any(|run| {
                run.run_id == remote.run_id && matches!(run.state, ForwardState::ReleaseUnconfirmed)
            })
        })
        .await;
        let cancelled = manager.get_forward_details(&remote.run_id).unwrap();
        assert!(cancelled.recent_errors.len() >= 2);
        let newest = &cancelled.recent_errors[0];
        assert!(newest.timestamp_ms >= failure.timestamp_ms);
        let row = manager
            .list_forwards()
            .await
            .into_iter()
            .find(|run| run.run_id == remote.run_id)
            .unwrap();
        assert_eq!(row.last_error.as_deref(), Some(newest.message.as_str()));
        handle.tcpip_forward(IP, 31972).await?;
        let mut late = TcpStream::connect((IP, local.actual_port)).await?;
        expect_closed(&mut late).await;
        assert!(timeout(Duration::from_millis(200), service.accept())
            .await
            .is_err());
        manager.stop_forward(&remote.run_id).await?;
        manager.close_connection("A").await?;
        Ok(())
    })
    .await?
}

#[tokio::test]
#[ignore = "requires the OpenSSH forwarding fixture"]
async fn saved_rule_owner_and_shared_transport_cleanup() -> Result<()> {
    let _port = PORT_31972.lock().await;
    timeout(Duration::from_secs(30), async {
        let manager = ConnectionManager::new();
        manager.create_connection("A".into(), config()).await?;
        manager
            .create_reusable_connection("dashboard".into(), config())
            .await?;
        let dashboard = manager.get_connection("dashboard").await.unwrap();
        assert!(std::sync::Arc::ptr_eq(
            &dashboard,
            &manager.get_connection("A").await.unwrap()
        ));
        manager.create_connection("B".into(), config()).await?;
        let saved = Some("saved-host".to_owned());
        let rule = rule(ForwardKind::Remote, 31972, 8080);
        let run = manager
            .start_forward("A", saved.clone(), rule.clone())
            .await?;
        let duplicate = manager
            .start_forward("B", saved.clone(), rule.clone())
            .await?;
        assert_eq!(run.run_id, duplicate.run_id);
        assert_eq!(duplicate.owner_session_id, "A");
        // A second login cannot silently take a detached terminal's ID
        // while forwarding continues on the original SSH transport.
        assert!(manager
            .create_connection("A".into(), config())
            .await
            .is_err());
        assert!(std::sync::Arc::ptr_eq(
            &dashboard,
            &manager.get_connection("A").await.unwrap()
        ));
        manager.close_connection("B").await?;
        assert_eq!(manager.list_forwards().await.len(), 1);

        // Closing the logical owner must release the server listener even
        // though the underlying connection still serves dashboard requests.
        manager.create_connection("B".into(), config()).await?;
        manager.close_connection("A").await?;
        wait_for(&manager, |runs| runs.is_empty()).await;
        assert_eq!(
            dashboard
                .read()
                .await
                .execute_command("printf alive")
                .await?,
            "alive"
        );
        let replacement = manager.start_forward("B", saved, rule).await?;
        assert_eq!(replacement.owner_session_id, "B");
        assert_ne!(replacement.run_id, run.run_id);
        manager.close_connection("B").await?;
        manager.close_connection("dashboard").await?;
        Ok(())
    })
    .await?
}

#[tokio::test]
#[ignore = "requires the OpenSSH forwarding fixture with restricted PermitListen"]
async fn server_denial_leaves_ssh_usable() -> Result<()> {
    let manager = ConnectionManager::new();
    manager.create_connection("A".into(), config()).await?;
    let denied = rule(ForwardKind::Remote, 31973, 8080);
    assert!(manager.start_forward("A", None, denied).await.is_err());
    wait_for(&manager, |runs| {
        runs.len() == 1
            && matches!(runs[0].state, ForwardState::Failed)
            && runs[0].last_error.is_some()
    })
    .await;
    let client = manager.get_connection("A").await.unwrap();
    assert_eq!(
        client.read().await.execute_command("printf alive").await?,
        "alive"
    );
    manager.close_connection("A").await
}

#[tokio::test]
#[ignore = "requires the OpenSSH forwarding fixture"]
async fn concurrent_local_start_socks_conflict_and_editor_lease() -> Result<()> {
    timeout(Duration::from_secs(20), async {
        let manager = ConnectionManager::new();
        manager.create_connection("A".into(), config()).await?;
        manager.create_connection("B".into(), config()).await?;
        let saved = Some("saved-host".to_owned());
        let port = TcpListener::bind((IP, 0)).await?.local_addr()?.port();
        let local = rule(ForwardKind::Local, port, 22);
        let (a, b) = tokio::join!(
            manager.start_forward("A", saved.clone(), local.clone()),
            manager.start_forward("B", saved.clone(), local.clone()),
        );
        let (a, b) = (a?, b?);
        assert_eq!(a.run_id, b.run_id);
        assert_eq!(manager.list_forwards().await.len(), 1);
        let owner = &a.owner_session_id;
        let other = if owner == "A" { "B" } else { "A" };

        let proxy = ForwardRule {
            rule_id: "proxy".into(),
            kind: ForwardKind::Dynamic,
            target_host: None,
            target_port: None,
            ..local.clone()
        };
        assert!(manager
            .start_forward(other, None, proxy.clone())
            .await
            .is_err());
        let rows = manager.list_forwards().await;
        assert_eq!(rows.len(), 2);
        assert!(rows
            .iter()
            .any(|run| run.rule == proxy && run.state == ForwardState::Failed));
        let mut client = TcpStream::connect((IP, port)).await?;
        // Drain the entire identification line before checking for EOF.
        let mut banner = Vec::new();
        while !banner.ends_with(b"\n") && banner.len() < 255 {
            banner.push(client.read_u8().await?);
        }
        assert!(banner.starts_with(b"SSH-"));

        manager.stop_forwards_for_session(owner).await?;
        expect_closed(&mut client).await;
        assert!(manager.get_connection(owner).await.is_some());
        let started = manager.start_forward(other, None, proxy).await?;
        assert_eq!(manager.list_forwards().await.len(), 1);
        assert_eq!(manager.list_socks_proxies().await.len(), 1);
        assert!(manager.stop_forward(&a.run_id).await.is_err());

        // Stop during a partial SOCKS greeting, with no handshake timeout delay.
        let mut stalled = TcpStream::connect((IP, port)).await?;
        stalled.write_all(&[5]).await?;
        wait_for(&manager, |runs| runs[0].active_streams == 1).await;
        manager.stop_forward(&started.run_id).await?;
        expect_closed(&mut stalled).await;
        let retried = manager.start_forward(owner, saved, local).await?;
        assert_ne!(retried.run_id, a.run_id);
        manager.close_connection(owner).await?;
        manager.close_connection(other).await?;
        assert!(manager.list_forwards().await.is_empty());
        Ok(())
    })
    .await?
}

#[tokio::test]
#[ignore = "requires the OpenSSH forwarding fixture"]
async fn dynamic_counts_only_forwarded_payload() -> Result<()> {
    let _port = PORT_31971.lock().await;
    timeout(Duration::from_secs(20), async {
        let manager = ConnectionManager::new();
        manager.create_connection("A".into(), config()).await?;
        let service = TcpListener::bind((IP, 0)).await?;
        let remote = manager
            .start_forward(
                "A",
                None,
                rule(ForwardKind::Remote, 31971, service.local_addr()?.port()),
            )
            .await?;
        let bind_port = TcpListener::bind((IP, 0)).await?.local_addr()?.port();
        let dynamic = manager
            .start_forward(
                "A",
                None,
                ForwardRule {
                    target_host: None,
                    target_port: None,
                    ..rule(ForwardKind::Dynamic, bind_port, 0)
                },
            )
            .await?;
        let mut peer = TcpStream::connect((IP, dynamic.actual_port)).await?;
        // SOCKS4 CONNECT to the remote listener, with a NUL-terminated empty user ID.
        let [hi, lo] = remote.actual_port.to_be_bytes();
        peer.write_all(&[4, 1, hi, lo, 127, 0, 0, 1, 0]).await?;
        let mut reply = [0; 8];
        peer.read_exact(&mut reply).await?;
        assert_eq!(&reply[..2], &[0, 0x5a]);
        let (mut target, _) = service.accept().await?;
        assert_traffic(&manager, &dynamic, 0, 0).await;

        peer.write_all(b"data").await?;
        let mut data = [0; 4];
        target.read_exact(&mut data).await?;
        assert_eq!(&data, b"data");
        target.write_all(b"!").await?;
        assert_eq!(peer.read_u8().await?, b'!');
        assert_traffic(&manager, &dynamic, 4, 1).await;
        peer.shutdown().await?;
        assert_eq!(target.read(&mut [0]).await?, 0);
        target.shutdown().await?;
        assert_eq!(peer.read(&mut [0]).await?, 0);
        wait_for(&manager, |runs| {
            runs.iter().all(|run| run.active_streams == 0)
        })
        .await;
        assert_traffic(&manager, &dynamic, 4, 1).await;

        // SOCKS5 offers only username/password. This listener accepts only no-auth.
        let mut rejected = TcpStream::connect((IP, dynamic.actual_port)).await?;
        rejected.write_all(&[5, 1, 2]).await?;
        let mut method = [0; 2];
        rejected.read_exact(&mut method).await?;
        assert_eq!(method, [5, 0xff]);
        wait_for(&manager, |runs| {
            runs.iter()
                .any(|run| run.run_id == dynamic.run_id && run.last_error.is_some())
        })
        .await;
        let details = manager.get_forward_details(&dynamic.run_id).unwrap();
        assert!(details.recent_errors[0]
            .message
            .contains("no-authentication"));
        assert_traffic(&manager, &dynamic, 4, 1).await;
        manager.close_connection("A").await?;
        assert!(manager.get_forward_details(&dynamic.run_id).is_none());
        Ok(())
    })
    .await?
}

#[tokio::test]
#[ignore = "requires the OpenSSH forwarding fixture"]
async fn last_owner_releases_two_forwards_when_server_stops_replying() -> Result<()> {
    let _first = PORT_31971.lock().await;
    let _second = PORT_31972.lock().await;
    let mut config = config();
    let ssh_port = config.port;
    let proxy = TcpListener::bind((IP, 0)).await?;
    config.port = proxy.local_addr()?.port();
    let (pause, paused) = tokio::sync::oneshot::channel();
    let (ready, stalled) = tokio::sync::oneshot::channel();
    let transport = tokio::spawn(async move {
        let (mut incoming, _) = proxy.accept().await.unwrap();
        let mut sshd = TcpStream::connect((IP, ssh_port)).await.unwrap();
        tokio::select! {
            _ = tokio::io::copy_bidirectional(&mut incoming, &mut sshd) => panic!("early disconnect"),
            _ = paused => {}
        }
        // Hold both TCP sockets open without forwarding further replies.
        ready.send(()).unwrap();
        let _ = tokio::io::copy(&mut incoming, &mut tokio::io::sink()).await;
    });
    let manager = ConnectionManager::new();
    manager.create_connection("owner".into(), config).await?;
    for port in [31971, 31972] {
        manager
            .start_forward("owner", None, rule(ForwardKind::Remote, port, 8080))
            .await?;
    }
    pause.send(()).unwrap();
    stalled.await?;
    timeout(Duration::from_secs(4), manager.close_connection("owner")).await??;
    assert!(manager.list_forwards().await.is_empty());
    timeout(Duration::from_secs(4), transport).await??;
    Ok(())
}
