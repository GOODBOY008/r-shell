use crate::connection_manager::{ConnectionManager, DesktopClient, StartedPty};
use crate::local_shell::{LocalAttachment, LocalShells};
use crate::ssh::{PtyEnd, PtyRead};
use crate::{WEBSOCKET_PORT, WEBSOCKET_TOKEN};
use anyhow::Result;
use futures::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Weak};
use std::time::Duration;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, watch, Mutex, Semaphore};
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tokio_tungstenite::tungstenite::http::StatusCode;
use tokio_tungstenite::{accept_hdr_async, tungstenite::Message};
use tokio_util::sync::CancellationToken;

mod local;

#[cfg(test)]
mod desktop_reconnect_tests;

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum WsMessage {
    /// Start a new PTY connection
    StartPty {
        connection_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tmux_session: Option<String>,
        cols: u32,
        rows: u32,
    },
    /// Attach only to a run already created by the main-window command.
    AttachLocalPty {
        connection_id: String,
        cols: u16,
        rows: u16,
    },
    /// The local shell exited after all of its output was delivered.
    LocalPtyExited {
        connection_id: String,
        exit_code: Option<u32>,
    },
    /// The remote shell ended after its final output. Scoped to one attachment.
    PtyExited {
        connection_id: String,
        generation: u64,
        #[serde(flatten)]
        exit: PtyEnd,
    },
    /// The previous binary input frame has been written to the native PTY.
    LocalPtyInputAck {
        connection_id: String,
        generation: u64,
    },
    /// Terminal input (user typing)
    Input {
        connection_id: String,
        data: Vec<u8>,
    },
    /// Terminal output (from PTY)
    Output {
        connection_id: String,
        data: Vec<u8>,
    },
    /// Resize terminal
    Resize {
        connection_id: String,
        cols: u32,
        rows: u32,
    },
    /// Pause output (flow control - like ttyd)
    Pause { connection_id: String },
    /// Resume output (flow control - like ttyd)
    Resume { connection_id: String },
    /// Detach the session into the background (Xshell-style Ctrl+A+D).
    /// The SSH connection and PTY channel stay alive; only streaming stops.
    /// A later StartPty re-attaches to the same session.
    Detach {
        connection_id: String,
        /// If provided, the detach is only applied when the generation matches
        /// the current session (mirrors Close semantics).
        #[serde(default)]
        generation: Option<u64>,
    },
    /// Close PTY connection
    Close {
        connection_id: String,
        /// If provided, the close is only applied when the generation matches
        /// the current session. This prevents a stale close (from a remounting
        /// component) from killing a newly created PTY session.
        #[serde(default)]
        generation: Option<u64>,
    },
    /// Error message
    Error {
        message: String,
        /// Machine-readable classification (see [`error_code`]) so the
        /// frontend can react without string-matching human messages.
        /// Absent for legacy/unclassified errors.
        #[serde(default)]
        code: Option<String>,
    },
    /// Success confirmation
    Success { message: String },
    /// PTY session started — includes the generation counter so the frontend
    /// can send it back in Close to avoid stale-close races.
    PtyStarted {
        connection_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tmux_session: Option<String>,
        generation: u64,
        /// True when an existing parked/detached session was re-attached
        /// (same remote shell continues) rather than a fresh shell started.
        #[serde(default)]
        reattached: bool,
    },

    // ===== Desktop (RDP/VNC) messages =====
    /// Start a desktop streaming session
    StartDesktop {
        connection_id: String,
        #[serde(default)]
        width: u16,
        #[serde(default)]
        height: u16,
    },
    /// Desktop session started confirmation
    DesktopStarted {
        connection_id: String,
        width: u16,
        height: u16,
        stream_id: u32,
        /// Restore session mute on reattach. Absent for VNC and audio-off profiles.
        #[serde(skip_serializing_if = "Option::is_none")]
        audio_muted: Option<bool>,
    },
    /// Sent only after the canvas has painted this frame. At most one frame
    /// per stream is in flight; stale acknowledgements cannot unlock a new stream.
    DesktopFrameAck {
        connection_id: String,
        stream_id: u32,
        frame_id: u32,
    },
    /// Remote desktop size changed (reactivation or resize took effect)
    DesktopResized {
        connection_id: String,
        width: u16,
        height: u16,
    },
    DesktopSessionInfo {
        connection_id: String,
        info: crate::rdp::diagnostics::SessionInfo,
    },
    /// Desktop keyboard event from frontend
    DesktopKeyEvent {
        connection_id: String,
        key_code: u32,
        down: bool,
    },
    /// Desktop pointer (mouse) event from frontend
    DesktopPointerEvent {
        connection_id: String,
        x: u16,
        y: u16,
        button_mask: u8,
    },
    /// Explicit button transition from the frontend. `button` is the DOM
    /// button index (0 left / 1 middle / 2 right); the handler maps it to
    /// the RDP mask bit. Stateless on the wire — immune to dropped events
    /// during a reconnect.
    DesktopPointerButton {
        connection_id: String,
        x: u16,
        y: u16,
        button: u8,
        pressed: bool,
    },
    /// Clipboard update (bidirectional)
    ClipboardUpdate { connection_id: String, text: String },
    /// Request full framebuffer refresh
    RequestFullFrame { connection_id: String },
    /// Close desktop session
    CloseDesktop { connection_id: String },
}

/// WebSocket server for terminal I/O
/// Handles bidirectional communication between frontend and PTY connections
pub struct WebSocketServer {
    connection_manager: Arc<ConnectionManager>,
    local_shells: Arc<LocalShells>,
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/// Back-pressure bound: maximum binary output frames queued between the PTY
/// reader task and the WebSocket sender task.  When this fills up the PTY
/// reader *blocks*, propagating pressure back through output_tx → SSH channel
/// → TCP window → the remote process (e.g. `yes`).
const WS_OUTPUT_QUEUE_CAPACITY: usize = 256;

/// Batch PTY output into frames of at most this size before sending.
const OUTPUT_FLUSH_BYTES: usize = 16 * 1024;

/// Maximum time (ms) between flushes — keeps latency low for slow output.
const OUTPUT_FLUSH_INTERVAL_MS: u128 = 10;

/// Timeout (ms) for sending JSON *control* messages.  Control messages are
/// best-effort: if the channel is saturated we drop the ACK rather than block
/// the message-dispatch loop.  Output frames use blocking sends instead.
const CONTROL_SEND_TIMEOUT_MS: u64 = 100;

/// Command byte that identifies a binary PTY output frame sent to the frontend.
const BINARY_OUTPUT_CMD: u8 = 0x01;

/// How long a PTY stays parked after its WebSocket drops, waiting for the
/// frontend to reconnect and re-attach (issue #95 asked for 1–5 minutes).
/// Within this window a StartPty resumes the same remote shell; after it,
/// the session is expired (the SSH connection itself is left for SFTP).
const PTY_WS_DROP_GRACE: Duration = Duration::from_secs(5 * 60);

/// Command byte that identifies a binary terminal-input frame from the frontend.
const BINARY_INPUT_CMD: u8 = 0x00;
/// Command byte that identifies a binary desktop frame sent to the frontend.
const BINARY_DESKTOP_CMD: u8 = 0x02;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type WsTx = mpsc::Sender<Message>;
/// Per-connection credit semaphore.  The PTY reader acquires 1 permit before
/// each flush; the frontend grants 1 permit per processed frame via Resume.
/// Starting with 0 permits guarantees the reader blocks until the frontend is
/// ready, bounding the WKWebView message queue to INITIAL_WINDOW frames.
type OutputCredits = Arc<Semaphore>;
type OutputControls = Arc<Mutex<HashMap<String, OutputCredits>>>;
/// Per-connection reader-cancellation tokens. Cancelling a token stops the
/// PTY reader task without killing the underlying SSH/PTY session — this is
/// what makes Xshell-style Detach possible.
type ReaderTokens = Arc<Mutex<HashMap<String, (u64, CancellationToken)>>>;

/// Desktop (RDP/VNC) frame streams this WebSocket connection started:
/// connection id → the token that cancels the session-side frame loop.
/// Cancelled when the transport dies, so a dropped socket cannot leave an
/// unwatched session running forever (native pop-out sessions are spared).
struct DesktopStream {
    // Tab IDs survive reconnects. Do not keep a replaced client alive.
    client: Weak<DesktopClient>,
    session_cancel: CancellationToken,
    forward_cancel: CancellationToken,
    stream_id: u32,
    acknowledged: watch::Sender<u32>,
}
type DesktopStreams = Arc<Mutex<HashMap<String, DesktopStream>>>;
static NEXT_DESKTOP_STREAM: AtomicU32 = AtomicU32::new(1);

// The old viewer also releases held keys before CloseDesktop. Deliver these
// events only to the session that received the original presses.
async fn attached_desktop(streams: &DesktopStreams, id: &str) -> Option<Arc<DesktopClient>> {
    streams.lock().await.get(id)?.client.upgrade()
}

#[derive(Debug, PartialEq, Eq)]
enum SendOutcome {
    Sent,
    /// WS sender task exited — treat as a fatal error in the reader loop.
    Closed,
    /// Only returned for control messages that timed out.
    Dropped,
}

#[derive(Debug, PartialEq, Eq)]
enum PtyLifecycleEvent {
    None,
    Started {
        connection_id: String,
        generation: u64,
    },
    Closed {
        connection_id: String,
        generation: Option<u64>,
    },
}

/// Machine-readable error codes carried on `WsMessage::Error` so the frontend
/// can classify failures deterministically instead of matching message text.
pub mod error_code {
    /// The SSH session itself is dead (transport dropped / stale client
    /// evicted). A WebSocket-only retry cannot recover; the frontend should
    /// escalate to a full reconnect (re-authentication).
    pub const SSH_SESSION_DEAD: &str = "ssh_session_dead";
}

/// Error returned to the frontend over the WebSocket, optionally carrying a
/// machine-readable [`error_code`].
#[derive(Debug)]
struct WsError {
    code: Option<&'static str>,
    message: String,
}

impl WsError {
    fn new(message: impl Into<String>) -> Self {
        Self {
            code: None,
            message: message.into(),
        }
    }

    fn coded(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code: Some(code),
            message: message.into(),
        }
    }
}

impl std::fmt::Display for WsError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self.code {
            Some(code) => write!(f, "[{}] {}", code, self.message),
            None => write!(f, "{}", self.message),
        }
    }
}

impl From<anyhow::Error> for WsError {
    fn from(e: anyhow::Error) -> Self {
        WsError::new(e.to_string())
    }
}

impl From<crate::connection_manager::PtyStartError> for WsError {
    fn from(e: crate::connection_manager::PtyStartError) -> Self {
        match e {
            crate::connection_manager::PtyStartError::SshSessionDead(msg) => {
                WsError::coded(error_code::SSH_SESSION_DEAD, msg)
            }
            crate::connection_manager::PtyStartError::Other(e) => WsError::new(e.to_string()),
        }
    }
}

// ---------------------------------------------------------------------------
// Helper functions
// ---------------------------------------------------------------------------

/// Encode a binary PTY output frame:
///   [0x01][id_len: u16 BE][connection_id bytes][payload bytes]
fn encode_output_frame(connection_id: &str, data: &[u8]) -> Vec<u8> {
    let id_bytes = connection_id.as_bytes();
    let id_len = id_bytes.len().min(u16::MAX as usize);
    let mut frame = Vec::with_capacity(3 + id_len + data.len());
    frame.push(BINARY_OUTPUT_CMD);
    frame.extend_from_slice(&(id_len as u16).to_be_bytes());
    frame.extend_from_slice(&id_bytes[..id_len]);
    frame.extend_from_slice(data);
    frame
}

/// Decode a binary terminal-input frame from the frontend:
///   [0x00][id_len: u16 BE][connection_id bytes][payload bytes]
/// The id is length-prefixed (unlike the old fixed 36-byte layout) so any
/// connection id works, including duplicate-session ids with timestamp
/// suffixes. Returns `None` when the frame is malformed.
fn decode_input_frame(data: &[u8]) -> Option<(String, &[u8])> {
    if data.len() < 3 || data[0] != BINARY_INPUT_CMD {
        return None;
    }
    let id_len = ((data[1] as usize) << 8) | data[2] as usize;
    let payload_offset = 3 + id_len;
    if data.len() < payload_offset {
        return None;
    }
    let connection_id = String::from_utf8_lossy(&data[3..payload_offset]).to_string();
    Some((connection_id, &data[payload_offset..]))
}

/// Encode a binary desktop frame:
///   [0x02][id_len: u16 BE][connection_id bytes]
///   [stream_id: u32 BE][frame_id: u32 BE]
///   [x: u16 BE][y: u16 BE][w: u16 BE][h: u16 BE][rgba bytes]
#[allow(clippy::too_many_arguments)]
fn encode_desktop_frame(
    connection_id: &str,
    stream_id: u32,
    frame_id: u32,
    x: u16,
    y: u16,
    w: u16,
    h: u16,
    rgba: &[u8],
) -> Vec<u8> {
    let id_bytes = connection_id.as_bytes();
    let id_len = id_bytes.len().min(u16::MAX as usize);
    let header_size = 1 + 2 + id_len + 16; // command, id, stream/frame ids, rectangle
    let mut frame = Vec::with_capacity(header_size + rgba.len());
    frame.push(BINARY_DESKTOP_CMD);
    frame.extend_from_slice(&(id_len as u16).to_be_bytes());
    frame.extend_from_slice(&id_bytes[..id_len]);
    frame.extend_from_slice(&stream_id.to_be_bytes());
    frame.extend_from_slice(&frame_id.to_be_bytes());
    frame.extend_from_slice(&x.to_be_bytes());
    frame.extend_from_slice(&y.to_be_bytes());
    frame.extend_from_slice(&w.to_be_bytes());
    frame.extend_from_slice(&h.to_be_bytes());
    frame.extend_from_slice(rgba);
    frame
}

/// A single acknowledged frame bounds both the shared outgoing queue and the
/// browser event queue. Pixel coalescing continues while the consumer is busy.
async fn forward_desktop_frames(
    cid: String,
    stream_id: u32,
    mut event_rx: crate::desktop_frames::DesktopEventReceiver,
    mut ack_rx: watch::Receiver<u32>,
    tx_clone: WsTx,
    forward_cancel: CancellationToken,
) {
    use crate::desktop_protocol::DesktopEvent;
    let mut frame_id = 0u32;
    'stream: loop {
        let ev = tokio::select! {
            biased;
            _ = forward_cancel.cancelled() => return,
            event = event_rx.recv() => event,
        };
        let Some(ev) = ev else {
            break;
        };
        match ev {
            DesktopEvent::Clipboard(text) => {
                let msg = WsMessage::ClipboardUpdate {
                    connection_id: cid.clone(),
                    text,
                };
                let message = Message::Text(serde_json::to_string(&msg).unwrap().into());
                tokio::select! {
                    biased;
                    _ = forward_cancel.cancelled() => return,
                    result = tx_clone.send(message) => { if result.is_err() { return; } }
                }
            }
            DesktopEvent::SessionInfo(info) => {
                let msg = WsMessage::DesktopSessionInfo {
                    connection_id: cid.clone(),
                    info,
                };
                let message = Message::Text(serde_json::to_string(&msg).unwrap().into());
                tokio::select! {
                    biased;
                    _ = forward_cancel.cancelled() => return,
                    result = tx_clone.send(message) => { if result.is_err() { return; } }
                }
            }
            DesktopEvent::Frame(frame) => {
                frame_id = frame_id.wrapping_add(1);
                let binary = encode_desktop_frame(
                    &cid,
                    stream_id,
                    frame_id,
                    frame.x,
                    frame.y,
                    frame.width,
                    frame.height,
                    &frame.rgba_data,
                );
                let delivered = tokio::select! {
                    biased;
                    _ = forward_cancel.cancelled() => return,
                    result = tx_clone.send(Message::Binary(binary.into())) => result.is_ok(),
                };
                if !delivered {
                    return;
                }
                drop(frame);
                // Never queue another image until the browser has painted.
                // Meanwhile the producer composites into its bounded mailbox.
                loop {
                    tokio::select! {
                        biased;
                        _ = forward_cancel.cancelled() => return,
                        acknowledged = async { ack_rx.wait_for(|ack| *ack == frame_id).await.is_ok() } => {
                            if !acknowledged { return; }
                            break;
                        }
                        info = event_rx.recv_session_info() => {
                            // Session death must be visible even if the canvas
                            // is suspended and will never acknowledge this frame.
                            let Some(info) = info else { break 'stream; };
                            let msg = WsMessage::DesktopSessionInfo { connection_id: cid.clone(), info };
                            let message = Message::Text(serde_json::to_string(&msg).unwrap().into());
                            tokio::select! {
                                biased;
                                _ = forward_cancel.cancelled() => return,
                                result = tx_clone.send(message) => { if result.is_err() { return; } }
                            }
                        }
                    }
                }
            }
            DesktopEvent::Resized { width, height } => {
                let msg = WsMessage::DesktopResized {
                    connection_id: cid.clone(),
                    width,
                    height,
                };
                // Resize ordering is essential: never drop this control message.
                let message = Message::Text(serde_json::to_string(&msg).unwrap().into());
                tokio::select! {
                    biased;
                    _ = forward_cancel.cancelled() => return,
                    result = tx_clone.send(message) => { if result.is_err() { return; } }
                }
            }
        }
    }
    let ended = WsMessage::Error {
        message: format!("desktop_session_ended: {cid}"),
        code: None,
    };
    let _ = send_control(&tx_clone, &ended).await;
}

/// Send a JSON control message with a timeout.
/// Control messages are best-effort — a saturated channel returns `Dropped`.
async fn send_control(tx: &WsTx, msg: &WsMessage) -> Result<SendOutcome> {
    let frame = Message::Text(serde_json::to_string(msg)?.into());
    match tokio::time::timeout(
        Duration::from_millis(CONTROL_SEND_TIMEOUT_MS),
        tx.send(frame),
    )
    .await
    {
        Ok(Ok(())) => Ok(SendOutcome::Sent),
        Ok(Err(_)) => Ok(SendOutcome::Closed),
        Err(_) => Ok(SendOutcome::Dropped),
    }
}

/// Flush accumulated PTY bytes as a binary output frame.
///
/// **Blocks** until the WS channel has room or the session is cancelled.
/// This is the end-to-end backpressure mechanism: a full WS channel stalls
/// the PTY reader, which stalls `output_tx`, which stalls `channel.wait()`,
/// which exhausts the SSH window and stops the remote process from sending.
async fn flush_output(
    tx: &WsTx,
    connection_id: &str,
    accumulated: &mut Vec<u8>,
    cancel: &CancellationToken,
) -> SendOutcome {
    if accumulated.is_empty() {
        return SendOutcome::Sent;
    }
    let frame = encode_output_frame(connection_id, accumulated);
    accumulated.clear();
    tokio::select! {
        biased;
        _ = cancel.cancelled() => SendOutcome::Closed,
        result = tx.send(Message::Binary(frame.into())) => match result {
            Ok(()) => SendOutcome::Sent,
            Err(_) => SendOutcome::Closed,
        }
    }
}

/// Drain one specific PTY generation. A queued exit follows its last binary
/// frame even under backpressure; only losing the transport triggers recovery.
async fn forward_ssh_output(
    connection_id: String,
    started: StartedPty,
    cancel: CancellationToken,
    credits: OutputCredits,
    tx: WsTx,
) {
    let mut accumulated = Vec::with_capacity(OUTPUT_FLUSH_BYTES);
    loop {
        let deadline = (!accumulated.is_empty())
            .then(|| Duration::from_millis(OUTPUT_FLUSH_INTERVAL_MS as u64));
        let end = tokio::select! {
            biased;
            _ = cancel.cancelled() => return,
            read = started.session.read_output(deadline) => match read {
                PtyRead::Data(bytes) => {
                    accumulated.extend_from_slice(&bytes);
                    if accumulated.len() < OUTPUT_FLUSH_BYTES { continue; }
                    None
                }
                PtyRead::Flush => None,
                PtyRead::Ended(end) => Some(end),
            },
        };
        if !accumulated.is_empty() {
            tokio::select! {
                biased;
                _ = cancel.cancelled() => return,
                permit = credits.acquire() => match permit {
                    Ok(permit) => permit.forget(),
                    Err(_) => return,
                },
            }
            if flush_output(&tx, &connection_id, &mut accumulated, &cancel).await
                == SendOutcome::Closed
            {
                return;
            }
        }
        if let Some(end) = end {
            let message = match end {
                PtyEnd::TransportLost => WsMessage::Error {
                    message: "Connection lost: PTY connection closed".into(),
                    code: None,
                },
                exit => WsMessage::PtyExited {
                    connection_id,
                    generation: started.generation,
                    exit,
                },
            };
            let frame = Message::Text(
                serde_json::to_string(&message)
                    .expect("serialize PTY end")
                    .into(),
            );
            tokio::select! {
                biased;
                _ = cancel.cancelled() => {},
                _ = tx.send(frame) => {},
            }
            return;
        }
    }
}

fn should_remove_pty_state(active_gen: Option<u64>, closed_gen: Option<u64>) -> bool {
    match (active_gen, closed_gen) {
        (Some(a), Some(c)) => a == c,
        (Some(_), None) => true,
        _ => false,
    }
}

impl WebSocketServer {
    pub(crate) fn new(
        connection_manager: Arc<ConnectionManager>,
        local_shells: Arc<LocalShells>,
    ) -> Self {
        Self {
            connection_manager,
            local_shells,
        }
    }

    /// Start the WebSocket server, trying ports 9001-9010 to find an available one
    pub async fn start(self: Arc<Self>) -> Result<()> {
        // Try ports 9001-9010 to find an available one
        let mut listener = None;
        let mut bound_port = 0u16;

        for port in 9001..=9010 {
            let addr: SocketAddr = format!("127.0.0.1:{}", port).parse()?;
            match TcpListener::bind(&addr).await {
                Ok(l) => {
                    tracing::info!("WebSocket server listening on {}", addr);
                    listener = Some(l);
                    bound_port = port;
                    break;
                }
                Err(e) => {
                    tracing::warn!("Port {} unavailable: {}, trying next...", port, e);
                }
            }
        }

        let listener = listener
            .ok_or_else(|| anyhow::anyhow!("Failed to bind to any port in range 9001-9010"))?;

        // The bridge token must exist before the first client can connect.
        WEBSOCKET_TOKEN.get_or_init(generate_bridge_token);
        // Store the bound port in the global atomic for frontend to query
        WEBSOCKET_PORT.store(bound_port, Ordering::SeqCst);
        tracing::info!("WebSocket port stored: {}", bound_port);

        loop {
            match listener.accept().await {
                Ok((stream, addr)) => {
                    tracing::info!("New WebSocket connection from: {}", addr);
                    let server = self.clone();
                    tokio::spawn(async move {
                        if let Err(e) = server.handle_connection(stream).await {
                            tracing::error!("WebSocket connection error: {}", e);
                        }
                    });
                }
                Err(e) => {
                    tracing::error!("Failed to accept connection: {}", e);
                }
            }
        }
    }

    /// Handle a single WebSocket connection
    // tungstenite's `accept_hdr_async` callback must return its own large
    // `ErrorResponse` type, so the Err variant cannot be boxed here.
    #[allow(clippy::result_large_err)]
    async fn handle_connection(&self, stream: TcpStream) -> Result<()> {
        // Authenticate the handshake before any protocol message is read: the
        // listener is on loopback, but loopback is reachable by every local
        // process and, through the browser, by every web page the user has
        // open. Without this, `StartPty`/`Input` with a known connection id
        // would hand a foreign client a shell on the user's SSH session.
        let expected = WEBSOCKET_TOKEN.get().cloned().unwrap_or_default();
        let ws_stream = accept_hdr_async(stream, |req: &Request, res: Response| {
            let origin = req.headers().get("origin").and_then(|v| v.to_str().ok());
            match validate_handshake(origin, req.uri().query(), &expected) {
                Ok(()) => Ok(res),
                Err(reason) => {
                    tracing::warn!(
                        "Rejected WebSocket handshake: {} (origin={:?})",
                        reason,
                        origin
                    );
                    let mut response = ErrorResponse::new(Some(reason.to_string()));
                    *response.status_mut() = StatusCode::FORBIDDEN;
                    Err(response)
                }
            }
        })
        .await?;
        let (mut ws_sender, mut ws_receiver) = ws_stream.split();

        // Bounded channel: when full the PTY reader blocks, providing backpressure
        // all the way back to the SSH channel and the remote process.
        let (tx, mut rx) = mpsc::channel::<Message>(WS_OUTPUT_QUEUE_CAPACITY);
        let output_controls: OutputControls = Arc::new(Mutex::new(HashMap::new()));
        let reader_tokens: ReaderTokens = Arc::new(Mutex::new(HashMap::new()));
        let desktop_streams: DesktopStreams = Arc::new(Mutex::new(HashMap::new()));
        let mut local_attachments = HashMap::new();
        let mut active_pty_generations: HashMap<String, u64> = HashMap::new();

        // Forward messages from the bounded channel to the WebSocket.
        let ws_sender_task = tokio::spawn(async move {
            while let Some(msg) = rx.recv().await {
                if ws_sender.send(msg).await.is_err() {
                    break;
                }
            }
        });

        // Handle incoming WebSocket messages
        while let Some(msg) = ws_receiver.next().await {
            match msg {
                Ok(Message::Binary(data)) => {
                    // Binary INPUT command from frontend (fast path, no JSON).
                    // Format: [0x00][id length: u16 BE][connection_id][data bytes]
                    if data.is_empty() {
                        continue;
                    }
                    match data[0] {
                        0x00 => match decode_input_frame(&data) {
                            Some((connection_id, payload)) => {
                                if let Err(e) = self
                                    .write_terminal_input(
                                        &local_attachments,
                                        &tx,
                                        &connection_id,
                                        active_pty_generations.get(&connection_id).copied(),
                                        payload.to_vec(),
                                    )
                                    .await
                                {
                                    if local_attachments.contains_key(&connection_id) {
                                        let error = WsMessage::Error {
                                            code: Some("local_pty_input_failed".into()),
                                            message: e.to_string(),
                                        };
                                        let _ = send_control(&tx, &error).await;
                                    } else {
                                        tracing::error!("Failed to write to PTY: {}", e);
                                    }
                                }
                            }
                            None => {
                                tracing::warn!("Malformed binary INPUT message");
                            }
                        },
                        _ => {
                            tracing::warn!("Unknown binary command: {}", data[0]);
                        }
                    }
                }
                Ok(Message::Text(text)) => {
                    tracing::trace!("Received terminal bridge message ({} bytes)", text.len());
                    let ws_msg: WsMessage = match serde_json::from_str(&text) {
                        Ok(msg) => msg,
                        Err(e) => {
                            let error = WsMessage::Error {
                                message: format!("Invalid message format: {}", e),
                                code: None,
                            };
                            let _ = send_control(&tx, &error).await?;
                            continue;
                        }
                    };
                    match self
                        .handle_message(
                            ws_msg,
                            tx.clone(),
                            output_controls.clone(),
                            reader_tokens.clone(),
                            desktop_streams.clone(),
                            &mut local_attachments,
                        )
                        .await
                    {
                        Ok(PtyLifecycleEvent::Started {
                            connection_id,
                            generation,
                        }) => {
                            active_pty_generations.insert(connection_id, generation);
                        }
                        Ok(PtyLifecycleEvent::Closed {
                            connection_id,
                            generation,
                        }) => {
                            if should_remove_pty_state(
                                active_pty_generations.get(&connection_id).copied(),
                                generation,
                            ) {
                                active_pty_generations.remove(&connection_id);
                                output_controls.lock().await.remove(&connection_id);
                                reader_tokens.lock().await.remove(&connection_id);
                            }
                        }
                        Ok(PtyLifecycleEvent::None) => {}
                        Err(e) => {
                            let error = WsMessage::Error {
                                message: format!("Error handling message: {}", e.message),
                                code: e.code.map(|code| code.to_string()),
                            };
                            let _ = send_control(&tx, &error).await?;
                        }
                    }
                }
                Ok(Message::Close(_)) => {
                    tracing::info!("WebSocket connection closed by client");
                    break;
                }
                Ok(Message::Ping(_)) | Ok(Message::Pong(_)) | Ok(Message::Frame(_)) => {}
                Err(e) => {
                    tracing::error!("WebSocket error: {}", e);
                    break;
                }
            }
        }

        for (id, attachment) in local_attachments {
            self.local_shells
                .release_attachment(id, attachment.generation);
        }

        // A WebSocket drop is usually transient (the frontend reconnects and
        // re-issues StartPty), so park each PTY in the detached registry
        // instead of killing it: the remote shell keeps running and a
        // reconnect within the grace period re-attaches to the same session.
        // An explicit Close (or a Detach) was already handled per-message;
        // anything still active here only lost its transport. If nothing
        // reattaches before the grace timer fires, the session is expired.
        for (connection_id, generation) in active_pty_generations {
            // Stop this socket's streaming reader without killing the
            // underlying SSH/PTY session.
            if let Some((_, reader_cancel)) = reader_tokens.lock().await.get(&connection_id) {
                reader_cancel.cancel();
            }
            if let Err(e) = self
                .connection_manager
                .detach_pty_connection(&connection_id, Some(generation))
                .await
            {
                tracing::warn!(
                    "Failed to park PTY session {} on WebSocket cleanup: {}",
                    connection_id,
                    e
                );
                continue;
            }
            let connection_manager = self.connection_manager.clone();
            let id = connection_id.clone();
            tokio::spawn(async move {
                tokio::time::sleep(PTY_WS_DROP_GRACE).await;
                if connection_manager
                    .expire_detached_session(&id, PTY_WS_DROP_GRACE)
                    .await
                {
                    tracing::info!("Grace period expired for parked PTY {}", id);
                }
            });
        }
        output_controls.lock().await.clear();
        reader_tokens.lock().await.clear();

        // The transport is gone. Any desktop frame stream this connection
        // started would keep its RDP session (and ConnectionManager entry)
        // alive forever with nobody watching — cancel it, unless the session
        // is currently popped out into a native window, which keeps running
        // (and taking input) without this socket.
        let orphaned: Vec<(String, DesktopStream)> = {
            let mut streams = desktop_streams.lock().await;
            streams.drain().collect()
        };
        for (connection_id, stream) in orphaned {
            stream.forward_cancel.cancel();
            let native = match stream.client.upgrade() {
                Some(client) => client.read().await.is_native_rendering(),
                None => false,
            };
            if native {
                tracing::info!(
                    "Transport closed but {} renders in a native window — stream kept alive",
                    connection_id
                );
                continue;
            }
            tracing::info!(
                "Transport closed — cancelling desktop stream for {}",
                connection_id
            );
            stream.session_cancel.cancel();
        }
        ws_sender_task.abort();

        Ok(())
    }

    async fn write_terminal_input(
        &self,
        local: &HashMap<String, LocalAttachment>,
        tx: &WsTx,
        id: &str,
        generation: Option<u64>,
        data: Vec<u8>,
    ) -> Result<()> {
        if let Some(attachment) = local.get(id) {
            local::write(attachment, id, data, tx)
        } else {
            let generation = generation.ok_or_else(|| anyhow::anyhow!("No PTY on this socket"))?;
            self.connection_manager
                .write_to_pty(id, generation, data)
                .await
        }
    }

    /// Handle a WebSocket message
    async fn handle_message(
        &self,
        msg: WsMessage,
        tx: WsTx,
        output_controls: OutputControls,
        reader_tokens: ReaderTokens,
        desktop_streams: DesktopStreams,
        local_attachments: &mut HashMap<String, LocalAttachment>,
    ) -> Result<PtyLifecycleEvent, WsError> {
        match msg {
            WsMessage::AttachLocalPty {
                connection_id,
                cols,
                rows,
            } => {
                local::attach(
                    &self.local_shells,
                    connection_id,
                    cols,
                    rows,
                    local_attachments,
                    output_controls,
                    tx,
                )
                .await?;
                Ok(PtyLifecycleEvent::None)
            }
            WsMessage::StartPty {
                connection_id,
                tmux_session,
                cols,
                rows,
            } => {
                tracing::info!(
                    "Starting PTY connection: {} ({}x{})",
                    connection_id,
                    cols,
                    rows
                );

                let started = self
                    .connection_manager
                    .start_pty_connection(&connection_id, cols, rows, tmux_session.as_deref())
                    .await?;
                let generation = started.generation;
                // Detach stops only this reader; closing the PTY stops its children.
                let reader_cancel = started.session.cancel.child_token();
                reader_tokens
                    .lock()
                    .await
                    .insert(connection_id.clone(), (generation, reader_cancel.clone()));

                // Credit semaphore: 0 initial permits.  The PTY reader acquires
                // 1 permit before each flush; the frontend grants permits via
                // Resume messages (1 per frame processed by xterm).
                let credits: OutputCredits = Arc::new(Semaphore::new(0));
                output_controls
                    .lock()
                    .await
                    .insert(connection_id.clone(), Arc::clone(&credits));

                let response = WsMessage::Success {
                    message: format!("PTY connection started: {}", connection_id),
                };
                send_control(&tx, &response).await?;

                let handshake = WsMessage::PtyStarted {
                    connection_id: connection_id.clone(),
                    generation,
                    reattached: started.reattached,
                    tmux_session: started.session.tmux_session.clone(),
                };
                let frame = serde_json::to_string(&handshake).map_err(anyhow::Error::from)?;
                if tx.send(Message::Text(frame.into())).await.is_ok() {
                    tokio::spawn(forward_ssh_output(
                        connection_id.clone(),
                        started,
                        reader_cancel,
                        credits,
                        tx,
                    ));
                }
                // Even if the socket just dropped, register this attachment so
                // transport cleanup can park it for its next reader.

                Ok(PtyLifecycleEvent::Started {
                    connection_id,
                    generation,
                })
            }
            WsMessage::Input {
                connection_id,
                data,
            } => {
                tracing::debug!(
                    "Received input for connection {}: {} bytes",
                    connection_id,
                    data.len()
                );
                let generation = reader_tokens
                    .lock()
                    .await
                    .get(&connection_id)
                    .map(|(generation, _)| *generation);
                self.write_terminal_input(local_attachments, &tx, &connection_id, generation, data)
                    .await
                    .map_err(|e| {
                        if local_attachments.contains_key(&connection_id) {
                            WsError::coded("local_pty_input_failed", e.to_string())
                        } else {
                            e.into()
                        }
                    })?;
                Ok(PtyLifecycleEvent::None)
            }
            WsMessage::Resize {
                connection_id,
                cols,
                rows,
            } => {
                if let Some(attachment) = local_attachments.get(&connection_id) {
                    local::resize(attachment, cols, rows).await?;
                    return Ok(PtyLifecycleEvent::None);
                }
                tracing::info!("Resizing terminal {}: {}x{}", connection_id, cols, rows);
                // Retry while the session is still being (re)started — a resize
                // racing StartPty's channel setup must not be lost, or the
                // remote shell redraws wrapped lines with a stale width and the
                // display diverges from the input buffer (issue #88).
                self.connection_manager
                    .resize_pty_with_retry(&connection_id, cols, rows)
                    .await?;
                let response = WsMessage::Success {
                    message: format!("Terminal resized: {}x{}", cols, rows),
                };
                send_control(&tx, &response).await?;
                Ok(PtyLifecycleEvent::None)
            }
            WsMessage::Pause { connection_id } => {
                // With credit-based flow control the frontend no longer sends
                // Pause — when credits run out the PTY reader blocks naturally.
                // This handler is kept for protocol compatibility.
                tracing::debug!(
                    "Pause received for connection: {} (no-op with credit flow control)",
                    connection_id
                );
                Ok(PtyLifecycleEvent::None)
            }
            WsMessage::Resume { connection_id } => {
                tracing::debug!("Credit granted for connection: {}", connection_id);
                if let Some(credits) = output_controls.lock().await.get(&connection_id) {
                    credits.add_permits(1);
                }
                Ok(PtyLifecycleEvent::None)
            }
            WsMessage::Close {
                connection_id,
                generation,
            } => {
                if local_attachments.contains_key(&connection_id) {
                    return Err(WsError::new("Close local shells through the app command"));
                }
                tracing::info!(
                    "Closing PTY connection: {} (gen: {:?})",
                    connection_id,
                    generation
                );
                self.connection_manager
                    .close_pty_connection(&connection_id, generation)
                    .await?;
                let response = WsMessage::Success {
                    message: format!("PTY connection closed: {}", connection_id),
                };
                send_control(&tx, &response).await?;
                Ok(PtyLifecycleEvent::Closed {
                    connection_id,
                    generation,
                })
            }

            WsMessage::Detach {
                connection_id,
                generation,
            } => {
                if local_attachments.contains_key(&connection_id) {
                    return Err(WsError::new("Local shell detach is unavailable"));
                }
                tracing::info!(
                    "Detaching PTY connection: {} (gen: {:?})",
                    connection_id,
                    generation
                );
                // Stop the reader task so it no longer streams to this WS.
                // The session itself is NOT cancelled — it stays alive in the
                // backend so a later StartPty can re-attach to it.
                if let Some((current, reader_cancel)) =
                    reader_tokens.lock().await.get(&connection_id)
                {
                    if generation.is_none_or(|expected| expected == *current) {
                        reader_cancel.cancel();
                    }
                }
                self.connection_manager
                    .detach_pty_connection(&connection_id, generation)
                    .await?;
                let response = WsMessage::Success {
                    message: format!("PTY connection detached: {}", connection_id),
                };
                send_control(&tx, &response).await?;
                // Treat like Closed so the WS-local bookkeeping (active
                // generation, credits, reader token) is removed.
                Ok(PtyLifecycleEvent::Closed {
                    connection_id,
                    generation,
                })
            }

            // ===== Desktop (RDP/VNC) message handling =====
            WsMessage::StartDesktop {
                connection_id,
                width: _width,
                height: _height,
            } => {
                tracing::info!("Starting desktop session: {}", connection_id);
                let client = self
                    .connection_manager
                    .get_desktop_connection(&connection_id)
                    .await;
                tracing::info!("get_desktop_connection result: found={}", client.is_some());
                if let Some(client) = client {
                    let ((w, h), audio_muted) = {
                        let c = client.read().await;
                        (
                            c.desktop_size(),
                            c.audio_playback().map(|audio| audio.muted()),
                        )
                    };
                    tracing::info!("Desktop size: {}x{}", w, h);
                    let stream_id = NEXT_DESKTOP_STREAM.fetch_add(1, Ordering::Relaxed);
                    let (acknowledged, ack_rx) = watch::channel(0);
                    let forward_cancel = CancellationToken::new();
                    let desktop_cancel = {
                        let mut streams = desktop_streams.lock().await;
                        let owner = Arc::downgrade(&client);
                        // Reattaching replaces the consumer, not the RDP session.
                        let session_cancel = if let Some(old) = streams.get(&connection_id) {
                            // A late reattach on the old socket cannot claim the new session.
                            if !old.client.ptr_eq(&owner) {
                                return Ok(PtyLifecycleEvent::None);
                            }
                            old.forward_cancel.cancel();
                            old.session_cancel.clone()
                        } else {
                            CancellationToken::new()
                        };
                        streams.insert(
                            connection_id.clone(),
                            DesktopStream {
                                client: owner,
                                session_cancel: session_cancel.clone(),
                                forward_cancel: forward_cancel.clone(),
                                stream_id,
                                acknowledged,
                            },
                        );
                        session_cancel
                    };
                    let started = WsMessage::DesktopStarted {
                        connection_id: connection_id.clone(),
                        width: w,
                        height: h,
                        stream_id,
                        audio_muted,
                    };
                    let message = serde_json::to_string(&started).map_err(anyhow::Error::from)?;
                    tx.send(Message::Text(message.into()))
                        .await
                        .map_err(anyhow::Error::from)?;

                    let (event_tx, event_rx) = crate::desktop_frames::desktop_event_channel();
                    let cid = connection_id.clone();
                    tokio::spawn(async move {
                        // Bind cancellation to the same client that supplied DesktopStarted.
                        if let Err(e) = client
                            .read()
                            .await
                            .start_frame_loop(event_tx, desktop_cancel)
                            .await
                        {
                            tracing::error!("Desktop frame loop error for {}: {}", cid, e);
                        }
                    });

                    let tx_clone = tx.clone();
                    let cid = connection_id.clone();
                    tokio::spawn(forward_desktop_frames(
                        cid,
                        stream_id,
                        event_rx,
                        ack_rx,
                        tx_clone,
                        forward_cancel,
                    ));
                } else {
                    let error = WsMessage::Error {
                        message: format!("Desktop connection not found: {}", connection_id),
                        code: None,
                    };
                    send_control(&tx, &error).await?;
                }
                Ok(PtyLifecycleEvent::None)
            }

            WsMessage::DesktopFrameAck {
                connection_id,
                stream_id,
                frame_id,
            } => {
                if let Some(stream) = desktop_streams.lock().await.get(&connection_id) {
                    if stream.stream_id == stream_id {
                        let previous = *stream.acknowledged.borrow();
                        if frame_id == previous.wrapping_add(1) {
                            stream.acknowledged.send_replace(frame_id);
                        }
                    }
                }
                Ok(PtyLifecycleEvent::None)
            }

            WsMessage::DesktopKeyEvent {
                connection_id,
                key_code,
                down,
            } => {
                if let Some(client) = attached_desktop(&desktop_streams, &connection_id).await {
                    let c = client.read().await;
                    if let Err(e) = c.send_key(key_code, down).await {
                        tracing::error!("Failed to send desktop key event: {}", e);
                    }
                }
                Ok(PtyLifecycleEvent::None)
            }

            WsMessage::DesktopPointerEvent {
                connection_id,
                x,
                y,
                button_mask,
            } => {
                if button_mask != 0 {
                    tracing::debug!(
                        "WS pointer event: x={} y={} mask={:#04x}",
                        x,
                        y,
                        button_mask
                    );
                }
                if let Some(client) = attached_desktop(&desktop_streams, &connection_id).await {
                    let c = client.read().await;
                    if let Err(e) = c.send_pointer(x, y, button_mask).await {
                        tracing::error!("Failed to send desktop pointer event: {}", e);
                    }
                }
                Ok(PtyLifecycleEvent::None)
            }

            WsMessage::DesktopPointerButton {
                connection_id,
                x,
                y,
                button,
                pressed,
            } => {
                // DOM button index → RDP mask bit: 0 left, 1 middle, 2 right.
                let mask_bit = match button {
                    0 => 0x01u8,
                    1 => 0x04,
                    2 => 0x02,
                    other => {
                        tracing::debug!("Desktop pointer button: unmapped index {other}");
                        return Ok(PtyLifecycleEvent::None);
                    }
                };
                if pressed {
                    tracing::info!(
                        "WS pointer button down: x={} y={} bit={:#04x}",
                        x,
                        y,
                        mask_bit
                    );
                }
                if let Some(client) = attached_desktop(&desktop_streams, &connection_id).await {
                    let c = client.read().await;
                    if let Err(e) = c.send_pointer_button(x, y, mask_bit, pressed).await {
                        tracing::error!("Failed to send desktop pointer button: {}", e);
                    }
                }
                Ok(PtyLifecycleEvent::None)
            }

            WsMessage::ClipboardUpdate {
                connection_id,
                text,
            } => {
                if let Some(client) = attached_desktop(&desktop_streams, &connection_id).await {
                    let c = client.read().await;
                    if let Err(e) = c.set_clipboard(text).await {
                        tracing::error!("Failed to set desktop clipboard: {}", e);
                    }
                }
                Ok(PtyLifecycleEvent::None)
            }

            WsMessage::RequestFullFrame { connection_id } => {
                if let Some(client) = attached_desktop(&desktop_streams, &connection_id).await {
                    let c = client.read().await;
                    if let Err(e) = c.request_full_frame().await {
                        tracing::error!("Failed to request full frame: {}", e);
                    }
                }
                Ok(PtyLifecycleEvent::None)
            }

            WsMessage::CloseDesktop { connection_id } => {
                tracing::info!("Closing desktop session: {}", connection_id);
                let stream = desktop_streams.lock().await.remove(&connection_id);
                if let Some(stream) = stream {
                    stream.forward_cancel.cancel();
                    stream.session_cancel.cancel();
                    if let Err(e) = self
                        .connection_manager
                        .remove_desktop_connection(&connection_id, Some(&stream.client))
                        .await
                    {
                        tracing::error!("Failed to close desktop connection: {}", e);
                    }
                }
                let response = WsMessage::Success {
                    message: format!("Desktop connection closed: {}", connection_id),
                };
                send_control(&tx, &response).await?;
                Ok(PtyLifecycleEvent::None)
            }

            _ => {
                tracing::warn!("Unexpected message type received");
                Ok(PtyLifecycleEvent::None)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::error_code;
    use super::{decode_input_frame, WsError, WsMessage, BINARY_INPUT_CMD};
    use crate::connection_manager::PtyStartError;

    #[test]
    fn tmux_handshake_omits_absent_session_and_preserves_parked_identity() {
        let token = "0123456789abcdef0123456789abcdef";
        for session in [None, Some(token)] {
            let started = WsMessage::PtyStarted {
                connection_id: "tab".into(),
                generation: 2,
                reattached: true,
                tmux_session: session.map(str::to_owned),
            };
            let json = serde_json::to_value(started).unwrap();
            assert_eq!(
                json.get("tmux_session"),
                session.map(serde_json::Value::from).as_ref()
            );
            assert!(serde_json::from_value::<WsMessage>(json).is_ok());
        }
    }

    #[tokio::test]
    async fn final_ssh_output_precedes_exit_and_transport_loss_keeps_its_error() {
        use super::*;
        use crate::ssh::PtySession;

        for end in [Some(PtyEnd::Exited { exit_code: Some(0) }), None] {
            let (output, rx) = mpsc::channel(1);
            let session = Arc::new(PtySession {
                tmux_session: None,
                input_tx: mpsc::channel(1).0,
                output_rx: Arc::new(Mutex::new(rx)),
                resize_tx: mpsc::channel(1).0,
                cancel: CancellationToken::new(),
                end: Default::default(),
            });
            if let Some(reason) = &end {
                session.end.set(reason.clone()).unwrap();
            }
            output.send(b"logout\r\n".to_vec()).await.unwrap();
            drop(output);

            let id = "saved-dup-359";
            let cancel = session.cancel.child_token();
            let started = StartedPty {
                session,
                generation: 17,
                reattached: false,
            };
            // A single socket slot forces the exit to queue behind the last frame.
            let (tx, mut frames) = mpsc::channel(1);
            let reader = tokio::spawn(forward_ssh_output(
                id.into(),
                started,
                cancel,
                Arc::new(Semaphore::new(1)),
                tx,
            ));
            tokio::time::timeout(Duration::from_secs(2), async {
                let data = frames.recv().await.unwrap().into_data();
                assert_eq!(data.as_ref(), encode_output_frame(id, b"logout\r\n"));
                let message = frames.recv().await.unwrap();
                let exit: serde_json::Value = serde_json::from_str(message.to_text().unwrap()).unwrap();
                if end.is_some() {
                    assert_eq!(exit, serde_json::json!({
                        "type": "PtyExited", "connection_id": id, "generation": 17, "reason": "exited", "exit_code": 0
                    }));
                } else {
                    assert_eq!(exit["type"], "Error");
                    assert!(exit["message"].as_str().unwrap().contains("Connection lost"));
                }
                reader.await.unwrap();
                assert!(frames.recv().await.is_none());
            }).await.expect("PTY reader should finish after its final frame");
        }
    }

    #[test]
    fn test_error_message_serde_round_trips_code() {
        let msg: WsMessage = serde_json::from_str(
            r#"{"type":"Error","message":"SSH session dead","code":"ssh_session_dead"}"#,
        )
        .unwrap();
        match msg {
            WsMessage::Error { message, code } => {
                assert_eq!(message, "SSH session dead");
                assert_eq!(code.as_deref(), Some(error_code::SSH_SESSION_DEAD));
            }
            other => panic!("expected Error, got {:?}", other),
        }
    }

    #[test]
    fn test_error_message_serde_without_code_is_backward_compatible() {
        let msg: WsMessage = serde_json::from_str(r#"{"type":"Error","message":"boom"}"#).unwrap();
        match msg {
            WsMessage::Error { code, .. } => assert_eq!(code, None),
            other => panic!("expected Error, got {:?}", other),
        }
    }

    #[test]
    fn test_decode_input_frame_parses_length_prefixed_ids() {
        // Ids of any length work, including duplicate-session ids with
        // timestamp suffixes that broke the old fixed 36-byte layout.
        let id = "conn-1-dup-1724412345678";
        let payload = b"ls -al\r";
        let mut frame = vec![BINARY_INPUT_CMD];
        frame.extend_from_slice(&(id.len() as u16).to_be_bytes());
        frame.extend_from_slice(id.as_bytes());
        frame.extend_from_slice(payload);

        let (parsed_id, parsed_payload) = decode_input_frame(&frame).unwrap();
        assert_eq!(parsed_id, id);
        assert_eq!(parsed_payload, payload);
    }

    #[test]
    fn test_decode_input_frame_rejects_malformed_frames() {
        // Wrong command byte.
        assert!(decode_input_frame(&[0x01, 0, 1, b'a']).is_none());
        // Truncated header.
        assert!(decode_input_frame(&[BINARY_INPUT_CMD, 0]).is_none());
        // Declared id length exceeds the frame.
        assert!(decode_input_frame(&[BINARY_INPUT_CMD, 0, 9, b'a']).is_none());
        // Id-only frame with empty payload is valid.
        let frame = [BINARY_INPUT_CMD, 0, 1, b'a'];
        let (id, payload) = decode_input_frame(&frame).unwrap();
        assert_eq!(id, "a");
        assert!(payload.is_empty());
    }

    #[test]
    fn test_ws_error_from_pty_start_error_maps_codes() {
        let coded = WsError::from(PtyStartError::SshSessionDead("dead".to_string()));
        assert_eq!(coded.code, Some(error_code::SSH_SESSION_DEAD));
        assert_eq!(coded.message, "dead");

        let uncoded = WsError::from(PtyStartError::Other(anyhow::anyhow!("misc")));
        assert_eq!(uncoded.code, None);
        assert_eq!(uncoded.message, "misc");
    }
}

// ── Handshake authentication (issue #138) ───────────────────────────────────

/// Origins the app's own webview reports, per platform. Anything else is a
/// foreign page that happens to be able to reach 127.0.0.1.
const ALLOWED_ORIGINS: &[&str] = &[
    "tauri://localhost",
    "http://tauri.localhost",
    "https://tauri.localhost",
];

/// The Vite dev server, only in debug builds.
#[cfg(debug_assertions)]
const DEV_ORIGINS: &[&str] = &["http://localhost:1420", "http://127.0.0.1:1420"];
#[cfg(not(debug_assertions))]
const DEV_ORIGINS: &[&str] = &[];

/// 32 random bytes, base64url without padding — URL-safe, so the frontend can
/// pass it verbatim as a query parameter.
fn generate_bridge_token() -> String {
    use base64::Engine;
    use rand::Rng;
    let mut bytes = [0u8; 32];
    rand::rng().fill_bytes(&mut bytes);
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

/// Compare without leaking where the first differing byte is.
fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// Decide whether a WebSocket upgrade request may proceed.
///
/// - The `token` query parameter must equal the per-launch token. A missing
///   or empty expected token (server not initialised) rejects everything.
/// - If the client sent an `Origin` header it must be one of the app's own
///   origins. Non-browser clients send none and rely on the token alone.
pub(crate) fn validate_handshake(
    origin: Option<&str>,
    query: Option<&str>,
    expected_token: &str,
) -> Result<(), &'static str> {
    if expected_token.is_empty() {
        return Err("bridge token not initialised");
    }
    if let Some(origin) = origin {
        let allowed = ALLOWED_ORIGINS
            .iter()
            .chain(DEV_ORIGINS.iter())
            .any(|o| o.eq_ignore_ascii_case(origin));
        if !allowed {
            return Err("origin not allowed");
        }
    }
    let presented = query.and_then(|q| q.split('&').find_map(|kv| kv.strip_prefix("token=")));
    match presented {
        Some(t) if constant_time_eq(t.as_bytes(), expected_token.as_bytes()) => Ok(()),
        Some(_) => Err("invalid token"),
        None => Err("missing token"),
    }
}

#[cfg(test)]
mod handshake_tests {
    use super::*;

    const TOKEN: &str = "s3cr3t-t0k3n_ABC";

    #[test]
    fn accepts_app_origin_with_valid_token() {
        assert_eq!(
            validate_handshake(
                Some("tauri://localhost"),
                Some("token=s3cr3t-t0k3n_ABC"),
                TOKEN
            ),
            Ok(())
        );
        assert_eq!(
            validate_handshake(
                Some("http://tauri.localhost"),
                Some("token=s3cr3t-t0k3n_ABC"),
                TOKEN
            ),
            Ok(())
        );
    }

    #[test]
    fn accepts_non_browser_client_with_valid_token() {
        // No Origin header: a native client, allowed on the strength of the token.
        assert_eq!(
            validate_handshake(None, Some("token=s3cr3t-t0k3n_ABC"), TOKEN),
            Ok(())
        );
    }

    #[test]
    fn rejects_foreign_origin_even_with_valid_token() {
        assert_eq!(
            validate_handshake(
                Some("https://evil.example"),
                Some("token=s3cr3t-t0k3n_ABC"),
                TOKEN
            ),
            Err("origin not allowed")
        );
        assert_eq!(
            validate_handshake(Some("null"), Some("token=s3cr3t-t0k3n_ABC"), TOKEN),
            Err("origin not allowed")
        );
    }

    #[test]
    fn rejects_missing_wrong_or_empty_token() {
        assert_eq!(validate_handshake(None, None, TOKEN), Err("missing token"));
        assert_eq!(
            validate_handshake(None, Some(""), TOKEN),
            Err("missing token")
        );
        assert_eq!(
            validate_handshake(None, Some("token="), TOKEN),
            Err("invalid token")
        );
        assert_eq!(
            validate_handshake(None, Some("token=nope"), TOKEN),
            Err("invalid token")
        );
        // Prefix / superstring must not pass.
        assert_eq!(
            validate_handshake(None, Some("token=s3cr3t-t0k3n_AB"), TOKEN),
            Err("invalid token")
        );
        assert_eq!(
            validate_handshake(None, Some("token=s3cr3t-t0k3n_ABCD"), TOKEN),
            Err("invalid token")
        );
    }

    #[test]
    fn finds_token_among_other_query_parameters() {
        assert_eq!(
            validate_handshake(None, Some("x=1&token=s3cr3t-t0k3n_ABC&y=2"), TOKEN),
            Ok(())
        );
    }

    #[test]
    fn rejects_everything_when_server_token_is_unset() {
        assert_eq!(
            validate_handshake(None, Some("token="), ""),
            Err("bridge token not initialised")
        );
    }

    #[test]
    fn generated_token_is_long_urlsafe_and_unique() {
        let a = generate_bridge_token();
        let b = generate_bridge_token();
        assert_eq!(a.len(), 43); // 32 bytes → 43 base64url chars without padding
        assert!(a
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'));
        assert_ne!(a, b);
    }
}

#[cfg(test)]
mod desktop_delivery_tests {
    use super::*;
    use crate::desktop_protocol::{DesktopEvent, FrameUpdate};

    #[tokio::test]
    async fn a_suspended_canvas_does_not_hide_session_termination() {
        let (events, rx) = crate::desktop_frames::desktop_event_channel();
        let (_ack, ack_rx) = watch::channel(0);
        let (tx, mut output) = mpsc::channel(8);
        let task = tokio::spawn(forward_desktop_frames(
            "conn".into(),
            7,
            rx,
            ack_rx,
            tx,
            CancellationToken::new(),
        ));
        events
            .send(DesktopEvent::Resized {
                width: 1,
                height: 1,
            })
            .unwrap();
        events.send(patch(42)).unwrap();
        assert!(matches!(output.recv().await, Some(Message::Text(_))));
        assert!(matches!(output.recv().await, Some(Message::Binary(_))));
        drop(events); // no paint ACK will arrive
        tokio::time::timeout(Duration::from_secs(1), task)
            .await
            .unwrap()
            .unwrap();
        assert!(
            matches!(output.recv().await, Some(Message::Text(message)) if message.contains("desktop_session_ended"))
        );
    }

    #[tokio::test]
    async fn session_diagnostics_are_forwarded_with_the_connection_id_before_shutdown() {
        let (events, rx) = crate::desktop_frames::desktop_event_channel();
        let (_ack, ack_rx) = watch::channel(0);
        let (tx, mut output) = mpsc::channel(8);
        events
            .send(DesktopEvent::SessionInfo(
                crate::rdp::diagnostics::SessionInfo {
                    logon_complete: false,
                    session_id: None,
                    notification: Some(crate::rdp::diagnostics::LogonNotification {
                        code: 0xc000_0234,
                        data: 2,
                    }),
                },
            ))
            .unwrap();
        drop(events);
        forward_desktop_frames("conn".into(), 7, rx, ack_rx, tx, CancellationToken::new()).await;
        let Some(Message::Text(message)) = output.recv().await else {
            panic!("missing logon info")
        };
        let message: serde_json::Value = serde_json::from_str(&message).unwrap();
        assert_eq!(message["type"], "DesktopSessionInfo");
        assert_eq!(message["connection_id"], "conn");
        assert_eq!(message["info"]["notification"]["code"], 0xc000_0234u32);
        let Some(Message::Text(ended)) = output.recv().await else {
            panic!("missing disconnect")
        };
        assert!(ended.contains("desktop_session_ended"));
    }

    fn patch(value: u8) -> DesktopEvent {
        DesktopEvent::Frame(FrameUpdate {
            x: 0,
            y: 0,
            width: 1,
            height: 1,
            rgba_data: vec![value; 4],
        })
    }

    #[tokio::test]
    async fn only_one_frame_is_in_flight_and_slow_painter_gets_latest_pixels() {
        let (events, rx) = crate::desktop_frames::desktop_event_channel();
        let (ack, ack_rx) = watch::channel(0);
        let (tx, mut output) = mpsc::channel(8);
        let cancel = CancellationToken::new();
        let task = tokio::spawn(forward_desktop_frames(
            "conn".into(),
            7,
            rx,
            ack_rx,
            tx,
            cancel.clone(),
        ));
        events
            .send(DesktopEvent::Resized {
                width: 2,
                height: 2,
            })
            .unwrap();
        events.send(patch(1)).unwrap();
        assert!(matches!(output.recv().await, Some(Message::Text(_))));
        let Some(Message::Binary(first)) = output.recv().await else {
            panic!("missing first frame")
        };
        assert_eq!(&first[7..15], &[0, 0, 0, 7, 0, 0, 0, 1]);
        events.send(patch(2)).unwrap();
        events.send(patch(3)).unwrap();
        tokio::task::yield_now().await;
        assert!(
            output.try_recv().is_err(),
            "must wait for the browser paint"
        );
        // A logon failure must remain visible even if the canvas is not
        // painting; subsequent pixels still wait for the original ACK.
        events
            .send(DesktopEvent::SessionInfo(
                crate::rdp::diagnostics::SessionInfo::default(),
            ))
            .unwrap();
        let status = tokio::time::timeout(Duration::from_secs(1), output.recv())
            .await
            .unwrap();
        assert!(
            matches!(status, Some(Message::Text(message)) if message.contains("DesktopSessionInfo"))
        );
        assert!(output.try_recv().is_err());
        ack.send_replace(1);
        let Some(Message::Binary(second)) = output.recv().await else {
            panic!("missing second frame")
        };
        assert_eq!(&second[second.len() - 4..], &[3; 4]);
        // Repeated old acknowledgements must not release the next frame.
        events.send(patch(4)).unwrap();
        ack.send_replace(1);
        tokio::task::yield_now().await;
        assert!(output.try_recv().is_err());
        cancel.cancel();
        tokio::time::timeout(Duration::from_secs(1), task)
            .await
            .unwrap()
            .unwrap();
        assert!(
            output.recv().await.is_none(),
            "replaced streams must not send a session-ended error"
        );
    }
}
