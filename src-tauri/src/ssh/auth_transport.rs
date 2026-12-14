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

use super::{client, AuthPromptContext, Client};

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

pub(super) async fn connect<S: AsyncRead + AsyncWrite + Unpin + Send + 'static>(
    config: Arc<client::Config>,
    stream: S,
    handler: Client,
    prompt: Option<&mut AuthPromptContext>,
) -> Result<client::Handle<Client>, russh::Error> {
    let Some(prompt) = prompt else {
        return client::connect_stream(config, stream, handler).await;
    };
    let (stream, watch) = watch_stream(stream);
    prompt.watch = Some(watch);
    client::connect_stream(config, stream, handler).await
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
}
