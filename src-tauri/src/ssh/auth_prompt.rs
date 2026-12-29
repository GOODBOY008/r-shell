//! Bridge live login decisions to the initiating UI. Only
//! unanswered rounds are registered. The SSH client never retains a window,
//! prompt text or answers after authentication.

use std::collections::HashMap;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{anyhow, ensure, Result};
use serde::Serialize;
use tokio::sync::oneshot;

use super::auto_auth::{AuthReply, AuthRequired};
use super::{client, AuthPromptContext, Client, HostKeyChanged};
use tokio::time::Instant;

const PROMPT_WAIT: Duration = Duration::from_secs(180);
const MAX_FIELDS: usize = 32;
const MAX_TEXT_BYTES: usize = 64 * 1024;

#[derive(Debug, thiserror::Error)]
#[error("Authentication cancelled")]
pub(crate) struct Cancelled;

#[derive(Debug, thiserror::Error)]
#[error("{0}")]
pub(crate) struct NeedsInput(pub &'static str);

#[derive(Clone, Serialize)]
pub(crate) struct AuthPromptField {
    pub prompt: String,
    pub echo: bool,
}

#[derive(Clone, Serialize)]
pub(crate) struct AuthPromptRequest {
    /// One random ID per round, even across retries on the same tab or hop.
    pub id: String,
    pub kind: &'static str,
    /// Unix milliseconds for display. The actual deadline is monotonic.
    pub expires_at: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unlock: Option<AuthRequired>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host_key: Option<HostKeyChanged>,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub name: String,
    pub instructions: String,
    pub prompts: Vec<AuthPromptField>,
}

pub(crate) enum PromptEvent {
    /// Reserve the account before asking the server to start this method.
    Interactive,
    Ask(Box<AuthPromptRequest>),
    Verifying(String),
    Closed(String),
}

pub(crate) type PromptSink = Arc<dyn Fn(PromptEvent) -> Result<()> + Send + Sync>;
type Reply = Option<Vec<String>>;
static PENDING: LazyLock<Mutex<HashMap<String, Pending>>> = LazyLock::new(Default::default);

struct Pending {
    expected: Expected,
    deadline: Instant,
    sender: oneshot::Sender<Reply>,
}

enum Expected {
    Answers(usize),
    Confirm,
    Unlock { can_skip: bool },
}

impl Expected {
    fn accepts(&self, answers: &[String]) -> bool {
        if answers.len() > MAX_FIELDS
            || answers.iter().map(String::len).sum::<usize>() > MAX_TEXT_BYTES
        {
            return false;
        }
        match self {
            Self::Answers(count) => answers.len() == *count,
            Self::Confirm => matches!(answers, [value] if value == "yes"),
            Self::Unlock { can_skip } => match answers {
                [] => *can_skip,
                [_, mode] => matches!(mode.as_str(), "remember" | "once"),
                _ => false,
            },
        }
    }
}

/// Consume once, after validating the payload. A malformed reply leaves the
/// decision available. A late reply cannot satisfy the next round.
pub(crate) fn respond(id: &str, answers: Reply) -> bool {
    let mut pending = PENDING.lock().unwrap_or_else(|e| e.into_inner());
    let Some(request) = pending.get(id) else {
        return false;
    };
    if Instant::now() >= request.deadline
        || answers
            .as_ref()
            .is_some_and(|values| !request.expected.accepts(values))
    {
        return false;
    }
    let request = pending.remove(id);
    drop(pending);
    request.is_some_and(|request| request.sender.send(answers).is_ok())
}

/// Held until the server or the local key store has processed the decision.
/// Dropping a login at any await point closes both waiting and verifying UI.
pub(super) struct Round<'a> {
    id: String,
    sink: &'a PromptSink,
}

impl Drop for Round<'_> {
    fn drop(&mut self) {
        PENDING
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.id);
        let _ = (self.sink)(PromptEvent::Closed(self.id.clone()));
    }
}

impl AuthPromptRequest {
    fn new(context: &AuthPromptContext, username: &str, kind: &'static str) -> Self {
        Self {
            id: format!("{:032x}", rand::random::<u128>()),
            kind,
            expires_at: (SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                + PROMPT_WAIT)
                .as_millis() as u64,
            host: context.host.clone(),
            port: context.port,
            username: username.into(),
            name: String::new(),
            instructions: String::new(),
            prompts: vec![],
            unlock: None,
            host_key: None,
        }
    }

    async fn ask(self, sink: &PromptSink, expected: Expected) -> Result<(Vec<String>, Round<'_>)> {
        let (sender, receiver) = oneshot::channel();
        let guard = Round {
            id: self.id.clone(),
            sink,
        };
        let deadline = Instant::now() + PROMPT_WAIT;
        PENDING.lock().unwrap_or_else(|e| e.into_inner()).insert(
            self.id.clone(),
            Pending {
                expected,
                deadline,
                sender,
            },
        );
        sink(PromptEvent::Ask(Box::new(self)))?;
        let answers = tokio::time::timeout_at(deadline, receiver)
            .await
            .map_err(|_| anyhow!("Timed out waiting for an SSH login decision"))?
            .map_err(|_| Cancelled)?
            .ok_or(Cancelled)?;
        sink(PromptEvent::Verifying(guard.id.clone()))?;
        Ok((answers, guard))
    }

    // During key exchange and AuthInfoResponse russh waits inside its reader.
    // In this case only the underlying stream can tell us about EOF.
    async fn reader_paused(
        self,
        context: &AuthPromptContext,
        expected: Expected,
    ) -> Result<(Vec<String>, Round<'_>)> {
        let closed = std::future::poll_fn(|cx| match &context.watch {
            Some(watch) => watch(cx),
            None => std::task::Poll::Pending,
        });
        tokio::select! {
            biased;
            result = closed => {
                result?;
                anyhow::bail!("SSH connection closed during authentication");
            }
            answers = self.ask(&context.sink, expected) => answers,
        }
    }

    // Between methods russh is reading normally. Poll its task instead of
    // competing for reads or replacing the transport's registered waker.
    async fn reader_active<'a>(
        self,
        context: &'a AuthPromptContext,
        session: &mut client::Handle<Client>,
        expected: Expected,
    ) -> Result<(Vec<String>, Round<'a>)> {
        tokio::select! {
            biased;
            _ = session => anyhow::bail!("SSH connection closed during authentication"),
            answers = self.ask(&context.sink, expected) => answers,
        }
    }
}

pub(super) async fn challenge<'a>(
    context: &'a AuthPromptContext,
    username: &str,
    name: String,
    instructions: String,
    prompts: Vec<AuthPromptField>,
) -> Result<(Vec<String>, Round<'a>)> {
    let count = prompts.len();
    ensure!(
        count <= MAX_FIELDS
            && name.len()
                + instructions.len()
                + prompts.iter().map(|p| p.prompt.len()).sum::<usize>()
                <= MAX_TEXT_BYTES,
        "SSH authentication challenge exceeds the allowed size"
    );
    let request = AuthPromptRequest {
        name,
        instructions,
        prompts,
        ..AuthPromptRequest::new(context, username, "challenge")
    };
    request
        .reader_paused(context, Expected::Answers(count))
        .await
}

pub(super) async fn retry<'a>(
    context: &'a AuthPromptContext,
    username: &str,
    session: &mut client::Handle<Client>,
) -> Result<Round<'a>> {
    let request = AuthPromptRequest::new(context, username, "retry");
    let (_, round) = request
        .reader_active(context, session, Expected::Confirm)
        .await?;
    Ok(round)
}

pub(super) async fn host_key<'a>(
    context: &'a AuthPromptContext,
    username: &str,
    changed: HostKeyChanged,
) -> Result<Round<'a>> {
    let mut request = AuthPromptRequest::new(context, username, "host-key");
    request.host_key = Some(changed);
    let (_, round) = request.reader_paused(context, Expected::Confirm).await?;
    Ok(round)
}

pub(super) async fn unlock<'a>(
    context: Option<&'a AuthPromptContext>,
    username: &str,
    session: &mut client::Handle<Client>,
    required: AuthRequired,
) -> Result<(AuthReply, Round<'a>)> {
    let Some(context) = context else {
        // Preserve the typed response for standalone SFTP and headless callers.
        return Err(required.into());
    };
    let mut request = AuthPromptRequest::new(context, username, "unlock");
    let expected = Expected::Unlock {
        can_skip: required.managed_key_id.is_none(),
    };
    request.unlock = Some(required.clone());
    let (answers, round) = request.reader_active(context, session, expected).await?;
    let mut answers = answers.into_iter();
    let passphrase = answers.next();
    Ok((
        AuthReply {
            attempt_id: Some(required.attempt_id),
            endpoint: required.endpoint,
            key_path: required.key_path,
            managed_key_id: required.managed_key_id,
            key_digest: Some(required.key_digest),
            skip: passphrase.is_none(),
            passphrase,
            remember: answers.next().as_deref() == Some("remember"),
        },
        round,
    ))
}

#[cfg(test)]
pub(super) fn test_context(
    host: &str,
    port: u16,
) -> (
    AuthPromptContext,
    tokio::sync::mpsc::UnboundedReceiver<AuthPromptRequest>,
) {
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
    let sink: PromptSink = Arc::new(move |event| {
        if let PromptEvent::Ask(request) = event {
            tx.send(*request)
                .map_err(|_| anyhow!("Test UI disconnected"))?;
        }
        Ok(())
    });
    (
        AuthPromptContext {
            watch: None,
            host: host.into(),
            port,
            sink,
        },
        rx,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn dropping_a_round_rejects_late_answers_and_closes_only_its_dialog() {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let ctx = AuthPromptContext {
            watch: None,
            sink: Arc::new(move |event| tx.send(event).map_err(|_| anyhow!("test UI dropped"))),
            host: "target".into(),
            port: 22,
        };
        let start = || {
            let ctx = ctx.clone();
            tokio::spawn(async move {
                challenge(&ctx, "user", "MFA".into(), String::new(), vec![])
                    .await
                    .map(|(answers, _)| answers)
            })
        };
        let old = start();
        let Some(PromptEvent::Ask(first)) = rx.recv().await else {
            panic!("expected prompt")
        };
        old.abort();
        assert!(old.await.unwrap_err().is_cancelled());
        assert!(matches!(rx.recv().await, Some(PromptEvent::Closed(id)) if id == first.id));
        let current = start();
        let Some(PromptEvent::Ask(second)) = rx.recv().await else {
            panic!("expected prompt")
        };
        assert_ne!(second.id, first.id);
        assert!(!respond(&first.id, Some(vec![])));
        assert!(respond(&second.id, None));
        assert!(current.await.unwrap().unwrap_err().is::<Cancelled>());
    }
    #[tokio::test(start_paused = true)]
    async fn malformed_or_expired_answers_do_not_consume_another_round() {
        let (context, mut requests) = test_context("gateway", 22);
        let start = || {
            let context = context.clone();
            tokio::spawn(async move {
                challenge(
                    &context,
                    "operator",
                    String::new(),
                    String::new(),
                    vec![
                        AuthPromptField {
                            prompt: "User".into(),
                            echo: true,
                        },
                        AuthPromptField {
                            prompt: "Code".into(),
                            echo: false,
                        },
                    ],
                )
                .await
                .map(|(answers, _)| answers)
            })
        };
        let first = start();
        let request = requests.recv().await.unwrap();
        assert!(!respond(&request.id, Some(vec!["wrong count".into()])));
        assert!(!respond(
            &request.id,
            Some(vec![String::new(), "x".repeat(MAX_TEXT_BYTES + 1)])
        ));
        let valid = vec!["operator".into(), String::new()];
        assert!(respond(&request.id, Some(valid.clone())));
        assert_eq!(first.await.unwrap().unwrap(), valid);

        let second = start();
        let request = requests.recv().await.unwrap();
        tokio::time::advance(PROMPT_WAIT).await;
        assert!(!respond(&request.id, Some(valid)));
        assert!(second
            .await
            .unwrap()
            .unwrap_err()
            .to_string()
            .contains("Timed out"));
    }

    #[tokio::test]
    async fn oversized_server_prompts_are_rejected_before_publication() {
        let (context, mut requests) = test_context("gateway", 22);
        let oversized = vec![
            AuthPromptField {
                prompt: String::new(),
                echo: false
            };
            MAX_FIELDS + 1
        ];
        assert!(
            challenge(&context, "user", String::new(), String::new(), oversized)
                .await
                .is_err()
        );
        assert!(challenge(
            &context,
            "user",
            String::new(),
            "x".repeat(MAX_TEXT_BYTES + 1),
            vec![]
        )
        .await
        .is_err());
        assert!(requests.try_recv().is_err());
    }
}
