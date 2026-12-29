//! A real loopback SSH gateway. Each direct-tcpip channel runs another russh
//! server, so disconnecting the target and dropping the upstream connection
//! are independently observable without Docker, DNS or personal credentials.
use super::login::{Attempt, Busy, Expired, Route};
use super::{auto_auth::AutoKeyOptions, AuthMethod, HostKeyPolicy, SshConfig, TunnelConfig};
use crate::connection_manager::ConnectionManager;
use openssl::{rsa::Rsa, symm::Cipher};
use russh::keys::{Algorithm, PrivateKey};
use russh::server::{self, Auth, Response, VerifiedPublicKey};
use russh::{Channel, ChannelId, Disconnect};
use serde_json::Value;
use std::borrow::Cow;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::mpsc;
use tokio::time::timeout;

const PHRASE: &str = "fixture passphrase";

#[derive(Default)]
struct Counts {
    dials: AtomicUsize,
    gateway_closed: tokio::sync::Notify,
    challenges: AtomicUsize,
    answers: AtomicUsize,
    channels: AtomicUsize,
    target_logins: AtomicUsize,
}

struct Target(Arc<Counts>);

impl server::Handler for Target {
    type Error = russh::Error;

    async fn auth_publickey(
        &mut self,
        user: &str,
        _: VerifiedPublicKey<'_>,
    ) -> Result<Auth, Self::Error> {
        assert_eq!(user, "deploy");
        self.0.target_logins.fetch_add(1, Ordering::SeqCst);
        Ok(Auth::Accept)
    }
}

type TargetChannel = (server::Handle, ChannelId);

#[derive(Clone)]
struct Gateway {
    counts: Arc<Counts>,
    opened: mpsc::UnboundedSender<TargetChannel>,
    target: Arc<server::Config>,
}

impl server::Handler for Gateway {
    type Error = russh::Error;

    async fn auth_keyboard_interactive<'a>(
        &'a mut self,
        user: &str,
        _: &str,
        response: Option<Response<'a>>,
    ) -> Result<Auth, Self::Error> {
        assert_eq!(user, "ops");
        if let Some(mut answers) = response {
            self.counts.answers.fetch_add(1, Ordering::SeqCst);
            assert_eq!(answers.next().as_deref(), Some("allow".as_bytes()));
            return Ok(Auth::Accept);
        }
        self.counts.challenges.fetch_add(1, Ordering::SeqCst);
        Ok(Auth::Partial {
            name: Cow::Borrowed("Gateway"),
            instructions: Cow::Borrowed(""),
            prompts: Cow::Owned(vec![(Cow::Borrowed("Code"), false)]),
        })
    }

    async fn channel_open_direct_tcpip(
        &mut self,
        channel: Channel<server::Msg>,
        host: &str,
        port: u32,
        _: &str,
        _: u32,
        reply: server::ChannelOpenHandle,
        session: &mut server::Session,
    ) -> Result<(), Self::Error> {
        assert_eq!((host, port), ("target.test", 22));
        self.counts.channels.fetch_add(1, Ordering::SeqCst);
        self.opened.send((session.handle(), channel.id())).unwrap();
        reply.accept().await;
        let target = Target(self.counts.clone());
        let config = self.target.clone();
        tokio::spawn(async move {
            let connection = server::run_stream(config, channel.into_stream(), target)
                .await
                .unwrap();
            let _ = connection.await;
        });
        Ok(())
    }
}

struct Fixture {
    manager: ConnectionManager,
    profile: SshConfig,
    channels: mpsc::UnboundedReceiver<TargetChannel>,
    counts: Arc<Counts>,
    accept: tokio::task::JoinHandle<()>,
    _keys: tempfile::TempDir,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.accept.abort();
    }
}

fn server_config() -> Arc<server::Config> {
    Arc::new(server::Config {
        keys: vec![PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap()],
        auth_rejection_time: Duration::ZERO,
        ..Default::default()
    })
}

impl Fixture {
    async fn new() -> Self {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let port = listener.local_addr().unwrap().port();
        let (opened, channels) = mpsc::unbounded_channel();
        let counts = Arc::new(Counts::default());
        let gateway = Gateway {
            counts: counts.clone(),
            opened,
            target: server_config(),
        };
        let accept = tokio::spawn(async move {
            let config = server_config();
            loop {
                let (stream, _) = listener.accept().await.unwrap();
                gateway.counts.dials.fetch_add(1, Ordering::SeqCst);
                let handler = gateway.clone();
                let counts = gateway.counts.clone();
                let config = config.clone();
                tokio::spawn(async move {
                    let connection = server::run_stream(config, stream, handler).await.unwrap();
                    let _ = connection.await;
                    counts.gateway_closed.notify_one();
                });
            }
        });
        let keys = tempfile::tempdir().unwrap();
        let identity = keys.path().join("target.pem");
        let pem = Rsa::generate(2048)
            .unwrap()
            .private_key_to_pem_passphrase(Cipher::aes_256_cbc(), PHRASE.as_bytes())
            .unwrap();
        std::fs::write(&identity, pem).unwrap();
        let profile = SshConfig {
            host: "target.test".into(),
            port: 22,
            username: "deploy".into(),
            auth_method: AuthMethod::AutoKey {
                options: AutoKeyOptions {
                    identity_files: Some(vec![identity.display().to_string()]),
                    identity_agent: Some("none".into()),
                    identities_only: true,
                    endpoint: "target".into(),
                    ..Default::default()
                },
            },
            terminal_only: false,
            compression: false,
            keepalive_interval: None,
            keepalive_max: None,
            proxy: None,
            tunnel: Some(TunnelConfig {
                via: None,
                options: None,
                host: "127.0.0.1".into(),
                port,
                username: "ops".into(),
                auth_method: AuthMethod::KeyboardInteractive,
            }),
            host_key_policy: HostKeyPolicy::Off,
            require_known_host_key: false,
            connect_timeout: 5,
            x11: None,
        };
        Self {
            manager: ConnectionManager::new(),
            profile,
            channels,
            counts,
            accept,
            _keys: keys,
        }
    }

    fn assert_counts(&self, target_channels: usize, target_logins: usize) {
        assert_eq!(self.counts.dials.load(Ordering::SeqCst), 1);
        assert_eq!(self.counts.challenges.load(Ordering::SeqCst), 1);
        assert_eq!(self.counts.answers.load(Ordering::SeqCst), 1);
        assert_eq!(self.counts.channels.load(Ordering::SeqCst), target_channels);
        assert_eq!(
            self.counts.target_logins.load(Ordering::SeqCst),
            target_logins
        );
    }

    async fn dashboard(&self) -> anyhow::Result<()> {
        let attempt = self.manager.logins.begin(
            "dashboard",
            "refresh",
            Route::ssh(&self.profile, false),
            None,
            true,
            None,
        )?;
        attempt.resume(None)?;
        attempt
            .run(self.manager.create_ssh_connection(
                "dashboard".into(),
                self.profile.clone(),
                true,
                None,
            ))
            .await
    }

    async fn interrupt_unlock(&mut self, upstream: bool) -> Option<String> {
        let manager = &self.manager;
        let profile = &self.profile;
        let (first, mut progress) = begin(manager, profile, "A", "first");
        first.resume(None).unwrap();
        let login = first.run(manager.create_ssh_connection(
            "A".into(),
            profile.clone(),
            false,
            first.sink(),
        ));
        let interrupt = async {
            let code = decision(&mut progress, "first", 0, "challenge").await;
            assert_eq!(manager.logins.snapshot("A", "first").unwrap()["id"], code);
            assert!(!manager.logins.respond("B", "first", &code, None));
            assert!(!manager.logins.respond("A", "old", &code, None));

            // A second tab aiming at a different target shares the same
            // gateway account. It must stop here without dialing or queuing.
            let mut other = profile.clone();
            other.host = "other.test".into();
            let (blocked, _) = begin(manager, &other, "B", "second");
            let conflict = blocked.resume(None).unwrap_err();
            assert_eq!(conflict.downcast_ref::<Busy>().unwrap().0, "A");
            drop(blocked);
            assert!(manager
                .logins
                .respond("A", "first", &code, Some(vec!["allow".into()])));
            assert!(!manager.logins.respond("A", "first", &code, None));
            let unlock = decision(&mut progress, "first", 1, "unlock").await;
            // The gateway account is released as soon as the gateway accepts,
            // even though the original tab still owns the authenticated session.
            let (available, _) = begin(manager, &other, "B", "manual");
            available.resume(None).unwrap();
            drop(available);

            let (gateway, target) = self.channels.recv().await.unwrap();
            if upstream {
                gateway
                    .disconnect(Disconnect::ByApplication, "Closed".into(), String::new())
                    .await
                    .unwrap();
            } else {
                gateway.close(target).await.unwrap();
            }
            unlock
        };
        let (result, unlock) = tokio::join!(login, interrupt);
        assert!(result.is_err());
        assert!(!manager.logins.respond(
            "A",
            "first",
            &unlock,
            Some(vec![PHRASE.into(), "once".into()])
        ));
        assert_eq!(first.has_lost_upstream(), upstream);
        let token = first.park();
        drop(first);
        assert!(manager.logins.snapshot("A", "first").is_none());
        assert!(manager.get_connection("A").await.is_none());
        self.assert_counts(1, 0);
        token
    }
}

fn begin(
    manager: &ConnectionManager,
    profile: &SshConfig,
    connection: &str,
    attempt: &str,
) -> (Arc<Attempt>, mpsc::UnboundedReceiver<Value>) {
    let (tx, rx) = mpsc::unbounded_channel();
    let attempt = manager
        .logins
        .begin(
            connection,
            attempt,
            Route::ssh(profile, false).profile(Some("saved"), Some("revision-1")),
            Some(Arc::new(move |event| {
                tx.send(event)?;
                Ok(())
            })),
            false,
            Some(profile.reuse_key().unwrap()),
        )
        .unwrap();
    (attempt, rx)
}

async fn decision(
    progress: &mut mpsc::UnboundedReceiver<Value>,
    attempt: &str,
    hop: usize,
    kind: &str,
) -> String {
    loop {
        let update = progress.recv().await.unwrap();
        assert_eq!(update["connection_id"], "A");
        assert_eq!(update["attempt_id"], attempt);
        assert_eq!(update["hop_count"], 2);
        if update["state"] == "ask" {
            assert_eq!(update["hop_index"], hop);
            assert_eq!(update["request"]["kind"], kind);
            assert_eq!(
                update["request"]["username"],
                if hop == 0 { "ops" } else { "deploy" }
            );
            return update["id"].as_str().unwrap().to_owned();
        }
    }
}

#[tokio::test]
async fn reconnect_resumes_only_the_target_and_authenticates_the_gateway_once() {
    timeout(Duration::from_secs(15), async {
        let mut fixture = Fixture::new().await;
        let token = fixture
            .interrupt_unlock(false)
            .await
            .expect("retain gateway");
        let manager = &fixture.manager;
        // A retained gateway alone is not a complete session that can be
        // leased by a dashboard, nor is it permission to log in again.
        assert!(fixture
            .dashboard()
            .await
            .unwrap_err()
            .is::<super::auth_prompt::NeedsInput>());
        fixture.assert_counts(1, 0);
        let (wrong_tab, _) = begin(manager, &fixture.profile, "B", "wrong");
        assert!(wrong_tab.resume(Some(&token)).unwrap_err().is::<Expired>());
        drop(wrong_tab);

        let (retry, mut progress) = begin(manager, &fixture.profile, "A", "retry");
        retry.resume(Some(&token)).unwrap();
        assert!(!manager.logins.cancel("A", "first"));
        let login = retry.run(manager.create_ssh_connection(
            "A".into(),
            fixture.profile.clone(),
            false,
            retry.sink(),
        ));
        let unlock = async {
            let id = decision(&mut progress, "retry", 1, "unlock").await;
            assert!(!manager.logins.respond("A", "first", &id, None));
            assert!(manager.logins.respond(
                "A",
                "retry",
                &id,
                Some(vec![PHRASE.into(), "once".into()])
            ));
        };
        let (result, ()) = tokio::join!(login, unlock);
        result.unwrap();
        drop(retry);
        // Once the interactive terminal is published the dashboard may
        // borrow it. Transfer expansion must not create fresh SSH sessions.
        fixture.dashboard().await.unwrap();
        let owner = manager.get_connection("A").await.unwrap();
        assert!(Arc::ptr_eq(
            &owner,
            &manager.get_connection("dashboard").await.unwrap()
        ));
        assert!(owner
            .read()
            .await
            .open_extra_transfer_sessions(
                2,
                super::CHANNEL_WINDOW_SIZE,
                &tokio_util::sync::CancellationToken::new()
            )
            .await
            .is_empty());
        drop(owner);
        manager.close_connection("dashboard").await.unwrap();
        assert!(manager.get_connection("B").await.is_none());
        fixture.assert_counts(2, 1);
        manager.close_connection("A").await.unwrap();
        fixture.counts.gateway_closed.notified().await;

        let (replay, _) = begin(manager, &fixture.profile, "A", "replay");
        assert!(replay.resume(Some(&token)).unwrap_err().is::<Expired>());
        fixture.assert_counts(2, 1);
    })
    .await
    .expect("target-only reconnect timed out");
}

#[tokio::test]
async fn losing_the_gateway_invalidates_the_target_prompt_and_never_redials() {
    timeout(Duration::from_secs(15), async {
        let mut fixture = Fixture::new().await;
        assert!(fixture.interrupt_unlock(true).await.is_none());
        fixture.assert_counts(1, 0);
    })
    .await
    .expect("upstream loss did not end the login");
}

#[tokio::test]
async fn closing_or_expiring_a_retained_route_releases_the_gateway() {
    for close_tab in [true, false] {
        let mut fixture = Fixture::new().await;
        let token = timeout(Duration::from_secs(15), fixture.interrupt_unlock(false))
            .await
            .unwrap()
            .expect("retain gateway");
        let manager = &fixture.manager;
        if close_tab {
            assert!(manager.logins.cancel("A", &token));
        } else {
            tokio::time::pause();
            tokio::time::advance(Duration::from_secs(181)).await;
            tokio::time::resume();
        }
        timeout(
            Duration::from_secs(3),
            fixture.counts.gateway_closed.notified(),
        )
        .await
        .expect("gateway should be released");
        let (retry, _) = begin(manager, &fixture.profile, "A", "retry");
        assert!(retry.resume(Some(&token)).unwrap_err().is::<Expired>());
        fixture.assert_counts(1, 0);
    }
}

#[tokio::test]
async fn only_changing_the_saved_profile_owning_the_prefix_releases_it() {
    timeout(Duration::from_secs(15), async {
        let mut fixture = Fixture::new().await;
        let token = fixture.interrupt_unlock(false).await.unwrap();
        let registry = &fixture.manager.logins;
        registry.invalidate("unrelated", "revision-2");
        registry.invalidate("saved", "revision-1");
        let (retry, _) = begin(&fixture.manager, &fixture.profile, "A", "retry");
        retry.resume(Some(&token)).unwrap();
        let fresh = retry.park().unwrap();
        drop(retry);
        registry.invalidate("saved", "revision-2");
        fixture.counts.gateway_closed.notified().await;
        assert!(!registry.cancel("A", &fresh));
        fixture.assert_counts(1, 0);
    })
    .await
    .expect("profile change should release its retained gateway");
}

#[tokio::test]
async fn revision_change_revokes_background_and_transfer_dials_only_for_that_profile() {
    use super::login::{expansion, Registry};
    use crate::sftp_client::SftpConfig;
    use tokio_util::sync::CancellationToken;

    let config = SftpConfig {
        host: "host.test".into(),
        port: 22,
        username: "user".into(),
        auth_method: AuthMethod::Password {
            password: String::new(),
        },
        options: None,
        tunnel: None,
        host_key_policy: HostKeyPolicy::Off,
        require_known_host_key: false,
        connect_timeout: 5,
    };
    let registry = Registry::default();
    let begin_attempt =
        |connection: &str, saved: Option<&str>, revision: Option<&str>, background: bool| {
            registry
                .begin(
                    connection,
                    "attempt",
                    Route::sftp(&config, false).profile(saved, revision),
                    None,
                    background,
                    None,
                )
                .unwrap()
        };
    let first = begin_attempt("A", Some("one"), Some("v1"), false);
    let duplicate = begin_attempt("A-copy", Some("one"), Some("v1"), true);
    let other = begin_attempt("B", Some("two"), Some("v1"), true);
    let adhoc = begin_attempt("ephemeral", None, None, false);
    let old = first.run(async { expansion() }).await;
    let unaffected = other.run(async { expansion() }).await;
    let ephemeral = adhoc.run(async { expansion() }).await;
    let cancel = CancellationToken::new();
    let (started, waiting) = tokio::sync::oneshot::channel();
    let in_flight = old.collect(
        &cancel,
        [async move {
            started.send(()).unwrap();
            std::future::pending::<usize>().await
        }],
    );
    let update = async {
        waiting.await.unwrap();
        registry.invalidate("one", "v2");
    };
    let (result, ()) = timeout(Duration::from_secs(1), async {
        tokio::join!(in_flight, update)
    })
    .await
    .expect("the pending transfer dial should stop");
    assert!(result.is_empty());
    assert!(duplicate.cancelled());
    assert!(!first.cancelled() && !other.cancelled() && !adhoc.cancelled());
    assert!(old
        .collect(&cancel, [async { panic!("stale dial started") }])
        .await
        .is_empty());
    assert_eq!(unaffected.collect(&cancel, [async { 7 }]).await, [7]);
    assert_eq!(ephemeral.collect(&cancel, [async { 9 }]).await, [9]);

    for stale in [Some("v1"), None] {
        let obsolete = begin_attempt("obsolete", Some("one"), stale, true);
        assert!(obsolete
            .resume(None)
            .unwrap_err()
            .is::<super::auth_prompt::NeedsInput>());
    }
    let fresh = begin_attempt("current", Some("one"), Some("v2"), true);
    registry.invalidate("one", "v2");
    assert!(!fresh.cancelled());
    fresh.resume(None).unwrap();
    let current = fresh.run(async { expansion() }).await;
    assert_eq!(current.collect(&cancel, [async { 8 }]).await, [8]);

    registry.reset();
    assert!(fresh.cancelled() && first.cancelled() && other.cancelled() && adhoc.cancelled());
    assert!(current.collect(&cancel, [async { 8 }]).await.is_empty());
    assert!(ephemeral.collect(&cancel, [async { 9 }]).await.is_empty());
    let new_window = begin_attempt("current", Some("one"), Some("v3"), true);
    new_window.resume(None).unwrap();
}

#[test]
fn cancellation_also_covers_local_keychain_lookup_before_dialing() {
    let registry = super::login::Registry::default();
    let first = registry.prepare("tab", "1").unwrap();
    assert!(!registry.cancel("tab", "other"));
    assert!(registry.prepare("tab", "2").is_err());
    assert!(registry.cancel("tab", "1"));
    assert!(first.cancelled());
    let next = registry.prepare("tab", "2").unwrap();
    assert!(!registry.cancel("tab", "1"));
    assert!(!next.cancelled());
    let reload = registry.prepare("tab", "3").unwrap();
    registry.reset();
    assert!(reload.cancelled());
}
