//! Optional, device-local SSH output capture. The SSH reader only attempts
//! a bounded enqueue. A dedicated thread serializes writes and policy changes.
mod files;

use serde::{Deserialize, Serialize};
use std::{
    io,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc,
    },
    time::Duration,
};
use tauri::{Emitter, Manager, State};
use tokio::sync::{mpsc, oneshot};

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Config {
    enabled: bool,
    max_file_mib: u16,
    max_files: u16,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            enabled: false,
            max_file_mib: 5,
            max_files: 10,
        }
    }
}

impl Config {
    fn validate(self) -> io::Result<()> {
        if !(1..=100).contains(&self.max_file_mib) || !(1..=50).contains(&self.max_files) {
            return Err(io::Error::other("Invalid SSH session log limits"));
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Problem {
    Load,
    Storage,
    OptOut,
    Overflow,
}

#[derive(Serialize)]
pub(crate) struct Status {
    config: Config,
    directory: PathBuf,
    problem: Option<Problem>,
}

enum Job {
    Output { epoch: u64, id: u64, bytes: Vec<u8> },
    Closed(u64),
    Settings(Option<Config>, oneshot::Sender<io::Result<Status>>),
    Shutdown(oneshot::Sender<()>),
}

#[derive(Default)]
struct Capture {
    // Zero disables recording. A new epoch prevents delayed chunks from
    // crossing a disable/re-enable boundary, including across active PTYs.
    epoch: AtomicU64,
    overflow: AtomicBool,
}

#[derive(Clone)]
pub(crate) struct SessionLogs {
    dir: PathBuf,
    capture: Arc<Capture>,
    tx: mpsc::Sender<Job>,
}

// Only the worker thread touches File handles or the preferences file.
struct Worker {
    dir: PathBuf,
    prefs: PathBuf,
    config: Config,
    problem: Option<Problem>,
    writer: Option<files::Writer>,
    capture: Arc<Capture>,
    epoch: u64,
    warn: Box<dyn Fn(Problem) + Send>,
}

impl Worker {
    fn pause(&mut self, problem: Problem) {
        self.capture.epoch.store(0, Ordering::Release);
        self.writer = None;
        self.problem = Some(problem);
        (self.warn)(problem);
    }

    fn apply_retention(&mut self) {
        if self.writer.as_mut().is_some_and(|w| w.prune().is_err()) {
            self.pause(Problem::Storage);
        }
    }

    fn settings(&mut self, change: Option<Config>) -> io::Result<Status> {
        if let Some(next) = change {
            next.validate()?;
            let writer = next
                .enabled
                .then(|| files::Writer::new(&self.dir, next))
                .transpose()?;
            if let Err(error) = files::save(&self.prefs, next) {
                // Respect a request to stop even if we cannot persist it.
                // Surface both the pause and the failed save to the caller.
                if !next.enabled && self.config.enabled && self.problem != Some(Problem::OptOut) {
                    self.pause(Problem::OptOut);
                }
                return Err(error);
            }
            // Preserve queued output on a live limits change. Only starting
            // (or restarting) capture needs a new generation.
            if next.enabled && self.writer.is_none() {
                self.epoch += 1;
            }
            self.writer = writer;
            self.config = next;
            self.problem = None;
            self.capture
                .epoch
                .store(if next.enabled { self.epoch } else { 0 }, Ordering::Release);
            // Never delete older files until the new policy has been saved.
            self.apply_retention();
        }
        Ok(Status {
            config: self.config,
            directory: self.dir.clone(),
            problem: self.problem,
        })
    }

    fn run(mut self, mut rx: mpsc::Receiver<Job>) {
        if self.config.enabled {
            match files::Writer::new(&self.dir, self.config) {
                Ok(writer) => {
                    self.writer = Some(writer);
                    self.apply_retention();
                }
                Err(_) => self.pause(Problem::Storage),
            }
        }
        while let Some(job) = rx.blocking_recv() {
            if self.capture.overflow.swap(false, Ordering::Relaxed)
                && self.problem.is_none()
                && self.writer.is_some()
            {
                self.problem = Some(Problem::Overflow);
                (self.warn)(Problem::Overflow);
            }
            match job {
                Job::Output { epoch, id, bytes } => {
                    if epoch == self.epoch
                        && self
                            .writer
                            .as_mut()
                            .is_some_and(|w| w.write(id, &bytes).is_err())
                    {
                        self.pause(Problem::Storage);
                    }
                }
                Job::Closed(id) => {
                    if let Some(writer) = &mut self.writer {
                        writer.close(id);
                    }
                }
                Job::Settings(change, reply) => {
                    let _ = reply.send(self.settings(change));
                }
                Job::Shutdown(done) => {
                    drop(self.writer);
                    let _ = done.send(());
                    return;
                }
            }
        }
    }
}

impl SessionLogs {
    fn start(
        dir: PathBuf,
        prefs: PathBuf,
        warn: impl Fn(Problem) + Send + 'static,
    ) -> io::Result<Self> {
        let (tx, rx) = mpsc::channel(256);
        let capture = Arc::new(Capture::default());
        let (config, problem) = match files::load(&prefs) {
            Ok(config) => (config, None),
            Err(_) => (Config::default(), Some(Problem::Load)),
        };
        let epoch = u64::from(config.enabled);
        capture.epoch.store(epoch, Ordering::Release);
        let worker = Worker {
            dir: dir.clone(),
            prefs,
            config,
            problem,
            writer: None,
            capture: capture.clone(),
            epoch,
            warn: Box::new(warn),
        };
        std::thread::Builder::new()
            .name("ssh-session-logs".into())
            .spawn(move || worker.run(rx))?;
        Ok(Self { dir, capture, tx })
    }

    async fn settings(&self, config: Option<Config>) -> Result<Status, String> {
        let (tx, rx) = oneshot::channel();
        self.tx
            .send(Job::Settings(config, tx))
            .await
            .map_err(|_| "Session log worker stopped")?;
        rx.await
            .map_err(|_| "Session log worker stopped")?
            .map_err(|e| e.to_string())
    }

    pub(crate) async fn shutdown(&self) {
        self.capture.epoch.store(0, Ordering::Release);
        let _ = tokio::time::timeout(Duration::from_secs(1), async {
            let (tx, rx) = oneshot::channel();
            if self.tx.send(Job::Shutdown(tx)).await.is_ok() {
                let _ = rx.await;
            }
        })
        .await;
    }
}

pub(crate) fn install(app: &tauri::AppHandle) -> anyhow::Result<()> {
    let dir = app.path().app_log_dir()?.join("ssh-sessions");
    let prefs = app
        .path()
        .app_local_data_dir()?
        .join("ssh-session-logs.json");
    let service = SessionLogs::start(dir, prefs, |problem| {
        if let Some(app) = crate::connection_manager::app_handle() {
            let _ = app.emit_to("main", "ssh-session-log-warning", problem);
        }
    })?;
    app.manage(service);
    Ok(())
}

/// One random key per actual SSH channel. Detaching the WebSocket leaves
/// the channel and this writer intact. A fresh channel gets a new key.
pub(crate) struct Output {
    id: u64,
    service: SessionLogs,
}

impl Output {
    pub fn for_ssh_pty() -> Option<Self> {
        let app = crate::connection_manager::app_handle()?;
        let service = app.try_state::<SessionLogs>()?.inner().clone();
        Some(Self {
            id: rand::random(),
            service,
        })
    }

    pub fn record(&self, data: &[u8]) {
        let epoch = self.service.capture.epoch.load(Ordering::Acquire);
        if epoch == 0 {
            return;
        }
        // Cap the maximum queued memory even for unusually large SSH frames.
        for chunk in data.chunks(64 * 1024) {
            let Ok(slot) = self.service.tx.try_reserve() else {
                self.service.capture.overflow.store(true, Ordering::Relaxed);
                return;
            };
            slot.send(Job::Output {
                epoch,
                id: self.id,
                bytes: chunk.to_vec(),
            });
        }
    }

    // Called after the PTY's last frame and channel close. Wait for a queue
    // slot here so even an overloaded writer releases this file handle.
    pub async fn finish(self) {
        let _ = self.service.tx.send(Job::Closed(self.id)).await;
    }
}

#[tauri::command]
pub(crate) async fn ssh_session_log_settings(
    service: State<'_, SessionLogs>,
    config: Option<Config>,
) -> Result<Status, String> {
    service.settings(config).await
}

#[tauri::command]
pub(crate) async fn open_ssh_session_logs(service: State<'_, SessionLogs>) -> Result<(), String> {
    let dir = service.dir.clone();
    tauri::async_runtime::spawn_blocking(move || {
        files::prepare_directory(&dir)?;
        open::that(dir)
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests;
