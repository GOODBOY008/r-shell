//! A run is created only by a main-window IPC command. The terminal bridge may
//! attach to a run, but cannot start a process or open a socket or device.
use crate::local_pty::{LocalPty, LocalPtyEvent};
use crate::terminal_stream::{StreamRequest, TerminalStream};
use anyhow::{bail, ensure, Result};
use rand::Rng;
use serde::Serialize;
use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, Mutex as AsyncMutex, RwLock, Semaphore};
use tokio_util::sync::CancellationToken;

// Keep a run through a transient transport drop. This also bounds the
// lifetime of a start whose caller disappeared before taking its first lease.
const ATTACH_GRACE: Duration = Duration::from_secs(5 * 60);

pub(crate) struct LocalEvents {
    pub(crate) receiver: mpsc::Receiver<LocalPtyEvent>,
    // Keep an output chunk here while waiting for a credit/WS queue slot.
    // Superseding an attachment must leave that chunk for its next reader.
    pub(crate) pending: Option<LocalPtyEvent>,
}

pub(crate) enum Terminal {
    Shell(LocalPty),
    Stream(TerminalStream),
}

impl Terminal {
    pub(crate) fn is_running(&self) -> bool {
        match self {
            Self::Shell(pty) => pty.is_running(),
            Self::Stream(stream) => stream.is_running(),
        }
    }

    pub(crate) async fn write(&self, data: Vec<u8>) -> Result<()> {
        match self {
            Self::Shell(pty) => pty.write(data).await,
            Self::Stream(stream) => stream.write(data).await,
        }
    }

    pub(crate) async fn resize(&self, cols: u16, rows: u16) -> Result<()> {
        match self {
            Self::Shell(pty) => pty.resize(cols, rows).await,
            Self::Stream(stream) => stream.resize(cols, rows).await,
        }
    }

    async fn close(&self) {
        match self {
            Self::Shell(pty) => pty.close().await,
            Self::Stream(stream) => stream.close().await,
        }
    }
}

struct Run {
    pty: Arc<Terminal>,
    events: Arc<AsyncMutex<LocalEvents>>,
    generation: u64,
    cancel: CancellationToken,
}

enum Slot {
    Opening {
        cancel: CancellationToken,
        finished: CancellationToken,
    },
    Active(Run),
    // A close IPC can arrive before the open IPC for the same attempt.
    Closed(Instant),
}

impl Slot {
    async fn close(self) {
        match self {
            Self::Opening { cancel, finished } => {
                cancel.cancel();
                finished.cancelled().await;
            }
            Self::Active(run) => {
                run.cancel.cancel();
                run.pty.close().await;
            }
            Self::Closed(_) => {}
        }
    }
}

pub(crate) struct LocalAttachment {
    pub(crate) input_credit: Arc<Semaphore>,
    pub(crate) pty: Arc<Terminal>,
    pub(crate) events: Arc<AsyncMutex<LocalEvents>>,
    pub(crate) generation: u64,
    pub(crate) cancel: CancellationToken,
}

#[derive(Default)]
pub(crate) struct LocalShells {
    runs: Mutex<HashMap<String, Slot>>,
    stopping: CancellationToken,
    // On exit, wait for in-flight spawns and closes before draining the registry.
    operations: RwLock<()>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LocalShellStarted {
    pub(crate) run_id: String,
    shell_name: String,
}

impl LocalShells {
    pub(crate) async fn start(
        self: &Arc<Self>,
        cols: u16,
        rows: u16,
        shell_path: Option<String>,
    ) -> Result<LocalShellStarted> {
        let _operation = self.operations.read().await;
        ensure!(!self.stopping.is_cancelled(), "Application is quitting");
        let (pty, receiver) = LocalPty::spawn(cols, rows, shell_path).await?;
        let shell_name = pty.shell_name().to_owned();
        let mut nonce = [0; 16];
        rand::rng().fill_bytes(&mut nonce);
        let run_id = format!("local-{:032x}", u128::from_le_bytes(nonce));
        self.register(
            &mut self.runs.lock().unwrap(),
            run_id.clone(),
            Terminal::Shell(pty),
            receiver,
        );
        Ok(LocalShellStarted { run_id, shell_name })
    }

    pub(crate) async fn open_stream(
        self: &Arc<Self>,
        id: String,
        request: StreamRequest,
    ) -> Result<()> {
        self.open_stream_with(id, TerminalStream::open(request))
            .await
    }

    async fn open_stream_with(
        self: &Arc<Self>,
        id: String,
        open: impl Future<Output = Result<(TerminalStream, mpsc::Receiver<LocalPtyEvent>)>>,
    ) -> Result<()> {
        validate_stream_id(&id)?;
        let _operation = self.operations.read().await;
        ensure!(!self.stopping.is_cancelled(), "Application is quitting");
        let cancel = self.stopping.child_token();
        let finished = CancellationToken::new();
        let _finish = finished.clone().drop_guard();
        {
            let mut runs = self.runs.lock().unwrap();
            runs.retain(|_, slot| match slot {
                Slot::Closed(when) => when.elapsed() < ATTACH_GRACE,
                Slot::Opening { finished, .. } => !finished.is_cancelled(),
                Slot::Active(_) => true,
            });
            ensure!(!runs.contains_key(&id), "Terminal stream ID already used");
            runs.insert(
                id.clone(),
                Slot::Opening {
                    cancel: cancel.clone(),
                    finished,
                },
            );
        }

        let opened = tokio::select! {
            biased;
            _ = cancel.cancelled() => bail!("Terminal stream open cancelled"),
            result = open => result,
        };
        // Check ownership and publish under one lock. If close won the race,
        // tear down the new transport before acknowledging cancellation.
        {
            let mut runs = self.runs.lock().unwrap();
            if matches!(runs.get(&id), Some(Slot::Opening { cancel: current, .. }) if current == &cancel)
            {
                runs.remove(&id);
                let (stream, receiver) = opened?;
                self.register(&mut runs, id, Terminal::Stream(stream), receiver);
                return Ok(());
            }
        }
        if let Ok((stream, _)) = opened {
            stream.close().await;
        }
        bail!("Terminal stream open cancelled")
    }

    fn register(
        self: &Arc<Self>,
        runs: &mut HashMap<String, Slot>,
        run_id: String,
        pty: Terminal,
        receiver: mpsc::Receiver<LocalPtyEvent>,
    ) {
        let cancel = CancellationToken::new();
        runs.insert(
            run_id.clone(),
            Slot::Active(Run {
                pty: Arc::new(pty),
                events: Arc::new(AsyncMutex::new(LocalEvents {
                    receiver,
                    pending: None,
                })),
                generation: 0,
                cancel: cancel.clone(),
            }),
        );
        self.expire_when_idle(run_id, 0, cancel);
    }

    pub(crate) fn attach(&self, id: &str) -> Result<LocalAttachment> {
        let mut runs = self.runs.lock().unwrap();
        let Some(Slot::Active(run)) = runs.get_mut(id) else {
            bail!("Terminal session is no longer available");
        };
        run.cancel.cancel();
        run.cancel = CancellationToken::new();
        run.generation += 1;
        Ok(LocalAttachment {
            input_credit: Arc::new(Semaphore::new(1)),
            pty: run.pty.clone(),
            events: run.events.clone(),
            generation: run.generation,
            cancel: run.cancel.clone(),
        })
    }

    pub(crate) fn release_attachment(self: &Arc<Self>, id: String, generation: u64) {
        let cancel = {
            let mut runs = self.runs.lock().unwrap();
            let Some(Slot::Active(run)) = runs.get_mut(&id) else {
                return;
            };
            if run.generation != generation {
                return;
            }
            run.cancel.cancel();
            run.cancel = CancellationToken::new();
            run.cancel.clone()
        };
        self.expire_when_idle(id, generation, cancel);
    }

    fn expire_when_idle(self: &Arc<Self>, id: String, generation: u64, cancel: CancellationToken) {
        let manager = Arc::downgrade(self);
        tokio::spawn(async move {
            tokio::select! {
                biased;
                _ = cancel.cancelled() => return,
                _ = tokio::time::sleep(ATTACH_GRACE) => {}
            }
            if let Some(manager) = manager.upgrade() {
                manager.close(&id, Some(generation)).await;
            }
        });
    }

    async fn close(&self, id: &str, generation: Option<u64>) {
        let _operation = self.operations.read().await;
        let run = {
            let mut runs = self.runs.lock().unwrap();
            if let Some(expected) = generation {
                if !matches!(runs.get(id), Some(Slot::Active(run)) if run.generation == expected) {
                    return;
                }
            }
            if id.starts_with("stream-") {
                runs.insert(id.to_owned(), Slot::Closed(Instant::now()))
            } else {
                runs.remove(id)
            }
        };
        if let Some(run) = run {
            run.close().await;
        }
    }

    pub(crate) fn active_count(&self) -> usize {
        self.runs
            .lock()
            .unwrap()
            .values()
            .filter(|slot| matches!(slot, Slot::Active(run) if run.pty.is_running()))
            .count()
    }

    pub(crate) async fn shutdown(&self) {
        self.stopping.cancel();
        let _shutdown = self.operations.write().await;
        let runs = std::mem::take(&mut *self.runs.lock().unwrap());
        futures::future::join_all(runs.into_values().map(Slot::close)).await;
    }
}

#[tauri::command]
pub(crate) async fn local_shell_start(
    state: tauri::State<'_, Arc<LocalShells>>,
    cols: u16,
    rows: u16,
    shell_path: Option<String>,
) -> Result<LocalShellStarted, String> {
    if cols == 0 || rows == 0 {
        return Err("Invalid terminal dimensions".into());
    }
    state
        .inner()
        .start(cols, rows, shell_path)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn local_shell_close(
    state: tauri::State<'_, Arc<LocalShells>>,
    run_id: String,
) -> Result<(), String> {
    if !run_id.starts_with("local-") {
        return Err("Invalid local shell ID".into());
    }
    state.close(&run_id, None).await;
    Ok(())
}

// Clients mint a fresh stream-<crypto.randomUUID()> for each attempt. Keep
// stream IDs disjoint from local shell IDs and out of unbounded input frames.
fn validate_stream_id(id: &str) -> Result<()> {
    let uuid = id.strip_prefix("stream-").unwrap_or_default();
    ensure!(
        uuid.len() == 36
            && uuid.bytes().enumerate().all(|(i, byte)| match i {
                8 | 13 | 18 | 23 => byte == b'-',
                14 => byte == b'4',
                19 => matches!(byte, b'8' | b'9' | b'a' | b'b'),
                _ => byte.is_ascii_hexdigit(),
            }),
        "Invalid terminal stream ID"
    );
    Ok(())
}

#[tauri::command]
pub(crate) async fn terminal_stream_open(
    state: tauri::State<'_, Arc<LocalShells>>,
    run_id: String,
    request: StreamRequest,
) -> Result<(), String> {
    state
        .inner()
        .open_stream(run_id, request)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn terminal_stream_close(
    state: tauri::State<'_, Arc<LocalShells>>,
    run_id: String,
) -> Result<(), String> {
    validate_stream_id(&run_id).map_err(|e| e.to_string())?;
    state.close(&run_id, None).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncReadExt;
    use tokio::net::TcpListener;
    use tokio::time::timeout;

    const STREAM_ID: &str = "stream-e2bb0e02-791c-40fb-b24a-adcb18a48307";

    #[tokio::test]
    async fn stream_ids_are_reserved_before_dial_and_close_can_arrive_first() {
        let manager = Arc::new(LocalShells::default());
        for id in [
            "",
            "local-123",
            "stream-not-a-uuid",
            "stream-00000000-0000-0000-0000-000000000000",
        ] {
            assert!(manager
                .open_stream_with(id.into(), async { panic!("unexpected dial") })
                .await
                .is_err());
        }
        manager.close(STREAM_ID, None).await;
        assert!(manager
            .open_stream_with(STREAM_ID.into(), async { panic!("unexpected dial") })
            .await
            .is_err());
        assert!(manager.attach(STREAM_ID).is_err());
    }

    #[tokio::test]
    async fn close_and_shutdown_cancel_pending_stream_opens() {
        for shutdown in [false, true] {
            let manager = Arc::new(LocalShells::default());
            let opening = manager.open_stream_with(STREAM_ID.into(), std::future::pending());
            tokio::pin!(opening);
            assert!(futures::poll!(&mut opening).is_pending());
            assert!(manager.attach(STREAM_ID).is_err());
            assert!(manager
                .open_stream_with(STREAM_ID.into(), async { panic!("duplicate dial") })
                .await
                .is_err());
            let (result, ()) = timeout(Duration::from_secs(2), async {
                tokio::join!(&mut opening, async {
                    if shutdown {
                        manager.shutdown().await;
                    } else {
                        manager.close(STREAM_ID, None).await;
                    }
                })
            })
            .await
            .expect("pending dial held up close");
            assert!(result.is_err());
            assert!(manager.attach(STREAM_ID).is_err());
            assert_eq!(manager.active_count(), 0);
        }
    }

    #[tokio::test]
    async fn raw_stream_closes_socket_even_when_attached() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        for shutdown in [false, true] {
            let manager = Arc::new(LocalShells::default());
            let request = serde_json::from_value(serde_json::json!({
                "protocol": "Raw", "host": "127.0.0.1", "port": listener.local_addr().unwrap().port()
            })).unwrap();
            manager
                .open_stream(STREAM_ID.into(), request)
                .await
                .unwrap();
            let (mut peer, _) = listener.accept().await.unwrap();
            let first = manager.attach(STREAM_ID).unwrap();
            let second = manager.attach(STREAM_ID).unwrap();
            manager.close(STREAM_ID, Some(first.generation)).await;
            assert!(first.cancel.is_cancelled());
            assert!(!second.cancel.is_cancelled());
            assert_eq!(manager.active_count(), 1);
            if shutdown {
                manager.shutdown().await;
            } else {
                manager.close(STREAM_ID, None).await;
            }
            assert!(second.cancel.is_cancelled());
            assert!(!second.pty.is_running());
            assert!(manager.attach(STREAM_ID).is_err());
            assert_eq!(manager.active_count(), 0);
            assert_eq!(
                timeout(Duration::from_secs(2), peer.read(&mut [0]))
                    .await
                    .unwrap()
                    .unwrap(),
                0
            );
        }
    }

    #[tokio::test]
    async fn stale_socket_teardown_cannot_expire_a_reattached_shell() {
        let shells = Arc::new(LocalShells::default());
        #[cfg(unix)]
        let shell = Some("/bin/sh".into());
        #[cfg(windows)]
        let shell = None;
        let started = shells.start(80, 24, shell).await.unwrap();
        let first = shells.attach(&started.run_id).unwrap();
        let second = shells.attach(&started.run_id).unwrap();
        assert!(first.cancel.is_cancelled());
        shells.release_attachment(started.run_id.clone(), first.generation);
        shells.close(&started.run_id, Some(first.generation)).await;
        assert!(!second.cancel.is_cancelled());
        assert_eq!(shells.active_count(), 1);

        shells.shutdown().await;
        assert!(second.cancel.is_cancelled());
        assert!(!second.pty.is_running());
        assert_eq!(shells.active_count(), 0);
        assert!(shells.attach(&started.run_id).is_err());
        assert!(shells.start(80, 24, None).await.is_err());
        shells.close(&started.run_id, None).await;
    }
}
