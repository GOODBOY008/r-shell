//! russh 0.65 waits inside the packet reader for AuthInfoResponse. During
//! that wait even the session handle cannot report a remote disconnect.
//! Read ahead only while the UI owns a challenge, replaying any bytes to
//! russh in order when the user answers. Never interpret encrypted packets.
use std::collections::VecDeque;
use std::io;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{ready, Context, Poll};

use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};

use super::{auth_prompt, client, AuthPromptContext, Client, HostKeyChanged};
use std::time::Duration;
use tokio::sync::oneshot;

pub(super) type Watch = Arc<dyn Fn(&mut Context<'_>) -> Poll<io::Result<()>> + Send + Sync>;

const MAX_PENDING: usize = 256 * 1024;

struct Buffered<S> {
    stream: S,
    pending: VecDeque<u8>,
}

impl<S: AsyncRead + Unpin> Buffered<S> {
    fn poll_closed(&mut self, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        let mut buf = [0; 4096];
        loop {
            let mut read = ReadBuf::new(&mut buf);
            ready!(Pin::new(&mut self.stream).poll_read(cx, &mut read))?;
            if read.filled().is_empty() {
                return Poll::Ready(Ok(()));
            }
            // Bound memory even if a server keeps writing throughout a prompt.
            if self.pending.len() + read.filled().len() > MAX_PENDING {
                return Poll::Ready(Err(io::Error::other(
                    "Too much data during SSH authentication",
                )));
            }
            self.pending.extend(read.filled());
        }
    }
}

// The watcher and russh take turns polling the same stream. No lock is
// held across an await, and the watcher drops at the end of authentication.
struct LoginStream<S>(Arc<Mutex<Buffered<S>>>);

impl<S> LoginStream<S> {
    fn lock(&self) -> std::sync::MutexGuard<'_, Buffered<S>> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }
}

impl<S: AsyncRead + Unpin> AsyncRead for LoginStream<S> {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let mut inner = self.lock();
        if inner.pending.is_empty() {
            return Pin::new(&mut inner.stream).poll_read(cx, buf);
        }
        let (first, _) = inner.pending.as_slices();
        let len = buf.remaining().min(first.len());
        buf.put_slice(&first[..len]);
        inner.pending.drain(..len);
        Poll::Ready(Ok(()))
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for LoginStream<S> {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.lock().stream).poll_write(cx, buf)
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.lock().stream).poll_flush(cx)
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.lock().stream).poll_shutdown(cx)
    }
}

fn watch_stream<S: AsyncRead + Unpin + Send + 'static>(stream: S) -> (LoginStream<S>, Watch) {
    let inner = Arc::new(Mutex::new(Buffered {
        stream,
        pending: VecDeque::new(),
    }));
    let reader = LoginStream(inner.clone());
    (
        LoginStream(inner),
        Arc::new(move |cx| reader.lock().poll_closed(cx)),
    )
}

/// Dropping the pending handshake drops the approval channel too. The
/// detached russh task can never keep a prompt alive after cancellation.
pub(super) type HostKeyCheck = oneshot::Sender<(HostKeyChanged, oneshot::Sender<()>)>;

pub(super) async fn connect<S: AsyncRead + AsyncWrite + Unpin + Send + 'static>(
    config: Arc<client::Config>,
    stream: S,
    mut handler: Client,
    prompt: Option<&mut AuthPromptContext>,
    username: &str,
    timeout: Duration,
) -> anyhow::Result<client::Handle<Client>> {
    let timed_out = || {
        anyhow::anyhow!(
            "SSH handshake timed out after {} seconds",
            timeout.as_secs()
        )
    };
    let Some(prompt) = prompt else {
        return Ok(
            tokio::time::timeout(timeout, client::connect_stream(config, stream, handler))
                .await
                .map_err(|_| timed_out())??,
        );
    };
    let (stream, watch) = watch_stream(stream);
    prompt.watch = Some(watch);
    let (tx, rx) = oneshot::channel();
    handler.host_key_check = Some(tx);
    let handshake = client::connect_stream(config, stream, handler);
    tokio::pin!(handshake);
    let start = tokio::time::Instant::now();
    let check = tokio::select! {
        result = &mut handshake => return Ok(result?),
        check = rx => check,
        _ = tokio::time::sleep(timeout) => return Err(timed_out()),
    };
    let remaining = timeout.saturating_sub(start.elapsed());
    let _round = if let Ok((changed, approve)) = check {
        // Suspend only the network deadline. The one-shot approval goes
        // back to the same callback holding the actual presented key.
        let round = auth_prompt::host_key(prompt, username, changed).await?;
        approve
            .send(())
            .map_err(|_| anyhow::anyhow!("SSH handshake ended before confirmation"))?;
        Some(round)
    } else {
        None
    };
    Ok(tokio::time::timeout(remaining, handshake)
        .await
        .map_err(|_| timed_out())??)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[tokio::test]
    async fn data_during_a_prompt_is_replayed_before_subsequent_reads() {
        let (client, mut peer) = tokio::io::duplex(64);
        let (mut stream, watch) = watch_stream(client);
        peer.write_all(b"before").await.unwrap();
        assert!(watch(&mut Context::from_waker(std::task::Waker::noop())).is_pending());
        peer.write_all(b"after").await.unwrap();
        peer.shutdown().await.unwrap();
        let mut first = [0; 2];
        stream.read_exact(&mut first).await.unwrap();
        assert_eq!(&first, b"be");
        let mut rest = Vec::new();
        stream.read_to_end(&mut rest).await.unwrap();
        assert_eq!(rest, b"foreafter");
    }

    #[tokio::test]
    async fn a_peer_cannot_buffer_unbounded_data_during_a_prompt() {
        let (client, mut peer) = tokio::io::duplex(MAX_PENDING + 1);
        let (_stream, watch) = watch_stream(client);
        peer.write_all(&vec![0; MAX_PENDING + 1]).await.unwrap();
        peer.shutdown().await.unwrap();
        assert!(std::future::poll_fn(|cx| watch(cx)).await.is_err());
    }
    #[tokio::test(start_paused = true)]
    async fn changed_keys_are_bound_to_one_live_handshake_and_respect_strict_checking() {
        use crate::ssh::{fresh_x11_registry, verify_host_key, HostKeyPolicy, HostKeyVerdict};
        use russh::keys::{Algorithm, HashAlg, PrivateKey};
        use russh::server;
        struct Peer;
        impl server::Handler for Peer {
            type Error = russh::Error;
        }

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("known_hosts");
        let key = || PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap();
        let host = "target.test";
        let port = 2202;
        let mut known = key();
        assert_eq!(
            verify_host_key(host, port, known.public_key(), &path, false).unwrap(),
            HostKeyVerdict::Learned
        );
        let mut previous = None;
        for (policy, accept) in [
            (HostKeyPolicy::Strict, true),
            (HostKeyPolicy::Strict, false),
            (HostKeyPolicy::KnownHostsOnly, false),
        ] {
            let presented = key();
            let (client, peer) = tokio::io::duplex(65536);
            let config = server::Config {
                keys: vec![presented.clone()],
                ..Default::default()
            };
            tokio::spawn(async move {
                if let Ok(server) = server::run_stream(Arc::new(config), peer, Peer).await {
                    let _ = server.await;
                }
            });
            let (handler, _) = Client::with_known_hosts(
                host,
                port,
                Some(path.clone()),
                policy.clone(),
                fresh_x11_registry(),
            );
            let (mut context, mut requests) = auth_prompt::test_context(host, port);
            let handshake = connect(
                Arc::new(client::Config::default()),
                client,
                handler,
                Some(&mut context),
                "operator",
                Duration::from_secs(3),
            );
            let decision = async {
                if policy == HostKeyPolicy::KnownHostsOnly {
                    return;
                }
                let request = requests.recv().await.unwrap();
                assert_eq!(request.kind, "host-key");
                assert_eq!(request.username, "operator");
                let changed = request.host_key.unwrap();
                assert_eq!(changed.algorithm, "ssh-ed25519");
                assert_eq!(
                    changed.fingerprint,
                    presented
                        .public_key()
                        .fingerprint(HashAlg::Sha256)
                        .to_string()
                );
                if let Some(id) = previous.as_deref() {
                    assert!(!auth_prompt::respond(id, Some(vec!["yes".into()])));
                }
                tokio::time::advance(Duration::from_secs(5)).await;
                assert!(auth_prompt::respond(
                    &request.id,
                    accept.then(|| vec!["yes".into()])
                ));
                previous = Some(request.id);
            };
            let (result, ()) = tokio::time::timeout(Duration::from_secs(20), async {
                tokio::join!(handshake, decision)
            })
            .await
            .expect("host trust decision timed out");
            assert_eq!(result.is_ok(), accept);
            assert!(requests.try_recv().is_err());
            if accept {
                known = presented;
            }
            assert_eq!(
                verify_host_key(host, port, known.public_key(), &path, false).unwrap(),
                HostKeyVerdict::Known
            );
        }
    }
}
