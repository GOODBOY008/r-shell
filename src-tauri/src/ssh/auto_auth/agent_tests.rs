//! Disposable SSH/agent servers: no user keys, sockets or known_hosts access.
use super::*;
use crate::ssh::{auth_timeout_for, authenticate_session, AuthMethod, HostKeyPolicy};
use russh::keys::agent::server::{self as agent_server, Agent, MessageType};
use russh::keys::Algorithm;
use russh::server::{self, Auth, PublicKeyOffer, VerifiedPublicKey};
use std::path::Path;
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc, Mutex,
};
use tokio::task::JoinHandle;

struct Task(JoinHandle<()>);
impl Drop for Task {
    fn drop(&mut self) {
        self.0.abort();
    }
}

#[derive(Clone, Default)]
struct AgentPolicy {
    stall_listing: bool,
    refuse_signing: bool,
    signing_delay: Duration,
    signatures: Arc<AtomicUsize>,
}

impl Agent for AgentPolicy {
    async fn confirm_request(&self, message: MessageType) -> bool {
        match message {
            MessageType::RequestKeys if self.stall_listing => std::future::pending().await,
            MessageType::Sign => {
                self.signatures.fetch_add(1, Ordering::SeqCst);
                tokio::time::sleep(self.signing_delay).await;
                !self.refuse_signing
            }
            _ => true,
        }
    }
}

struct TestAgent {
    path: String,
    policy: AgentPolicy,
    _task: Task,
}

impl TestAgent {
    async fn start(path: &Path, keys: &[&PrivateKey], policy: AgentPolicy) -> Self {
        let listener = tokio::net::UnixListener::bind(path).unwrap();
        let incoming = futures::stream::poll_fn(move |cx| {
            listener
                .poll_accept(cx)
                .map(|result| Some(result.map(|(stream, _)| stream)))
        });
        let server_policy = policy.clone();
        let task = tokio::spawn(async move {
            agent_server::serve(incoming, server_policy).await.unwrap();
        });
        let mut client = AgentClient::connect_uds(path).await.unwrap();
        for key in keys {
            client.add_identity(key, &[]).await.unwrap();
        }
        Self {
            path: path.to_string_lossy().into_owned(),
            policy,
            _task: Task(task),
        }
    }

    fn signatures(&self) -> usize {
        self.policy.signatures.load(Ordering::SeqCst)
    }
}

#[derive(Debug, PartialEq, Eq)]
enum KeyEvent {
    Offered(Algorithm),
    Verified(Algorithm),
}

struct AcceptKey {
    key: PublicKey,
    required_rsa_hash: Option<HashAlg>,
    require_second_factor: bool,
    events: Arc<Mutex<Vec<KeyEvent>>>,
}
impl server::Handler for AcceptKey {
    type Error = russh::Error;

    async fn auth_publickey_offered(
        &mut self,
        _user: &str,
        key: PublicKeyOffer<'_>,
    ) -> Result<Auth, Self::Error> {
        self.events
            .lock()
            .unwrap()
            .push(KeyEvent::Offered(key.algorithm.clone()));
        let allowed = self
            .required_rsa_hash
            .is_none_or(|hash| *key.algorithm == (Algorithm::Rsa { hash: Some(hash) }));
        Ok(if key.public_key == &self.key && allowed {
            Auth::Accept
        } else {
            Auth::reject()
        })
    }

    async fn auth_publickey(
        &mut self,
        _user: &str,
        key: VerifiedPublicKey<'_>,
    ) -> Result<Auth, Self::Error> {
        self.events
            .lock()
            .unwrap()
            .push(KeyEvent::Verified(key.algorithm.clone()));
        if key.public_key != &self.key {
            return Ok(Auth::reject());
        }
        if self.require_second_factor {
            return Ok(Auth::Reject {
                proceed_with_methods: Some(keyboard_interactive_methods()),
                partial_success: true,
            });
        }
        Ok(Auth::Accept)
    }
}

async fn session(accepted: &PrivateKey) -> (client::Handle<Client>, Task) {
    session_with_auth(accepted, false).await
}

fn keyboard_interactive_methods() -> russh::MethodSet {
    [russh::MethodKind::KeyboardInteractive].as_slice().into()
}

async fn session_with_auth(
    accepted: &PrivateKey,
    require_second_factor: bool,
) -> (client::Handle<Client>, Task) {
    let handler = AcceptKey {
        key: accepted.public_key().clone(),
        required_rsa_hash: None,
        require_second_factor,
        events: Default::default(),
    };
    session_with_server(handler, russh::Preferred::DEFAULT).await
}

async fn session_with_server(
    handler: AcceptKey,
    preferred: russh::Preferred,
) -> (client::Handle<Client>, Task) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let config = Arc::new(server::Config {
        keys: vec![key()],
        preferred,
        auth_rejection_time: Duration::ZERO,
        ..Default::default()
    });
    let task = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let connection = server::run_stream(config, stream, handler).await.unwrap();
        let _ = connection.await;
    });
    let (handler, _) = Client::with_known_hosts(
        "127.0.0.1",
        port,
        None,
        HostKeyPolicy::Off,
        crate::ssh::fresh_x11_registry(),
    );
    let session = client::connect(
        Arc::new(client::Config::default()),
        ("127.0.0.1", port),
        handler,
    )
    .await
    .unwrap();
    (session, Task(task))
}

fn key() -> PrivateKey {
    PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap()
}

fn directory() -> tempfile::TempDir {
    // Keep UDS paths below macOS's sockaddr_un length limit.
    tempfile::Builder::new()
        .prefix("rshell-agent-")
        .tempdir_in("/tmp")
        .unwrap()
}

fn options() -> AutoKeyOptions {
    AutoKeyOptions {
        identity_files: Some(vec![]),
        endpoint: "test target".into(),
        ..Default::default()
    }
}

#[tokio::test]
async fn rsa_file_uses_the_best_advertised_signature_and_stops_after_partial_success() {
    let dir = directory();
    let path = dir.path().join("identity");
    let rsa = openssl::rsa::Rsa::generate(2048).unwrap();
    std::fs::write(&path, rsa.private_key_to_pem().unwrap()).unwrap();
    let accepted = russh::keys::load_secret_key(&path, None).unwrap();
    let options = AutoKeyOptions {
        identity_files: Some(vec![path.display().to_string()]),
        identity_agent: Some("none".into()),
        ..options()
    };

    let sha256 = Algorithm::Rsa {
        hash: Some(HashAlg::Sha256),
    };
    let sha512 = Algorithm::Rsa {
        hash: Some(HashAlg::Sha512),
    };
    // russh advertises preferred.key as server-sig-algs. Keep Ed25519 for
    // the host key and advertise SHA-256 first even when both are available.
    for (advertised, expected) in [
        (vec![Algorithm::Ed25519, sha256.clone()], sha256.clone()),
        (vec![Algorithm::Ed25519, sha256, sha512.clone()], sha512),
    ] {
        let events = Arc::new(Mutex::new(Vec::new()));
        let handler = AcceptKey {
            key: accepted.public_key().clone(),
            required_rsa_hash: None,
            require_second_factor: true,
            events: events.clone(),
        };
        let preferred = russh::Preferred {
            key: advertised.into(),
            ..russh::Preferred::DEFAULT
        };
        let (mut session, _server) = session_with_server(handler, preferred).await;
        let result = authenticate(&mut session, "user", &options, Duration::from_secs(5), None)
            .await
            .unwrap();
        assert_eq!(
            result,
            client::AuthResult::Failure {
                remaining_methods: keyboard_interactive_methods(),
                partial_success: true,
            }
        );
        assert_eq!(
            *events.lock().unwrap(),
            [
                KeyEvent::Offered(expected.clone()),
                KeyEvent::Verified(expected)
            ]
        );
    }
}

#[tokio::test]
async fn an_unknown_rsa_hint_gives_the_next_identity_a_turn_before_retrying() {
    let dir = directory();
    let rsa = dir.path().join("rsa");
    let ed = dir.path().join("ed");
    let accepted = key();
    std::fs::write(
        &rsa,
        openssl::rsa::Rsa::generate(2048)
            .unwrap()
            .private_key_to_pem()
            .unwrap(),
    )
    .unwrap();
    std::fs::write(
        &ed,
        accepted.to_openssh(Default::default()).unwrap().as_bytes(),
    )
    .unwrap();
    let events = Arc::new(Mutex::new(Vec::new()));
    let handler = AcceptKey {
        key: accepted.public_key().clone(),
        required_rsa_hash: None,
        require_second_factor: false,
        events: events.clone(),
    };
    let preferred = russh::Preferred {
        key: vec![Algorithm::Ed25519].into(),
        ..russh::Preferred::DEFAULT
    };
    let (mut session, _server) = session_with_server(handler, preferred).await;
    let options = AutoKeyOptions {
        identity_agent: Some("none".into()),
        identity_files: Some(vec![rsa.display().to_string(), ed.display().to_string()]),
        ..options()
    };
    let result = authenticate(&mut session, "user", &options, Duration::from_secs(5), None)
        .await
        .unwrap();
    assert_eq!(result, client::AuthResult::Success);
    assert_eq!(
        *events.lock().unwrap(),
        [
            // russh returns the same hint for no RSA and no advertisement.
            KeyEvent::Offered(Algorithm::Rsa {
                hash: Some(HashAlg::Sha512)
            }),
            KeyEvent::Offered(Algorithm::Ed25519),
            KeyEvent::Verified(Algorithm::Ed25519)
        ]
    );
}

#[tokio::test]
async fn unlock_precedes_fallback_and_skip_only_resumes_an_unchanged_key() {
    let dir = directory();
    let file = dir.path().join("ready");
    let locked = dir.path().join("locked");
    let pem = openssl::rsa::Rsa::generate(2048)
        .unwrap()
        .private_key_to_pem()
        .unwrap();
    let accepted = decode_secret_key(std::str::from_utf8(&pem).unwrap(), None).unwrap();
    std::fs::write(&locked, b"-----BEGIN ENCRYPTED PRIVATE KEY-----\n").unwrap();
    let config = AutoKeyOptions {
        identity_files: Some(vec![
            file.display().to_string(),
            locked.display().to_string(),
        ]),
        identity_agent: Some("none".into()),
        ..options()
    };
    let sha512 = Algorithm::Rsa {
        hash: Some(HashAlg::Sha512),
    };
    let sha256 = Algorithm::Rsa {
        hash: Some(HashAlg::Sha256),
    };
    for action in ["skip", "cancel", "replace"] {
        std::fs::write(&file, &pem).unwrap();
        let events = Arc::new(Mutex::new(Vec::new()));
        // An older server advertises both hashes and never sends an update.
        let handler = AcceptKey {
            key: accepted.public_key().clone(),
            required_rsa_hash: Some(HashAlg::Sha256),
            require_second_factor: false,
            events: events.clone(),
        };
        let (mut session, _server) = session_with_server(handler, russh::Preferred::DEFAULT).await;
        let (ctx, mut requests) = auth_prompt::test_context("host", 22);
        let login = authenticate(
            &mut session,
            "user",
            &config,
            Duration::from_secs(5),
            Some(&ctx),
        );
        let answer = async {
            let request = requests.recv().await.unwrap();
            assert_eq!(
                request.unlock.unwrap().key_path,
                locked.display().to_string()
            );
            assert_eq!(*events.lock().unwrap(), [KeyEvent::Offered(sha512.clone())]);
            if action == "replace" {
                std::fs::write(
                    &file,
                    key().to_openssh(Default::default()).unwrap().as_bytes(),
                )
                .unwrap();
            }
            assert!(auth_prompt::respond(
                &request.id,
                (action != "cancel").then(Vec::new)
            ));
        };
        let (result, ()) = tokio::time::timeout(Duration::from_secs(10), async {
            tokio::join!(login, answer)
        })
        .await
        .unwrap();
        match action {
            "skip" => {
                assert_eq!(result.unwrap(), client::AuthResult::Success);
                assert_eq!(
                    *events.lock().unwrap(),
                    [
                        KeyEvent::Offered(sha512.clone()),
                        KeyEvent::Offered(sha256.clone()),
                        KeyEvent::Verified(sha256.clone())
                    ]
                );
            }
            "replace" => assert!(result.unwrap_err().to_string().contains("SSH key changed")),
            _ => assert!(result.unwrap_err().is::<auth_prompt::Cancelled>()),
        }
        if action != "skip" {
            assert_eq!(*events.lock().unwrap(), [KeyEvent::Offered(sha512.clone())]);
        }
    }
}

#[tokio::test]
async fn limited_rsa_agents_need_only_one_approval_when_the_server_accepts_both() {
    check_agent_hash(false, 2).await; // SSH_AGENT_RSA_SHA2_256
    check_agent_hash(true, 4).await; // SSH_AGENT_RSA_SHA2_512
}

async fn check_agent_hash(prefer_sha512: bool, allowed_flag: u32) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let dir = directory();
    let pem = openssl::rsa::Rsa::generate(2048)
        .unwrap()
        .private_key_to_pem()
        .unwrap();
    let accepted = decode_secret_key(std::str::from_utf8(&pem).unwrap(), None).unwrap();
    let signer = TestAgent::start(
        &dir.path().join("signer"),
        &[&accepted],
        AgentPolicy::default(),
    )
    .await;
    let socket = dir.path().join("restricted");
    let listener = tokio::net::UnixListener::bind(&socket).unwrap();
    let mut backend = tokio::net::UnixStream::connect(&signer.path).await.unwrap();
    // Forward to the real test signer only for the agent's supported flag.
    let flags = Arc::new(Mutex::new(Vec::new()));
    let observed = flags.clone();
    let _agent = Task(tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        while let Ok(len) = stream.read_u32().await {
            let mut packet = vec![0; len as usize];
            stream.read_exact(&mut packet).await.unwrap();
            if packet[0] == 13 {
                let flag = u32::from_be_bytes(packet[packet.len() - 4..].try_into().unwrap());
                observed.lock().unwrap().push(flag);
                if flag != allowed_flag {
                    stream.write_all(&[0, 0, 0, 1, 5]).await.unwrap();
                    continue;
                }
            }
            backend.write_u32(len).await.unwrap();
            backend.write_all(&packet).await.unwrap();
            let size = backend.read_u32().await.unwrap();
            packet.resize(size as usize, 0);
            backend.read_exact(&mut packet).await.unwrap();
            stream.write_u32(size).await.unwrap();
            stream.write_all(&packet).await.unwrap();
        }
    }));
    let (mut session, _server) = session(&accepted).await;
    let options = AutoKeyOptions {
        identity_agent: Some(socket.display().to_string()),
        prefer_agent_rsa_sha512: prefer_sha512,
        ..options()
    };
    let result = authenticate(&mut session, "user", &options, Duration::from_secs(5), None).await;
    assert_eq!(*flags.lock().unwrap(), [allowed_flag]);
    assert_eq!(result.unwrap(), client::AuthResult::Success);
    assert_eq!(signer.signatures(), 1);
}

#[tokio::test]
async fn a_refused_configured_rsa_identity_is_not_reprompted_as_an_unlisted_agent_key() {
    let dir = directory();
    let pem = openssl::rsa::Rsa::generate(2048)
        .unwrap()
        .private_key_to_pem()
        .unwrap();
    let accepted = decode_secret_key(std::str::from_utf8(&pem).unwrap(), None).unwrap();
    let path = dir.path().join("configured.pub");
    std::fs::write(&path, accepted.public_key().to_openssh().unwrap()).unwrap();
    let signer = TestAgent::start(
        &dir.path().join("signer"),
        &[&accepted],
        AgentPolicy {
            refuse_signing: true,
            ..Default::default()
        },
    )
    .await;
    let (mut session, _server) = session(&accepted).await;
    let options = AutoKeyOptions {
        identity_files: Some(vec![path.display().to_string()]),
        identity_agent: Some(signer.path.clone()),
        ..options()
    };
    assert!(
        authenticate(&mut session, "user", &options, Duration::from_secs(5), None)
            .await
            .is_err()
    );
    assert_eq!(signer.signatures(), 1);
}

#[tokio::test]
async fn accepted_local_and_agent_keys_preserve_the_remaining_auth_methods() {
    let dir = directory();
    let accepted = key();
    let path = dir.path().join("identity");
    std::fs::write(
        &path,
        accepted.to_openssh(Default::default()).unwrap().as_bytes(),
    )
    .unwrap();
    let agent = TestAgent::start(
        &dir.path().join("agent.sock"),
        &[&accepted],
        AgentPolicy::default(),
    )
    .await;
    for (files, agents) in [
        (vec![path.to_string_lossy().into_owned()], vec![]),
        (vec![], vec![agent.path.clone()]),
    ] {
        let (mut session, _server) = session_with_auth(&accepted, true).await;
        let options = AutoKeyOptions {
            identity_files: Some(files),
            ..options()
        };
        let result = authenticate_with_candidates(
            &mut session,
            "user",
            &options,
            Ok(agents),
            AGENT_APPROVAL_TIMEOUT,
            None,
        )
        .await
        .unwrap();
        assert_eq!(
            result,
            client::AuthResult::Failure {
                remaining_methods: keyboard_interactive_methods(),
                partial_success: true,
            }
        );
    }
    assert_eq!(agent.signatures(), 1);
}

#[tokio::test]
async fn rejected_agent_keys_are_distinct_from_missing_identities() {
    let dir = directory();
    let rejected = key();
    let agent = TestAgent::start(
        &dir.path().join("agent.sock"),
        &[&rejected],
        AgentPolicy::default(),
    )
    .await;
    let public_path = dir.path().join("identity.pub");
    std::fs::write(&public_path, rejected.public_key().to_openssh().unwrap()).unwrap();
    let path = public_path.display().to_string();
    for (files, label) in [(vec![path.clone()], &path), (vec![], &agent.path)] {
        let (mut session, _server) = session(&key()).await;
        let options = AutoKeyOptions {
            identity_files: Some(files),
            identity_agent: Some(agent.path.clone()),
            ..options()
        };
        let error = authenticate(&mut session, "user", &options, AGENT_APPROVAL_TIMEOUT, None)
            .await
            .unwrap_err();
        let text = error.to_string();
        assert!(text.contains(label), "{text}");
        assert_eq!(
            text.matches("not accepted by the server").count(),
            1,
            "{text}"
        );
        assert!(!text.contains("No SSH identities"), "{text}");
    }
}

#[tokio::test]
async fn stalled_identity_lookup_still_authenticates_with_a_local_key() {
    let dir = directory();
    let key = key();
    let key_path = dir.path().join("identity");
    std::fs::write(
        &key_path,
        key.to_openssh(Default::default()).unwrap().as_bytes(),
    )
    .unwrap();
    let agent = TestAgent::start(
        &dir.path().join("stalled.sock"),
        &[],
        AgentPolicy {
            stall_listing: true,
            ..Default::default()
        },
    )
    .await;
    let (mut session, _server) = session(&key).await;
    let method = AuthMethod::AutoKey {
        options: AutoKeyOptions {
            identity_files: Some(vec![key_path.to_string_lossy().into_owned()]),
            identity_agent: Some(agent.path.clone()),
            ..options()
        },
    };
    tokio::time::timeout(
        Duration::from_secs(8),
        authenticate_session(&mut session, "user", &method, auth_timeout_for(3), None),
    )
    .await
    .expect("discovery must leave time for the local-key fallback")
    .expect("the local key is accepted by the server");
    assert_eq!(agent.signatures(), 0);
}

#[tokio::test]
async fn nonempty_system_agent_does_not_hide_the_matching_bitwarden_identity() {
    let dir = directory();
    let accepted = key();
    let unrelated = key();
    let system = TestAgent::start(
        &dir.path().join("system.sock"),
        &[&unrelated],
        AgentPolicy::default(),
    )
    .await;
    let bitwarden = TestAgent::start(
        &dir.path().join(WELL_KNOWN_AGENT_SOCKETS[0]),
        &[&accepted],
        AgentPolicy::default(),
    )
    .await;
    let public_path = dir.path().join("identity.pub");
    std::fs::write(&public_path, accepted.public_key().to_openssh().unwrap()).unwrap();
    for identities_only in [false, true] {
        let candidates = default_agent_candidates(Some(system.path.clone()), Some(dir.path()));
        let (mut session, _server) = session(&accepted).await;
        let options = AutoKeyOptions {
            identities_only,
            identity_files: Some(if identities_only {
                vec![public_path.to_string_lossy().into_owned()]
            } else {
                vec![]
            }),
            ..options()
        };
        authenticate_with_candidates(
            &mut session,
            "user",
            &options,
            candidates,
            AGENT_APPROVAL_TIMEOUT,
            None,
        )
        .await
        .unwrap();
    }
    assert_eq!(
        system.signatures(),
        0,
        "unrelated identities must not prompt for signing"
    );
    assert_eq!(bitwarden.signatures(), 2);
}

#[tokio::test]
async fn stalled_system_agent_does_not_hide_a_later_agent() {
    let dir = directory();
    let accepted = key();
    let system = TestAgent::start(
        &dir.path().join("system.sock"),
        &[],
        AgentPolicy {
            stall_listing: true,
            ..Default::default()
        },
    )
    .await;
    let bitwarden = TestAgent::start(
        &dir.path().join(WELL_KNOWN_AGENT_SOCKETS[0]),
        &[&accepted],
        AgentPolicy::default(),
    )
    .await;
    let (mut session, _server) = session(&accepted).await;
    let candidates = default_agent_candidates(Some(system.path.clone()), Some(dir.path()));
    tokio::time::timeout(
        Duration::from_secs(8),
        authenticate_with_candidates(
            &mut session,
            "user",
            &options(),
            candidates,
            AGENT_APPROVAL_TIMEOUT,
            None,
        ),
    )
    .await
    .expect("a stalled candidate must not consume the whole authentication deadline")
    .unwrap();
    assert_eq!(bitwarden.signatures(), 1);
}

#[tokio::test]
async fn signer_refusal_does_not_suppress_the_same_key_in_another_agent() {
    let dir = directory();
    let accepted = key();
    let first = TestAgent::start(
        &dir.path().join("first.sock"),
        &[&accepted],
        AgentPolicy {
            refuse_signing: true,
            ..Default::default()
        },
    )
    .await;
    let second = TestAgent::start(
        &dir.path().join("second.sock"),
        &[&accepted],
        AgentPolicy::default(),
    )
    .await;
    let (mut session, _server) = session(&accepted).await;
    authenticate_with_candidates(
        &mut session,
        "user",
        &options(),
        Ok(vec![first.path.clone(), second.path.clone()]),
        AGENT_APPROVAL_TIMEOUT,
        None,
    )
    .await
    .unwrap();
    assert_eq!(first.signatures(), 1);
    assert_eq!(second.signatures(), 1);
}

#[tokio::test]
async fn identities_only_does_not_offer_unconfigured_keys_from_any_agent() {
    let dir = directory();
    let accepted = key();
    let first = TestAgent::start(
        &dir.path().join("first.sock"),
        &[&key()],
        AgentPolicy::default(),
    )
    .await;
    let second = TestAgent::start(
        &dir.path().join("second.sock"),
        &[&accepted],
        AgentPolicy::default(),
    )
    .await;
    let (mut session, _server) = session(&accepted).await;
    let options = AutoKeyOptions {
        identities_only: true,
        ..options()
    };
    assert!(authenticate_with_candidates(
        &mut session,
        "user",
        &options,
        Ok(vec![first.path.clone(), second.path.clone()]),
        AGENT_APPROVAL_TIMEOUT,
        None,
    )
    .await
    .is_err());
    assert_eq!(first.signatures() + second.signatures(), 0);
}

#[tokio::test]
async fn signing_approval_can_take_longer_than_agent_discovery() {
    let dir = directory();
    let accepted = key();
    let agent = TestAgent::start(
        &dir.path().join("approval.sock"),
        &[&accepted],
        AgentPolicy {
            signing_delay: Duration::from_secs(3),
            ..Default::default()
        },
    )
    .await;
    let (mut session, _server) = session(&accepted).await;
    let method = AuthMethod::AutoKey {
        options: AutoKeyOptions {
            identity_agent: Some(agent.path.clone()),
            ..options()
        },
    };
    authenticate_session(&mut session, "user", &method, auth_timeout_for(3), None)
        .await
        .unwrap();
    assert_eq!(agent.signatures(), 1);
}
