//! Live port forwarding belongs to an authenticated SSH session. Saved
//! definitions stay in connection storage, independent of these runs.
use crate::connection_manager::{emit_forwards_changed, SocksProxyInfo};
use crate::ssh::{
    forwarding::{RegistrationUnconfirmed, RemoteForwards},
    Client,
};
use anyhow::{anyhow, ensure, Result};
use russh::client::Handle;
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, VecDeque},
    net::IpAddr,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex, Weak,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{
    sync::{oneshot, Notify},
    time::Instant,
};
use tokio_util::sync::CancellationToken;

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ForwardKind {
    Dynamic,
    Local,
    Remote,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ForwardRule {
    pub rule_id: String,
    pub name: String,
    pub kind: ForwardKind,
    pub bind_address: String,
    pub bind_port: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_host: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_port: Option<u16>,
    pub start_on_connect: bool,
}

impl ForwardRule {
    fn validate(&self, legacy: bool) -> Result<()> {
        ensure!(!self.rule_id.trim().is_empty(), "Missing rule ID");
        ensure!(!self.name.trim().is_empty(), "Missing rule name");
        self.bind_address.parse::<IpAddr>()?;
        ensure!(self.bind_port > 0 || legacy, "Invalid listen port");
        match self.kind {
            ForwardKind::Dynamic => ensure!(
                self.target_host.is_none() && self.target_port.is_none(),
                "Dynamic forwarding takes no fixed target"
            ),
            _ => {
                let host = self.target_host.as_deref().unwrap_or_default();
                ensure!(
                    !host.is_empty()
                        && !host.contains(['/', '\0'])
                        && !host.chars().any(char::is_whitespace),
                    "Invalid target host"
                );
                ensure!(self.target_port.unwrap_or(0) > 0, "Invalid target port");
            }
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ForwardState {
    Starting,
    Listening,
    Stopping,
    Failed,
    ReleaseUnconfirmed,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ForwardRun {
    pub run_id: String,
    pub owner_session_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub saved_connection_id: Option<String>,
    pub rule: ForwardRule,
    pub actual_port: u16,
    pub state: ForwardState,
    pub active_streams: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
}

/// Payload bytes successfully written by the relay. Only the relay touches
/// these atomics; no registry lock or frontend event is needed per write.
#[derive(Default)]
pub(crate) struct Traffic {
    pub(crate) socket_to_ssh: AtomicU64,
    pub(crate) ssh_to_socket: AtomicU64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ForwardError {
    pub(crate) timestamp_ms: u64,
    pub(crate) message: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ForwardDetails {
    pub(crate) bytes_sent: u64,
    pub(crate) bytes_received: u64,
    pub(crate) uptime_seconds: u64,
    pub(crate) recent_errors: Vec<ForwardError>,
}

const ERROR_HISTORY_LIMIT: usize = 5;

// Only record a fixed stage and, when available, a system error category.
// SSH descriptions, SOCKS fields and destination addresses can be sensitive.
pub(crate) fn error_summary(stage: &'static str, error: &anyhow::Error) -> String {
    if let Some(protocol) = error.downcast_ref::<crate::socks_proxy::SocksProtocolError>() {
        return protocol.to_string();
    }
    if let Some(io) = error.downcast_ref::<std::io::Error>() {
        return format!("{stage}: {}", io.kind());
    }
    if let Some(ssh) = error.downcast_ref::<russh::Error>() {
        use russh::{ChannelOpenFailure, Error};
        let category = match ssh {
            Error::ChannelOpenFailure(reason) => match reason {
                ChannelOpenFailure::AdministrativelyProhibited => "prohibited by server",
                ChannelOpenFailure::ConnectFailed => "target connection failed",
                ChannelOpenFailure::ResourceShortage => "server resource shortage",
                ChannelOpenFailure::UnknownChannelType => "unsupported channel type",
                ChannelOpenFailure::Other { .. } => "channel rejected by server",
            },
            Error::RequestDenied => "request denied by SSH server",
            Error::HUP | Error::Disconnect | Error::SendError => "SSH transport closed",
            Error::ConnectionTimeout | Error::KeepaliveTimeout | Error::InactivityTimeout => {
                "SSH transport timed out"
            }
            Error::IO(io) => return format!("{stage}: {}", io.kind()),
            _ => return stage.into(),
        };
        return format!("{stage}: {category}");
    }
    stage.into()
}

struct Entry {
    run: ForwardRun,
    traffic: Arc<Traffic>,
    listening_since: Option<Instant>,
    uptime_seconds: u64,
    recent_errors: VecDeque<ForwardError>,
    transport: Weak<Handle<Client>>,
    legacy_id: Option<String>,
    cancel: CancellationToken,
    stop: Arc<Notify>,
    waiters: Vec<oneshot::Sender<Result<()>>>,
}

impl Entry {
    fn details(&self) -> ForwardDetails {
        let outgoing = self.traffic.socket_to_ssh.load(Ordering::Relaxed);
        let incoming = self.traffic.ssh_to_socket.load(Ordering::Relaxed);
        // The socket is the destination for -R and the listener's client for -L/-D.
        let (bytes_sent, bytes_received) = match self.run.rule.kind {
            ForwardKind::Remote => (incoming, outgoing),
            _ => (outgoing, incoming),
        };
        ForwardDetails {
            bytes_sent,
            bytes_received,
            uptime_seconds: self
                .listening_since
                .map_or(self.uptime_seconds, |t| t.elapsed().as_secs()),
            recent_errors: self.recent_errors.iter().cloned().collect(),
        }
    }

    fn set_state(&mut self, state: ForwardState) {
        if self.run.state == state {
            return;
        }
        if state == ForwardState::Listening {
            self.listening_since = Some(Instant::now());
        } else if let Some(start) = self.listening_since.take() {
            self.uptime_seconds = start.elapsed().as_secs();
        }
        self.run.state = state;
    }

    fn record_error(&mut self, message: String) {
        self.run.last_error = Some(message.clone());
        let timestamp_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;
        if self.recent_errors.len() == ERROR_HISTORY_LIMIT {
            self.recent_errors.pop_back();
        }
        self.recent_errors.push_front(ForwardError {
            timestamp_ms,
            message,
        });
    }

    fn socks_info(&self) -> Option<SocksProxyInfo> {
        let run = &self.run;
        (run.rule.kind == ForwardKind::Dynamic && run.state == ForwardState::Listening).then(|| {
            SocksProxyInfo {
                proxy_id: self.legacy_id.clone().unwrap_or_else(|| run.run_id.clone()),
                connection_id: run.owner_session_id.clone(),
                bind_address: run.rule.bind_address.clone(),
                bind_port: run.actual_port,
            }
        })
    }
}

#[derive(Clone, Default)]
pub(crate) struct ForwardRegistry(Arc<Mutex<BTreeMap<String, Entry>>>);

/// A run ID is a process-unique generation. A late callback can only update
/// its original row, even when both the saved rule and tab ID were reused.
#[derive(Clone)]
pub(crate) struct Activity {
    registry: ForwardRegistry,
    pub(crate) traffic: Arc<Traffic>,
    run_id: String,
    cancel: CancellationToken,
}

struct StreamGuard(Activity);

impl Drop for StreamGuard {
    fn drop(&mut self) {
        self.0.update(|entry| entry.run.active_streams -= 1);
    }
}

impl Activity {
    #[cfg(test)]
    pub(crate) fn for_test(cancel: CancellationToken) -> Self {
        Self {
            registry: ForwardRegistry::default(),
            traffic: Arc::default(),
            run_id: String::new(),
            cancel,
        }
    }

    pub(crate) fn cancellation(&self) -> CancellationToken {
        self.cancel.clone()
    }

    fn update(&self, update: impl FnOnce(&mut Entry)) {
        let mut entries = self.registry.0.lock().unwrap();
        if let Some(entry) = entries.get_mut(&self.run_id) {
            update(entry);
            drop(entries);
            emit_forwards_changed(None);
        }
    }

    pub(crate) fn stream(&self) -> impl Drop + Send + 'static {
        self.update(|entry| entry.run.active_streams += 1);
        StreamGuard(self.clone())
    }

    pub(crate) fn error(&self, message: String) {
        self.update(|entry| {
            if matches!(
                entry.run.state,
                ForwardState::Starting | ForwardState::Listening
            ) {
                entry.record_error(message);
            }
        });
    }
}

type StartReply = oneshot::Sender<Result<ForwardRun>>;
pub(crate) type StopResult = oneshot::Receiver<Result<()>>;

impl ForwardRegistry {
    pub(crate) fn details(&self, run_id: &str) -> Option<ForwardDetails> {
        self.0.lock().unwrap().get(run_id).map(Entry::details)
    }

    pub(crate) fn list(&self) -> Vec<ForwardRun> {
        self.0
            .lock()
            .unwrap()
            .values()
            .map(|entry| entry.run.clone())
            .collect()
    }

    pub(crate) fn socks(&self) -> Vec<SocksProxyInfo> {
        self.0
            .lock()
            .unwrap()
            .values()
            .filter_map(Entry::socks_info)
            .collect()
    }

    pub(crate) fn socks_run(&self, proxy_id: &str) -> Option<String> {
        self.0
            .lock()
            .unwrap()
            .values()
            .find(|e| {
                e.run.rule.kind == ForwardKind::Dynamic
                    && e.legacy_id.as_ref().unwrap_or(&e.run.run_id) == proxy_id
            })
            .map(|e| e.run.run_id.clone())
    }

    fn changed(&self, kind: ForwardKind) {
        emit_forwards_changed((kind == ForwardKind::Dynamic).then(|| self.socks()));
    }

    /// Reserve synchronously while the caller still holds the SSH map read
    /// guard. No socket I/O or Tauri emission runs under the registry mutex.
    pub(crate) fn start(
        &self,
        session: &str,
        saved: Option<String>,
        rule: ForwardRule,
        handle: Arc<Handle<Client>>,
        remote: RemoteForwards,
        legacy_id: Option<String>,
    ) -> Result<oneshot::Receiver<Result<ForwardRun>>> {
        static NEXT_RUN: AtomicU64 = AtomicU64::new(1);
        rule.validate(legacy_id.is_some())?;
        ensure!(!handle.is_closed(), "SSH session closed");
        let (reply, ready) = oneshot::channel();
        let mut entries = self.0.lock().unwrap();
        let same_rule = |e: &Entry| {
            e.run.rule.rule_id == rule.rule_id
                && e.run.saved_connection_id == saved
                && (saved.is_some() || e.run.owner_session_id == session)
        };
        if let Some(existing) = entries.values().find(|e| same_rule(e)) {
            match existing.run.state {
                ForwardState::Starting | ForwardState::Listening => {
                    ensure!(
                        existing.run.rule == rule,
                        "Stop the running rule before editing it"
                    );
                    let _ = reply.send(Ok(existing.run.clone()));
                    return Ok(ready);
                }
                ForwardState::Failed => (),
                _ => anyhow::bail!("Forward is still stopping"),
            }
        }
        // OpenSSH may rewrite the requested bind. Never let two routes
        // compete for the same incoming port on one transport.
        let transport = Arc::downgrade(&handle);
        let remote_conflict = rule.kind == ForwardKind::Remote
            && entries.values().any(|e| {
                e.run.rule.kind == ForwardKind::Remote
                    && e.run.rule.bind_port == rule.bind_port
                    && e.run.state != ForwardState::Failed
                    && e.transport.ptr_eq(&transport)
            });
        entries.retain(|_, e| !same_rule(e));
        let run_id = format!("forward-{}", NEXT_RUN.fetch_add(1, Ordering::Relaxed));
        let cancel = CancellationToken::new();
        let stop = Arc::new(Notify::new());
        let activity = Activity {
            registry: self.clone(),
            traffic: Arc::default(),
            run_id: run_id.clone(),
            cancel: cancel.clone(),
        };
        let run = ForwardRun {
            run_id: run_id.clone(),
            owner_session_id: session.to_owned(),
            saved_connection_id: saved,
            actual_port: rule.bind_port,
            rule: rule.clone(),
            state: ForwardState::Starting,
            active_streams: 0,
            last_error: None,
        };
        entries.insert(
            run_id,
            Entry {
                run,
                traffic: activity.traffic.clone(),
                listening_since: None,
                uptime_seconds: 0,
                recent_errors: VecDeque::new(),
                transport,
                legacy_id,
                cancel,
                stop: stop.clone(),
                waiters: vec![],
            },
        );
        drop(entries);
        if remote_conflict {
            let error = "Remote port already registered on this SSH connection";
            fail(&activity, error.into());
            return Err(anyhow!(error));
        }
        self.changed(rule.kind);
        tokio::spawn(supervise(activity, rule, handle, remote, stop, reply));
        Ok(ready)
    }

    pub(crate) fn stop(&self, id: &str) -> Result<StopResult> {
        let mut entries = self.0.lock().unwrap();
        let entry = entries
            .get_mut(id)
            .ok_or_else(|| anyhow!("Forward not found"))?;
        let kind = entry.run.rule.kind;
        let (tx, rx) = oneshot::channel();
        if entry.run.state == ForwardState::Failed {
            entries.remove(id);
            let _ = tx.send(Ok(()));
        } else {
            entry.waiters.push(tx);
            if entry.run.state != ForwardState::Stopping {
                entry.set_state(ForwardState::Stopping);
                entry.cancel.cancel();
                entry.stop.notify_one();
            }
        }
        drop(entries);
        self.changed(kind);
        Ok(rx)
    }

    pub(crate) fn stop_owned(&self, session: &str) -> Vec<StopResult> {
        self.list()
            .into_iter()
            .filter(|r| r.owner_session_id == session)
            .filter_map(|r| self.stop(&r.run_id).ok())
            .collect()
    }

    /// Confirm release only after the local listener is dropped or SSH has
    /// acknowledged cancellation. Keep an unconfirmed remote port reserved.
    fn finish(&self, id: &str, error: Option<String>) {
        let mut entries = self.0.lock().unwrap();
        let Some(entry) = entries.get_mut(id) else {
            return;
        };
        let kind = entry.run.rule.kind;
        entry.cancel.cancel();
        let waiters = std::mem::take(&mut entry.waiters);
        if let Some(reason) = &error {
            entry.set_state(ForwardState::ReleaseUnconfirmed);
            entry.record_error(reason.clone());
        } else {
            entries.remove(id);
        }
        drop(entries);
        for waiter in waiters {
            let _ = waiter.send(match &error {
                Some(reason) => Err(anyhow!(reason.clone())),
                None => Ok(()),
            });
        }
        self.changed(kind);
    }
}

async fn supervise(
    activity: Activity,
    rule: ForwardRule,
    handle: Arc<Handle<Client>>,
    remote: RemoteForwards,
    stop: Arc<Notify>,
    reply: StartReply,
) {
    let registry = &activity.registry;
    let id = &activity.run_id;
    let started = if rule.kind == ForwardKind::Remote {
        remote
            .start(&handle, &rule, activity.clone())
            .await
            .map(|_| (None, rule.bind_port))
    } else {
        crate::socks_proxy::bind_listener(&rule.bind_address, rule.bind_port)
            .map(|(listener, port)| (Some(listener), port))
    };
    let (listener, port) = match started {
        Ok(result) => result,
        Err(e) if e.is::<RegistrationUnconfirmed>() => {
            // A timed-out request can still have opened the port.
            activity.cancel.cancel();
            activity.update(|entry| {
                entry.set_state(ForwardState::Stopping);
                entry.record_error(e.to_string());
            });
            let _ = reply.send(Err(e));
            release_remote(&activity, handle, remote, &rule, stop).await;
            return;
        }
        Err(e) => {
            let stage = if rule.kind == ForwardKind::Remote {
                "Remote listener registration failed"
            } else {
                "Local listener bind failed"
            };
            let message = error_summary(stage, &e);
            fail(&activity, message);
            let _ = reply.send(Err(e));
            return;
        }
    };
    {
        let mut entries = registry.0.lock().unwrap();
        let entry = entries
            .get_mut(id)
            .expect("reserved until supervisor exits");
        if activity.cancel.is_cancelled() {
            let _ = reply.send(Err(anyhow!("Forward cancelled")));
        } else {
            entry.run.actual_port = port;
            entry.set_state(ForwardState::Listening);
            let _ = reply.send(Ok(entry.run.clone()));
        }
    }
    registry.changed(rule.kind);
    if let Some(listener) = listener {
        let target = rule.target_host.zip(rule.target_port);
        if let Err(e) =
            crate::socks_proxy::run_listener(listener, handle, target, activity.clone()).await
        {
            fail(&activity, error_summary("Listener failed", &e));
            return;
        }
        registry.finish(id, None);
    } else {
        let weak = Arc::downgrade(&handle);
        tokio::select! {
            _ = stop.notified() => {}
            _ = remote.closed() => {
                registry.finish(id, None);
                return;
            }
            _ = transport_gone(&weak) => {
                remote.shutdown().await;
                registry.finish(id, None);
                return;
            }
        }
        release_remote(&activity, handle, remote, &rule, stop).await;
    }
}

fn fail(activity: &Activity, message: String) {
    let registry = &activity.registry;
    let mut entries = registry.0.lock().unwrap();
    let Some(entry) = entries.get_mut(&activity.run_id) else {
        return;
    };
    let kind = entry.run.rule.kind;
    if entry.legacy_id.is_some() || entry.run.state == ForwardState::Stopping {
        drop(entries);
        registry.finish(&activity.run_id, None);
    } else {
        entry.cancel.cancel();
        entry.set_state(ForwardState::Failed);
        entry.record_error(message);
        drop(entries);
        registry.changed(kind);
    }
}

async fn transport_gone(handle: &Weak<Handle<Client>>) {
    while handle.upgrade().is_some_and(|h| !h.is_closed()) {
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
}

/// The UI deadline must not discard a late server acknowledgement. Until
/// the request settles, retries observe it instead of sending a second
/// cancellation that could race a new registration on the same port.
async fn await_release(
    request: impl std::future::Future<Output = Result<()>>,
    stop: &Notify,
    mut unconfirmed: impl FnMut(),
    abandoned: impl std::future::Future<Output = ()>,
) -> Result<()> {
    tokio::pin!(request, abandoned);
    tokio::select! {
        result = &mut request => return result,
        _ = &mut abandoned => return Ok(()),
        _ = tokio::time::sleep(Duration::from_secs(10)) => {}
    }
    loop {
        unconfirmed();
        tokio::select! {
            result = &mut request => return result,
            _ = &mut abandoned => return Ok(()),
            _ = stop.notified() => {}
        }
    }
}

async fn release_remote(
    activity: &Activity,
    handle: Arc<Handle<Client>>,
    remote: RemoteForwards,
    rule: &ForwardRule,
    stop: Arc<Notify>,
) {
    let registry = &activity.registry;
    let weak = Arc::downgrade(&handle);
    let mut current = Some(handle);
    while let Some(transport) = current {
        if transport.is_closed() {
            break;
        }
        let result = await_release(
            remote.stop(&transport, rule),
            &stop,
            || {
                registry.finish(
                    &activity.run_id,
                    Some("Remote cancellation acknowledgement pending".into()),
                )
            },
            remote.closed(),
        )
        .await;
        let Err(e) = result else { break };
        drop(transport);
        registry.finish(
            &activity.run_id,
            Some(error_summary("Remote listener cancellation failed", &e)),
        );
        // Do not keep a disconnected transport alive just to report a
        // cancellation error. A surviving dashboard lease can still retry.
        tokio::select! {
            _ = stop.notified() => current = weak.upgrade(),
            _ = remote.closed() => break,
            _ = transport_gone(&weak) => break,
        }
    }
    registry.finish(&activity.run_id, None);
}

#[cfg(test)]
mod tests;
