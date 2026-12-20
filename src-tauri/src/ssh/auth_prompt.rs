//! Bridge a live keyboard-interactive exchange to its initiating UI. Only
//! unanswered rounds are registered. The SSH client never retains a window,
//! prompt text or answers after authentication.

use std::collections::HashMap;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

use anyhow::{anyhow, ensure, Result};
use serde::Serialize;
use tokio::sync::oneshot;

use super::AuthPromptContext;

const PROMPT_WAIT: Duration = Duration::from_secs(180);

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
    pub host: String,
    pub port: u16,
    pub username: String,
    pub name: String,
    pub instructions: String,
    pub prompts: Vec<AuthPromptField>,
}

pub(crate) enum PromptEvent {
    Ask(AuthPromptRequest),
    /// The server rejected the answers sent for `id`. `retryable` is true when
    /// the server still offers the same method, so the next round can reuse
    /// the dialog with an "incorrect code" notice instead of an error page.
    Rejected {
        id: String,
        host: String,
        port: u16,
        retryable: bool,
        attempt: usize,
        max_attempts: usize,
    },
    Closed(String),
}

/// How an answered round ended. Only answers the user actually sent have an
/// outcome; a cancelled or dropped round closes itself.
pub(super) enum RoundOutcome {
    /// Accepted: the dialog has nothing left to show.
    Accepted,
    Rejected {
        retryable: bool,
        attempt: usize,
        max_attempts: usize,
    },
}

/// Answers to one challenge round, tagged with the round they answer.
#[derive(Debug)]
pub(super) struct Answers {
    pub(super) id: String,
    pub(super) values: Vec<String>,
}

pub(crate) type PromptSink = Arc<dyn Fn(PromptEvent) -> Result<()> + Send + Sync>;
type Reply = Option<Vec<String>>;
static PENDING: LazyLock<Mutex<HashMap<String, oneshot::Sender<Reply>>>> =
    LazyLock::new(Default::default);

fn take(id: &str) -> Option<oneshot::Sender<Reply>> {
    PENDING.lock().unwrap_or_else(|e| e.into_inner()).remove(id)
}

/// A stale response must never satisfy a subsequent challenge.
pub(crate) fn respond(id: &str, answers: Reply) -> bool {
    take(id).is_some_and(|tx| tx.send(answers).is_ok())
}

struct PendingGuard<'a> {
    id: String,
    sink: &'a PromptSink,
}

impl Drop for PendingGuard<'_> {
    fn drop(&mut self) {
        // A response already dismisses its own dialog. On disconnect,
        // cancellation or timeout the UI still needs to be told to close it.
        if take(&self.id).is_some() {
            let _ = (self.sink)(PromptEvent::Closed(self.id.clone()));
        }
    }
}

/// Tell the UI how an answered round ended. Best effort: a window that can no
/// longer receive events must not turn a rejected code into a transport error.
pub(super) fn settle(context: &AuthPromptContext, id: &str, outcome: RoundOutcome) {
    let event = match outcome {
        RoundOutcome::Accepted => PromptEvent::Closed(id.to_string()),
        RoundOutcome::Rejected {
            retryable,
            attempt,
            max_attempts,
        } => PromptEvent::Rejected {
            id: id.to_string(),
            host: context.host.clone(),
            port: context.port,
            retryable,
            attempt,
            max_attempts,
        },
    };
    if let Err(error) = (context.sink)(event) {
        tracing::debug!(%error, "authentication prompt outcome could not be delivered");
    }
}

pub(super) async fn request(
    context: &AuthPromptContext,
    username: &str,
    name: String,
    instructions: String,
    prompts: Vec<AuthPromptField>,
) -> Result<Answers> {
    let expected = prompts.len();
    let (sender, receiver) = oneshot::channel();
    let guard = PendingGuard {
        id: format!("{:032x}", rand::random::<u128>()),
        sink: &context.sink,
    };
    PENDING
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(guard.id.clone(), sender);
    (context.sink)(PromptEvent::Ask(AuthPromptRequest {
        id: guard.id.clone(),
        host: context.host.clone(),
        port: context.port,
        username: username.into(),
        name,
        instructions,
        prompts,
    }))?;
    let answers = tokio::time::timeout(PROMPT_WAIT, receiver)
        .await
        .map_err(|_| anyhow!("Timed out waiting for an interactive authentication response"))?
        .map_err(|_| Cancelled)?
        .ok_or(Cancelled)?;
    ensure!(
        answers.len() == expected,
        "Expected {expected} authentication responses, received {}",
        answers.len()
    );
    Ok(Answers {
        id: guard.id.clone(),
        values: answers,
    })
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
            tx.send(request)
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
            tokio::spawn(
                async move { request(&ctx, "user", "MFA".into(), String::new(), vec![]).await },
            )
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
}
