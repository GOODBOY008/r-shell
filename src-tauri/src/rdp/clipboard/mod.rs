//! CLIPRDR belongs to the RDP session, independent of where frames are drawn.
//! Only a negotiated channel in the active view gets an OS clipboard backend.
//! The webview never handles file paths, images, or redirected clipboard data.

mod native;
#[cfg(test)]
mod tests;
pub(crate) use native::{set_active, shutdown, window_event};

use ironrdp_cliprdr::backend::{ClipboardMessage, CliprdrBackend};
use ironrdp_cliprdr::pdu::{
    ClipboardFormat, ClipboardFormatId, ClipboardFormatName,
    ClipboardGeneralCapabilityFlags as Flags, FileContentsRequest, FileContentsResponse,
    FileDescriptor, FormatDataRequest, FormatDataResponse, LockDataId,
};
use ironrdp_cliprdr::{Client, CliprdrClient, CliprdrSvcMessages};
use ironrdp_session::{ActiveStage, ActiveStageOutput};
use std::collections::{HashMap, VecDeque};
use std::time::Duration;
use tokio::sync::mpsc;
use tokio::time::{Interval, MissedTickBehavior};

type Sender = mpsc::UnboundedSender<Event>;

pub(super) enum Event {
    Ready,
    Attach(
        Box<dyn CliprdrBackend>,
        mpsc::Receiver<ClipboardMessage>,
        tokio_util::sync::CancellationToken,
    ),
    Detach,
    Message(ClipboardMessage),
    Text(String),
    Tick,
}

pub(super) fn channel() -> CliprdrClient {
    let flags = if cfg!(any(target_os = "macos", windows)) {
        Flags::STREAM_FILECLIP_ENABLED
            | Flags::FILECLIP_NO_FILE_PATHS
            | Flags::CAN_LOCK_CLIPDATA
            | Flags::HUGE_FILE_SUPPORT_ENABLED
    } else {
        Flags::empty()
    };
    with_capabilities(flags)
}

fn with_capabilities(capabilities: Flags) -> CliprdrClient {
    let (tx, rx) = mpsc::unbounded_channel();
    CliprdrClient::new(Box::new(Backend {
        tx,
        rx: Some(rx),
        capabilities,
        native: None,
        offered: Vec::new(),
        text: None,
        generation: 0,
        pending: VecDeque::new(),
        next_stream: 0,
        streams: HashMap::new(),
    }))
}

pub(super) struct Session {
    events: mpsc::UnboundedReceiver<Event>,
    messages: Option<mpsc::Receiver<ClipboardMessage>>,
    timer: Option<Interval>,
    connection_id: String,
}

impl Session {
    pub(super) fn start(stage: &mut ActiveStage, connection_id: String) -> Option<Self> {
        let channel = stage.get_svc_processor_mut::<CliprdrClient>()?;
        Some(Self {
            events: channel.downcast_backend_mut::<Backend>()?.rx.take()?,
            messages: None,
            timer: None,
            connection_id,
        })
    }

    pub(super) async fn next(session: &mut Option<Self>) -> Event {
        let Some(session) = session else {
            return std::future::pending().await;
        };
        tokio::select! {
            // Process a queued detach before any old OS clipboard events.
            biased;
            // The channel owns the sender for the full life of this stage.
            Some(event) = session.events.recv() => event,
            Some(message) = async { session.messages.as_mut()?.recv().await },
                if session.messages.is_some() => Event::Message(message),
            _ = async { if let Some(timer) = &mut session.timer { timer.tick().await; } },
                if session.timer.is_some() => Event::Tick,
        }
    }

    pub(super) fn process(
        &mut self,
        stage: &mut ActiveStage,
        event: Event,
    ) -> Vec<ActiveStageOutput> {
        match self.encode(stage, event) {
            Ok(Some(bytes)) if !bytes.is_empty() => vec![ActiveStageOutput::ResponseFrame(bytes)],
            Ok(_) => Vec::new(),
            Err(_) => {
                // Clipboard policy and format failures must not terminate the
                // desktop. Never log payloads, which can include credentials.
                tracing::debug!("Skipping unavailable RDP clipboard operation");
                Vec::new()
            }
        }
    }

    fn encode(&mut self, stage: &mut ActiveStage, event: Event) -> anyhow::Result<Option<Vec<u8>>> {
        let Some(channel) = stage.get_svc_processor_mut::<CliprdrClient>() else {
            return Ok(None);
        };
        let ready = channel.is_ready();
        let Some(backend) = channel.downcast_backend_mut::<Backend>() else {
            return Ok(None);
        };
        let messages = match event {
            Event::Ready => {
                native::register(self.connection_id.clone(), backend.tx.clone());
                let mut timer = tokio::time::interval(Duration::from_secs(5));
                timer.set_missed_tick_behavior(MissedTickBehavior::Skip);
                self.timer = Some(timer);
                return Ok(None);
            }
            Event::Attach(mut native, rx, cancel) => {
                if cancel.is_cancelled() {
                    return Ok(None);
                }
                // The initial exchange deliberately advertised an empty list.
                // Request the real formats only after the server accepted it.
                native.on_process_negotiated_capabilities(backend.capabilities);
                native.on_ready();
                native.on_request_format_list();
                backend.native = Some(native);
                self.messages = Some(rx);
                return Ok(None);
            }
            Event::Detach => {
                self.messages = None;
                backend.native = None;
                backend.clear_offer();
                backend.streams.clear();
                backend.generation += 1;
                channel.initiate_copy(&[])?
            }
            Event::Tick => channel.drive_timeouts()?,
            Event::Text(text) if ready => {
                backend.clear_offer();
                backend.text = Some(text.replace("\r\n", "\n").replace('\n', "\r\n"));
                channel.initiate_copy(&[ClipboardFormat::new(ClipboardFormatId::CF_UNICODETEXT)])?
            }
            Event::Text(_) => return Ok(None),
            Event::Message(message) => submit(channel, message)?,
        };
        Ok(Some(stage.process_svc_processor_messages(messages)?))
    }
}

// WinClipboard can also expose HTML, RTF and application-private formats.
// Only share the formats covered by the connection's clipboard setting.
fn text_or_image(format: &ClipboardFormat) -> bool {
    matches!(
        format.id(),
        ClipboardFormatId::CF_UNICODETEXT | ClipboardFormatId::CF_DIB | ClipboardFormatId::CF_DIBV5
    )
}

fn submit(
    channel: &mut CliprdrClient,
    message: ClipboardMessage,
) -> anyhow::Result<CliprdrSvcMessages<Client>> {
    use ClipboardMessage::*;
    let backend = channel
        .downcast_backend_mut::<Backend>()
        .ok_or_else(|| anyhow::anyhow!("Missing CLIPRDR backend"))?;
    Ok(match message {
        SendInitiateCopy(mut formats) => {
            formats.retain(text_or_image);
            backend.clear_offer();
            backend.offered = formats.iter().map(ClipboardFormat::id).collect();
            channel.initiate_copy(&formats)?
        }
        SendInitiateFileCopy(files) => {
            backend.clear_offer();
            channel.initiate_file_copy(files)?
        }
        SendInitiatePaste(format) => {
            backend.pending.push_back(backend.generation);
            channel.initiate_paste(format)?
        }
        SendFormatData(response) => channel.submit_format_data(response)?,
        SendFileContentsRequest(mut request) => {
            // Native stream ids restart with every bridge. Keep wire ids
            // unique for the entire session so a late chunk cannot corrupt
            // a new file after switching views.
            let id = backend.next_stream;
            backend.next_stream = id
                .checked_add(1)
                .ok_or_else(|| anyhow::anyhow!("Clipboard stream IDs exhausted"))?;
            backend.streams.insert(id, request.stream_id);
            request.stream_id = id;
            channel.request_file_contents(request)?
        }
        SendFileContentsResponse(response) => channel.submit_file_contents(response)?,
        Error(_) => anyhow::bail!("Native clipboard unavailable"),
    })
}

// The protocol processor survives focus changes. The OS backend, which may
// have outstanding delayed-rendering requests, is scoped to a single owner.
struct Backend {
    tx: Sender,
    rx: Option<mpsc::UnboundedReceiver<Event>>,
    capabilities: Flags,
    native: Option<Box<dyn CliprdrBackend>>,
    offered: Vec<ClipboardFormatId>,
    text: Option<String>,
    generation: u64,
    pending: VecDeque<u64>,
    next_stream: u32,
    streams: HashMap<u32, u32>,
}

ironrdp_core::impl_as_any!(Backend);

impl std::fmt::Debug for Backend {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RdpClipboard").finish_non_exhaustive()
    }
}

impl Backend {
    fn clear_offer(&mut self) {
        self.text = None;
        self.offered.clear();
    }

    fn send(&self, message: ClipboardMessage) {
        let _ = self.tx.send(Event::Message(message));
    }

    // FormatDataResponse has no request id. Drain late replies in wire order,
    // including file lists, without publishing them into a new OS clipboard.
    fn recipient(&mut self) -> Option<&mut (dyn CliprdrBackend + 'static)> {
        (self.pending.pop_front()? == self.generation).then_some(())?;
        self.native.as_deref_mut()
    }
}

impl CliprdrBackend for Backend {
    fn temporary_directory(&self) -> &str {
        ".cliprdr"
    }

    fn client_capabilities(&self) -> Flags {
        self.capabilities
    }

    fn on_process_negotiated_capabilities(&mut self, caps: Flags) {
        self.capabilities = caps;
        if let Some(native) = &mut self.native {
            native.on_process_negotiated_capabilities(caps);
        }
    }

    fn on_request_format_list(&mut self) {
        if let Some(native) = &mut self.native {
            native.on_request_format_list();
        } else {
            self.send(ClipboardMessage::SendInitiateCopy(Vec::new()));
        }
    }

    fn on_ready(&mut self) {
        let _ = self.tx.send(Event::Ready);
    }

    fn on_format_list_response(&mut self, ok: bool) {
        if !ok {
            self.clear_offer();
        }
        if let Some(native) = &mut self.native {
            native.on_format_list_response(ok);
        }
    }

    fn on_remote_copy(&mut self, formats: &[ClipboardFormat]) {
        self.clear_offer();
        // AppKit replaces the pending format immediately on a new copy.
        // Drain the preceding reply here so it cannot be pasted as the
        // new format. Linux and Windows drain their own pending waiters.
        #[cfg(target_os = "macos")]
        {
            self.generation += 1;
        }
        if let Some(native) = &mut self.native {
            let files = self.capabilities.contains(Flags::STREAM_FILECLIP_ENABLED);
            let supported: Vec<_> = formats
                .iter()
                .filter_map(|format| {
                    if text_or_image(format) {
                        Some(ClipboardFormat::new(format.id()))
                    } else if files && format.name() == Some(&ClipboardFormatName::FILE_LIST) {
                        Some(format.clone())
                    } else {
                        None
                    }
                })
                .collect();
            native.on_remote_copy(&supported);
        }
    }

    fn on_format_data_request(&mut self, request: FormatDataRequest) {
        if self.offered.contains(&request.format) {
            if let Some(native) = &mut self.native {
                native.on_format_data_request(request);
                return;
            }
        }
        let response = match &self.text {
            Some(text) if request.format == ClipboardFormatId::CF_UNICODETEXT => {
                FormatDataResponse::new_unicode_string(text)
            }
            _ => FormatDataResponse::new_error(),
        };
        self.send(ClipboardMessage::SendFormatData(response));
    }

    fn on_format_data_response(&mut self, response: FormatDataResponse<'_>) {
        if let Some(native) = self.recipient() {
            native.on_format_data_response(response);
        }
    }

    fn on_remote_file_list(&mut self, files: &[FileDescriptor], id: Option<u32>) {
        if let Some(native) = self.recipient() {
            native.on_remote_file_list(files, id);
        }
    }

    fn on_file_contents_request(&mut self, request: FileContentsRequest) {
        if let Some(native) = &mut self.native {
            native.on_file_contents_request(request);
        } else {
            self.send(ClipboardMessage::SendFileContentsResponse(
                FileContentsResponse::new_error(request.stream_id),
            ));
        }
    }

    fn on_file_contents_response(&mut self, response: FileContentsResponse<'_>) {
        if let (Some(native), Some(id)) =
            (&mut self.native, self.streams.remove(&response.stream_id()))
        {
            native.on_file_contents_response(if response.is_error() {
                FileContentsResponse::new_error(id)
            } else {
                FileContentsResponse::new_data_response(id, response.data())
            });
        }
    }

    fn on_lock(&mut self, id: LockDataId) {
        if let Some(native) = &mut self.native {
            native.on_lock(id);
        }
    }

    fn on_unlock(&mut self, id: LockDataId) {
        if let Some(native) = &mut self.native {
            native.on_unlock(id);
        }
    }

    fn on_outgoing_locks_cleared(&mut self, ids: &[LockDataId]) {
        if let Some(native) = &mut self.native {
            native.on_outgoing_locks_cleared(ids);
        }
    }
}
