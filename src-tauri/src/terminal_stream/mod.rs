//! Byte-oriented terminals. The authenticated terminal bridge attaches to these
//! runs just like a native PTY, without spawning a process or using SSH.
mod serial;
mod telnet;
#[cfg(test)]
mod tests;

use crate::local_pty::LocalPtyEvent;
use anyhow::{anyhow, ensure, Context, Result};
use serde::Deserialize;
use std::{sync::Mutex, time::Duration};
use telnet::Telnet;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    sync::{mpsc, oneshot, watch},
};
use tokio_util::sync::CancellationToken;

#[derive(Deserialize)]
#[serde(tag = "protocol", rename_all_fields = "camelCase", deny_unknown_fields)]
pub(crate) enum StreamRequest {
    Raw(Endpoint),
    Telnet(Endpoint),
    Serial {
        serial_device: String,
        baud_rate: u32,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Endpoint {
    host: String,
    port: u16,
    timeout_seconds: Option<u64>,
}

impl Endpoint {
    async fn connect(self) -> Result<TcpStream> {
        let host = self.host.trim();
        ensure!(!host.is_empty() && self.port != 0, "Invalid TCP endpoint");
        let timeout = Duration::from_secs(self.timeout_seconds.unwrap_or(10).clamp(1, 120));
        let socket = tokio::time::timeout(timeout, TcpStream::connect((host, self.port)))
            .await
            .context("TCP connection timed out")??;
        socket.set_nodelay(true)?;
        Ok(socket)
    }
}

type Input = (Vec<u8>, oneshot::Sender<Result<()>>);

pub(crate) struct TerminalStream {
    input: mpsc::Sender<Input>,
    size: watch::Sender<(u16, u16)>,
    cancel: CancellationToken,
    finished: CancellationToken,
}

impl TerminalStream {
    pub(crate) async fn open(
        request: StreamRequest,
    ) -> Result<(Self, mpsc::Receiver<LocalPtyEvent>)> {
        let (output, events) = mpsc::channel(16);
        let (input, inputs) = mpsc::channel(1);
        let (size, sizes) = watch::channel((80, 24));
        let cancel = CancellationToken::new();
        let finished = CancellationToken::new();
        let stream = Self {
            input,
            size,
            cancel: cancel.clone(),
            finished: finished.clone(),
        };

        // Establish the endpoint before publishing the run. Dropping this
        // future while dialing closes the socket and releases the device.
        let is_telnet = matches!(request, StreamRequest::Telnet(_));
        let worker: futures::future::BoxFuture<'static, Result<()>> = match request {
            StreamRequest::Serial {
                serial_device,
                baud_rate,
            } => {
                let port = tokio::time::timeout(
                    Duration::from_secs(10),
                    serial::open(serial_device, baud_rate),
                )
                .await
                .context("Opening serial device timed out")??;
                Box::pin(serial::run(port, inputs, output.clone(), cancel.clone()))
            }
            StreamRequest::Raw(endpoint) | StreamRequest::Telnet(endpoint) => {
                let socket = endpoint.connect().await?;
                let output = output.clone();
                let closing = cancel.clone();
                Box::pin(async move {
                    tokio::select! {
                        _ = closing.cancelled() => Ok(()),
                        result = run_tcp(socket, is_telnet, inputs, sizes, output) => result,
                    }
                })
            }
        };
        tokio::spawn(async move {
            let _finished = finished.drop_guard();
            let result = worker.await;
            // Preserve the ordering of terminal output, errors and EOF, but
            // never hold up close if a detached reader has used all its credit.
            tokio::select! {
                _ = cancel.cancelled() => {},
                _ = async {
                    if let Err(error) = result {
                        let _ = output.send(LocalPtyEvent::Error(error.to_string())).await;
                    }
                    let _ = output.send(LocalPtyEvent::Exited(None)).await;
                } => {},
            }
        });
        Ok((stream, events))
    }

    pub(crate) fn is_running(&self) -> bool {
        !self.cancel.is_cancelled() && !self.input.is_closed()
    }

    pub(crate) async fn write(&self, data: Vec<u8>) -> Result<()> {
        let (ack, written) = oneshot::channel();
        self.input
            .send((data, ack))
            .await
            .map_err(|_| anyhow!("Connection closed"))?;
        written.await.context("Connection closed")?
    }

    pub(crate) async fn resize(&self, cols: u16, rows: u16) -> Result<()> {
        // Coalesce resizes. Only Telnet consumes them, after negotiating NAWS.
        self.size.send_replace((cols, rows));
        Ok(())
    }

    pub(crate) async fn close(&self) {
        self.cancel.cancel();
        self.finished.cancelled().await;
    }
}

impl Drop for TerminalStream {
    fn drop(&mut self) {
        self.cancel.cancel();
    }
}

// Keep reads and writes independent: slow output must not prevent a terminal
// interrupt, nor should a large paste block reception of the server's output.
async fn run_tcp(
    mut socket: TcpStream,
    is_telnet: bool,
    mut inputs: mpsc::Receiver<Input>,
    mut size: watch::Receiver<(u16, u16)>,
    output: mpsc::Sender<LocalPtyEvent>,
) -> Result<()> {
    let (mut reader, mut writer) = socket.split();
    let codec = is_telnet.then(|| Mutex::new(Telnet::default()));
    let (replies, mut reply_rx) = mpsc::channel(8);
    let read = async {
        let mut buffer = vec![0; 16 * 1024];
        loop {
            let n = reader.read(&mut buffer).await?;
            if n == 0 {
                return Ok(());
            }
            let data = if let Some(codec) = &codec {
                let (data, reply) = codec.lock().unwrap().receive(&buffer[..n]);
                if !reply.is_empty() && replies.send(reply).await.is_err() {
                    return Ok(());
                }
                data
            } else {
                buffer[..n].to_vec()
            };
            if !data.is_empty() && output.send(LocalPtyEvent::Output(data)).await.is_err() {
                return Ok(());
            }
        }
    };
    let write = async {
        loop {
            tokio::select! {
                biased;
                Some(reply) = reply_rx.recv() => writer.write_all(&reply).await?,
                Ok(()) = size.changed(), if is_telnet => {
                    let (cols, rows) = *size.borrow_and_update();
                    let reply = codec.as_ref().unwrap().lock().unwrap().resize(cols, rows);
                    if !reply.is_empty() { writer.write_all(&reply).await?; }
                }
                input = inputs.recv() => {
                    let Some((data, ack)) = input else { return Ok(()); };
                    let bytes = match &codec {
                        Some(codec) => codec.lock().unwrap().encode(&data),
                        None => data,
                    };
                    writer.write_all(&bytes).await?;
                    let _ = ack.send(Ok(()));
                }
            }
        }
    };
    tokio::select! {
        result = read => result,
        result = write => result,
    }
}
