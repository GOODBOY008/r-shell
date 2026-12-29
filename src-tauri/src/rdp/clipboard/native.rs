//! Only one native bridge may exist at once. In particular, the macOS
//! backend's Finder file presenter is process-wide. Keep creation, polling
//! and destruction on Tauri's event-loop thread for AppKit and Windows OLE.

use super::{ClipboardMessage, Event, Sender};
use ironrdp_cliprdr::backend::ClipboardMessageProxy;
use std::cell::RefCell;
use std::collections::HashMap;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

thread_local! {
    static DESKTOP: RefCell<Desktop> = RefCell::default();
}

#[derive(Default)]
struct Desktop {
    // Either focus or channel readiness can arrive first.
    sessions: HashMap<String, Sender>,
    target: Option<Target>,
    bridge: Option<Bridge>,
}

struct Target {
    window: String,
    connection_id: String,
    owner: String,
}

impl Desktop {
    fn select(&mut self, target: Option<Target>) {
        self.target = target;
        self.refresh();
    }

    fn refresh(&mut self) {
        self.sessions.retain(|_, tx| !tx.is_closed());
        let selected = self
            .target
            .as_ref()
            .and_then(|t| self.sessions.get(&t.connection_id));
        if let (Some(bridge), Some(tx)) = (&self.bridge, selected) {
            if bridge.tx.same_channel(tx) {
                return;
            }
        }
        // Drop the previous bridge before constructing its replacement.
        self.bridge = None;
        self.bridge = selected.cloned().and_then(Bridge::open);
    }
}

pub(super) fn register(id: String, tx: Sender) {
    let Some(app) = crate::connection_manager::app_handle() else {
        return;
    };
    let closed = tx.clone();
    let _ = app.run_on_main_thread(move || {
        DESKTOP.with_borrow_mut(|desktop| {
            if !tx.is_closed() {
                desktop.sessions.insert(id, tx);
                desktop.refresh();
            }
        })
    });
    // The receiver belongs to the live RDP loop. This also catches transport
    // loss and connection replacement without a desktop_disconnect command.
    tauri::async_runtime::spawn(async move {
        closed.closed().await;
        let _ = app.run_on_main_thread(|| DESKTOP.with_borrow_mut(Desktop::refresh));
    });
}

pub(crate) fn set_active(window: &str, connection_id: String, owner: String, active: bool) {
    DESKTOP.with_borrow_mut(|desktop| {
        if active {
            desktop.select(Some(Target {
                window: window.to_owned(),
                connection_id,
                owner,
            }));
        } else if desktop
            .target
            .as_ref()
            .is_some_and(|t| t.window == window && t.owner == owner)
        {
            desktop.select(None);
        }
    });
}

pub(crate) fn window_event(label: &str, event: &tauri::WindowEvent) {
    match event {
        tauri::WindowEvent::Focused(true) => {
            if let Some(id) = label.strip_prefix("rdp-") {
                set_active(label, id.to_owned(), label.to_owned(), true);
            } else {
                // Switching to another R-Shell window relinquishes a popout.
                // Losing focus to an external application keeps paste working.
                DESKTOP.with_borrow_mut(|desktop| {
                    if desktop.target.as_ref().is_some_and(|t| t.window != label) {
                        desktop.select(None);
                    }
                });
            }
        }
        // The macOS red close button hides the main window without
        // unmounting its webview. Treat it as an explicit release.
        #[cfg(target_os = "macos")]
        tauri::WindowEvent::CloseRequested { .. } if label == "main" => release_window(label),
        tauri::WindowEvent::Destroyed => release_window(label),
        _ => {}
    }
}

fn release_window(label: &str) {
    DESKTOP.with_borrow_mut(|desktop| {
        if desktop.target.as_ref().is_some_and(|t| t.window == label) {
            desktop.select(None);
        }
    });
}

pub(crate) fn shutdown() {
    DESKTOP.with_borrow_mut(|desktop| desktop.select(None));
}

#[derive(Debug)]
struct Proxy(mpsc::Sender<ClipboardMessage>);

impl ClipboardMessageProxy for Proxy {
    fn send_clipboard_message(&self, message: ClipboardMessage) {
        // A stalled server must not block a GUI callback or queue unlimited
        // image/file buffers. Native transfers have their own timeouts.
        if self.0.try_send(message).is_err() {
            tracing::debug!("RDP clipboard queue unavailable");
        }
    }
}

struct Bridge {
    tx: Sender,
    cancel: CancellationToken,
    #[cfg(target_os = "macos")]
    clipboard: ironrdp_cliprdr_native::MacClipboard,
    #[cfg(windows)]
    _clipboard: ironrdp_cliprdr_native::WinClipboard,
}

impl Drop for Bridge {
    fn drop(&mut self) {
        self.cancel.cancel();
        let _ = self.tx.send(Event::Detach);
    }
}

impl Bridge {
    fn open(tx: Sender) -> Option<Self> {
        let (messages, rx) = mpsc::channel(16);
        let proxy = Proxy(messages);
        let cancel = CancellationToken::new();

        #[cfg(target_os = "linux")]
        {
            // A stale DISPLAY can block initialisation for several seconds.
            // Neither the GUI nor the RDP transport should wait for it.
            let stop = cancel.clone();
            let sender = tx.clone();
            tauri::async_runtime::spawn(async move {
                use ironrdp_cliprdr_native::LinuxClipboard;
                // Don't read the previous session's remote selection as a
                // local copy while its X11/Wayland worker is shutting down.
                static OWNER: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
                let _owner = OWNER.lock().await;
                if stop.is_cancelled() {
                    return;
                }
                let Ok(Ok(clipboard)) =
                    tauri::async_runtime::spawn_blocking(move || LinuxClipboard::new(proxy)).await
                else {
                    tracing::debug!("No Linux clipboard service available");
                    return;
                };
                if !stop.is_cancelled() {
                    let backend = clipboard.backend_factory().build_cliprdr_backend();
                    if sender
                        .send(Event::Attach(backend, rx, stop.clone()))
                        .is_ok()
                    {
                        stop.cancelled().await;
                    }
                }
                // Drop joins the X11/Wayland worker.
                let _ = tauri::async_runtime::spawn_blocking(move || drop(clipboard)).await;
            });
            Some(Self { tx, cancel })
        }

        #[cfg(any(target_os = "macos", windows))]
        {
            #[cfg(target_os = "macos")]
            let clipboard = ironrdp_cliprdr_native::MacClipboard::new(proxy).ok()?;
            #[cfg(windows)]
            let clipboard =
                ironrdp_cliprdr_native::WinClipboard::with_file_transfer(proxy, true).ok()?;
            let backend = clipboard.backend_factory().build_cliprdr_backend();
            tx.send(Event::Attach(backend, rx, cancel.clone())).ok()?;
            #[cfg(target_os = "macos")]
            Self::poll_pasteboard(cancel.clone());
            Some(Self {
                tx,
                cancel,
                #[cfg(target_os = "macos")]
                clipboard,
                #[cfg(windows)]
                _clipboard: clipboard,
            })
        }

        #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
        {
            let _ = (proxy, rx, tx, cancel);
            None
        }
    }

    #[cfg(target_os = "macos")]
    fn poll_pasteboard(cancel: CancellationToken) {
        let Some(app) = crate::connection_manager::app_handle() else {
            return;
        };
        tauri::async_runtime::spawn(async move {
            loop {
                let (tx, rx) = tokio::sync::oneshot::channel();
                let stop = cancel.clone();
                // Wait for each poll before scheduling another, so that a
                // busy main thread cannot build up a backlog of callbacks.
                if app
                    .run_on_main_thread(move || {
                        if stop.is_cancelled() {
                            return;
                        }
                        DESKTOP.with_borrow_mut(|desktop| {
                            if let Some(bridge) = &mut desktop.bridge {
                                bridge.clipboard.poll();
                                let _ = tx.send(bridge.clipboard.needs_poll());
                            }
                        });
                    })
                    .is_err()
                {
                    break;
                }
                let Ok(busy) = rx.await else { break };
                let ms = if busy { 10 } else { 200 };
                tokio::select! {
                    _ = cancel.cancelled() => break,
                    _ = tokio::time::sleep(std::time::Duration::from_millis(ms)) => {}
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn late_tab_cleanup_cannot_release_a_popout_or_reconnected_tab() {
        set_active("main", "a".into(), "first".into(), true);
        set_active("main", "a".into(), "second".into(), true);
        set_active("main", "a".into(), "first".into(), false);
        let owner = || DESKTOP.with_borrow(|d| d.target.as_ref().map(|t| t.owner.clone()));
        assert_eq!(owner().as_deref(), Some("second"));
        window_event("rdp-b", &tauri::WindowEvent::Focused(true));
        set_active("main", "a".into(), "second".into(), false);
        window_event("rdp-b", &tauri::WindowEvent::Focused(false));
        assert_eq!(owner().as_deref(), Some("rdp-b"));
        window_event("rdp-b", &tauri::WindowEvent::Destroyed);
        assert!(owner().is_none());
    }
}

/// Run only on an isolated display, e.g. xvfb-run with xclip installed.
/// This test replaces the X11 clipboard and uses a second process to paste.
#[cfg(all(test, target_os = "linux"))]
#[tokio::test]
#[ignore = "requires a private X11 display with xclip"]
async fn x11_native_clipboard() {
    use super::{ClipboardFormat, ClipboardFormatId, FormatDataRequest, FormatDataResponse};
    use std::io::Write;
    use std::process::{Command, Stdio};
    use std::time::Duration;

    async fn exercise() {
        let (tx, mut events) = mpsc::unbounded_channel();
        let bridge = Bridge::open(tx).unwrap();
        let Some(Event::Attach(mut backend, mut messages, _)) = events.recv().await else {
            panic!("could not attach native clipboard");
        };
        backend.on_ready();
        backend.on_request_format_list();

        let text = "R-Shell 文🌍".as_bytes();
        let png = include_bytes!("../../../icons/32x32.png").as_slice();
        for (target, local, format) in [
            ("UTF8_STRING", text, ClipboardFormatId::CF_UNICODETEXT),
            ("image/png", png, ClipboardFormatId::CF_DIB),
        ] {
            let mut copy = Command::new("xclip")
                .args(["-selection", "clipboard", "-in", "-target", target])
                .stdin(Stdio::piped())
                .spawn()
                .unwrap();
            copy.stdin.take().unwrap().write_all(local).unwrap();
            assert!(copy.wait().unwrap().success());
            loop {
                if let ClipboardMessage::SendInitiateCopy(formats) = messages.recv().await.unwrap()
                {
                    if formats.iter().any(|f| f.id() == format) {
                        break;
                    }
                }
            }
            backend.on_format_data_request(FormatDataRequest { format });
            let data = loop {
                if let ClipboardMessage::SendFormatData(data) = messages.recv().await.unwrap() {
                    break data;
                }
            };
            assert!(!data.is_error());
            let remote = if format == ClipboardFormatId::CF_DIB {
                assert_eq!(&data.data()[4..8], &32u32.to_le_bytes());
                data
            } else {
                assert_eq!(data.to_unicode_string().unwrap().as_bytes(), text);
                FormatDataResponse::new_unicode_string("remote ✓")
            };

            backend.on_remote_copy(&[ClipboardFormat::new(format)]);
            let paste = tokio::task::spawn_blocking(move || {
                // The native worker takes selection ownership asynchronously.
                for _ in 0..100 {
                    let output = Command::new("xclip")
                        .args(["-selection", "clipboard", "-out", "-target", target])
                        .output()
                        .unwrap();
                    if output.status.success() && output.stdout != local {
                        return output.stdout;
                    }
                    std::thread::sleep(Duration::from_millis(20));
                }
                panic!("native clipboard did not take ownership");
            });
            let ClipboardMessage::SendInitiatePaste(request) = messages.recv().await.unwrap()
            else {
                panic!("missing paste request");
            };
            assert_eq!(request, format);
            backend.on_format_data_response(remote);
            let pasted = paste.await.unwrap();
            if format == ClipboardFormatId::CF_DIB {
                let decoder = png::Decoder::new(std::io::Cursor::new(pasted));
                assert_eq!(decoder.read_info().unwrap().info().size(), (32, 32));
            } else {
                assert_eq!(pasted, "remote ✓".as_bytes());
            }
        }
        drop(bridge);
        assert!(matches!(events.recv().await, Some(Event::Detach)));
    }
    tokio::time::timeout(Duration::from_secs(15), exercise())
        .await
        .unwrap();
}
