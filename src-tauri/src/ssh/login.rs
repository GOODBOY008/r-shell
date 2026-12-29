//! The connection manager owns one registry. Only the task that is dialing a
//! route sees its attempt. No UI session or callback enters SshConfig.
use super::{
    auth_prompt::{self, PromptEvent, PromptSink},
    AuthMethod, Client, SshConfig, TunnelConfig,
};
use anyhow::{ensure, Result};
use russh::client;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    future::Future,
    sync::{Arc, Mutex, MutexGuard, Weak},
    time::Duration,
};
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

type Session = Arc<client::Handle<Client>>;
pub(crate) type Progress = Arc<dyn Fn(Value) -> Result<()> + Send + Sync>;
const RESUME_TTL: Duration = Duration::from_secs(180);

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

#[derive(Clone, Copy, PartialEq, Debug, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Policy {
    Auto,
    Manual,
}

#[derive(Clone, Copy, PartialEq, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Origin {
    User,
    #[default]
    Background,
}

#[derive(thiserror::Error, Clone, Debug)]
#[error("This account is being verified in another tab")]
pub(crate) struct Busy(pub String, pub String, pub usize);

#[derive(thiserror::Error, Debug)]
#[error("The previous route is no longer available. Reconnect to sign in again.")]
pub(crate) struct Expired;

#[derive(Clone, PartialEq, Eq, Hash)]
struct Endpoint {
    host: String,
    port: u16,
    username: String,
}

impl Endpoint {
    fn new(host: &str, port: u16, username: &str) -> Self {
        Self {
            host: host.trim_end_matches('.').to_ascii_lowercase(),
            port,
            username: username.into(),
        }
    }
}

/// A retained prefix belongs to exactly one tab. Its match key includes
/// route, trust, credentials and key revisions. It must never be logged.
struct Retained {
    id: String,
    profile: Option<String>,
    key: Value,
    sessions: Vec<Session>,
    expires: Instant,
}

/// Each configuration revision grants background work and extra dials until
/// that saved profile changes. The main window owns all grants, including
/// ad-hoc connections whose lifetime is independent of saved profiles.
struct ProfileGrant {
    revision: String,
    token: CancellationToken,
}

#[derive(Default)]
struct Entries {
    window: CancellationToken,
    profiles: HashMap<String, ProfileGrant>,
    preparing: HashMap<String, (String, CancellationToken)>,
    active: HashMap<String, Weak<Attempt>>,
    accounts: HashMap<Vec<Endpoint>, Busy>,
    retained: HashMap<String, Retained>,
}

#[derive(Default, Clone)]
pub(crate) struct Registry(Arc<Mutex<Entries>>);

struct Stage {
    index: usize,
    revision: u64,
    snapshot: Option<Value>,
    sessions: Vec<Session>,
    interaction: bool,
    authentication_started: bool,
}

pub(crate) struct Attempt {
    registry: Registry,
    connection: String,
    id: String,
    route: Vec<Endpoint>,
    exclusive_target: bool,
    progress: Option<Progress>,
    stage: Mutex<Stage>,
    cancel: CancellationToken,
    reuse_only: bool,
    disable_extra: bool,
    profile: Option<String>,
    expansion: CancellationToken,
    key: Option<Value>,
}

tokio::task_local! { static CURRENT: Arc<Attempt>; }

pub(crate) struct Route<'a> {
    pub host: &'a str,
    pub port: u16,
    pub username: &'a str,
    pub tunnel: Option<&'a TunnelConfig>,
    pub method: &'a AuthMethod,
    pub menu: bool,
    pub manual: bool,
    profile: Option<&'a str>,
    revision: Option<&'a str>,
}

impl<'a> Route<'a> {
    pub fn ssh(config: &'a SshConfig, manual: bool) -> Self {
        Self {
            host: &config.host,
            port: config.port,
            username: &config.username,
            tunnel: config.tunnel.as_ref(),
            method: &config.auth_method,
            menu: config.terminal_only,
            manual,
            profile: None,
            revision: None,
        }
    }

    pub fn sftp(config: &'a crate::sftp_client::SftpConfig, manual: bool) -> Self {
        Self {
            host: &config.host,
            port: config.port,
            username: &config.username,
            tunnel: config.tunnel.as_ref(),
            method: &config.auth_method,
            menu: false,
            manual,
            profile: None,
            revision: None,
        }
    }

    pub fn profile(mut self, id: Option<&'a str>, revision: Option<&'a str>) -> Self {
        self.profile = id.filter(|id| !id.is_empty());
        self.revision = revision.filter(|revision| !revision.is_empty());
        self
    }
}

impl Entries {
    fn grant(&mut self, route: &Route<'_>) -> CancellationToken {
        let Some(profile) = route.profile else {
            return self.window.clone();
        };
        // The first valid snapshot establishes the profile. Only an explicit
        // invalidation may replace that revision, never a late login request.
        if let Some(revision) = route.revision {
            let grant = self
                .profiles
                .entry(profile.to_owned())
                .or_insert_with(|| ProfileGrant {
                    revision: revision.to_owned(),
                    token: self.window.child_token(),
                });
            if grant.revision == revision {
                return grant.token.clone();
            }
        }
        let disabled = CancellationToken::new();
        disabled.cancel();
        disabled
    }
}

/// Covers local credential and key lookup before a complete route exists.
/// Register the actual attempt before dropping this guard, leaving no gap
/// in which closing a tab could miss both registrations.
pub(crate) struct Preflight<'a> {
    registry: &'a Registry,
    connection: String,
    id: String,
    cancel: CancellationToken,
}

impl Preflight<'_> {
    pub fn cancelled(self) -> bool {
        self.cancel.is_cancelled()
    }
}

impl Drop for Preflight<'_> {
    fn drop(&mut self) {
        let mut entries = lock(&self.registry.0);
        if entries
            .preparing
            .get(&self.connection)
            .is_some_and(|(id, _)| id == &self.id)
        {
            entries.preparing.remove(&self.connection);
        }
    }
}

impl Registry {
    pub fn prepare(&self, connection: &str, id: &str) -> Result<Preflight<'_>> {
        let mut entries = lock(&self.0);
        ensure!(
            !entries.preparing.contains_key(connection) && !entries.active.contains_key(connection),
            "Connection attempt already in progress"
        );
        let cancel = entries.window.child_token();
        entries
            .preparing
            .insert(connection.into(), (id.into(), cancel.clone()));
        Ok(Preflight {
            registry: self,
            connection: connection.into(),
            id: id.into(),
            cancel,
        })
    }

    pub fn begin(
        &self,
        connection: &str,
        id: &str,
        route: Route<'_>,
        progress: Option<Progress>,
        background: bool,
        key: Option<Value>,
    ) -> Result<Arc<Attempt>> {
        let mut endpoints = Vec::new();
        let mut hop = route.tunnel;
        let mut interactive = matches!(route.method, AuthMethod::KeyboardInteractive);
        while let Some(node) = hop {
            endpoints.push(Endpoint::new(&node.host, node.port, &node.username));
            interactive |= matches!(node.auth_method, AuthMethod::KeyboardInteractive);
            hop = node.via.as_deref();
        }
        endpoints.reverse();
        endpoints.push(Endpoint::new(route.host, route.port, route.username));
        let mut entries = lock(&self.0);
        ensure!(
            !entries.active.contains_key(connection),
            "Connection attempt already in progress"
        );
        let expansion = entries.grant(&route);
        let attempt = Arc::new(Attempt {
            registry: self.clone(),
            connection: connection.to_owned(),
            id: id.to_owned(),
            route: endpoints,
            progress,
            cancel: if background {
                expansion.child_token()
            } else {
                entries.window.child_token()
            },
            key,
            exclusive_target: route.menu
                || route.manual
                || matches!(route.method, AuthMethod::KeyboardInteractive),
            reuse_only: background && (route.manual || interactive),
            disable_extra: route.manual || interactive || route.menu,
            profile: route.profile.map(str::to_owned),
            expansion,
            stage: Mutex::new(Stage {
                index: 0,
                revision: 0,
                snapshot: None,
                sessions: Vec::new(),
                interaction: false,
                authentication_started: false,
            }),
        });
        entries
            .active
            .insert(connection.into(), Arc::downgrade(&attempt));
        Ok(attempt)
    }

    /// Revision strings are opaque. Repeating a notification must not revoke
    /// work already started against the new snapshot.
    pub fn invalidate(&self, connection: &str, revision: &str) {
        let mut entries = lock(&self.0);
        if entries
            .profiles
            .get(connection)
            .is_some_and(|grant| grant.revision == revision)
        {
            return;
        }
        let token = entries.window.child_token();
        if let Some(old) = entries.profiles.insert(
            connection.to_owned(),
            ProfileGrant {
                revision: revision.to_owned(),
                token,
            },
        ) {
            old.token.cancel();
        }
        entries
            .retained
            .retain(|_, prefix| prefix.profile.as_deref() != Some(connection));
    }

    /// A reloaded main window has no listeners for pending decisions or
    /// authority to reuse an earlier window's login or expansion grants.
    pub fn reset(&self) {
        let mut entries = lock(&self.0);
        entries.window.cancel();
        *entries = Entries::default();
    }

    fn active(&self, connection: &str, id: &str) -> Option<Arc<Attempt>> {
        let current = lock(&self.0).active.get(connection).and_then(Weak::upgrade);
        current.filter(|a| a.id == id)
    }

    pub fn cancel(&self, connection: &str, id: &str) -> bool {
        if let Some(a) = self.active(connection, id) {
            a.cancel.cancel();
            return true;
        }
        let mut entries = lock(&self.0);
        if let Some((preparing, token)) = entries.preparing.get(connection) {
            if preparing == id {
                token.cancel();
                return true;
            }
        }
        if entries.retained.get(connection).is_some_and(|p| p.id == id) {
            entries.retained.remove(connection);
            return true;
        }
        false
    }

    pub fn snapshot(&self, connection: &str, id: &str) -> Option<Value> {
        let a = self.active(connection, id)?;
        let snapshot = lock(&a.stage).snapshot.clone();
        snapshot
    }

    pub fn respond(
        &self,
        connection: &str,
        attempt: &str,
        id: &str,
        answers: Option<Vec<String>>,
    ) -> bool {
        let Some(a) = self.active(connection, attempt) else {
            return false;
        };
        let stage = lock(&a.stage);
        if a.cancel.is_cancelled()
            || !stage
                .snapshot
                .as_ref()
                .is_some_and(|s| s["state"] == "ask" && s["id"] == id)
        {
            return false;
        }
        auth_prompt::respond(id, answers)
    }
}

impl Drop for Attempt {
    fn drop(&mut self) {
        let mut entries = lock(&self.registry.0);
        if entries
            .active
            .get(&self.connection)
            .is_some_and(|w| std::ptr::eq(w.as_ptr(), self))
        {
            entries.active.remove(&self.connection);
            entries
                .accounts
                .retain(|_, owner| owner.0 != self.connection || owner.1 != self.id);
        }
    }
}

impl Attempt {
    pub async fn run<T>(self: &Arc<Self>, task: impl Future<Output = T>) -> T {
        CURRENT.scope(self.clone(), task).await
    }
    pub fn cancelled(&self) -> bool {
        self.cancel.is_cancelled()
    }

    pub fn authentication_started(&self) -> bool {
        lock(&self.stage).authentication_started
    }

    pub fn has_lost_upstream(&self) -> bool {
        lock(&self.stage)
            .sessions
            .iter()
            .any(|session| session.is_closed())
    }

    fn check_revision(&self) -> Result<()> {
        ensure!(
            !self.expansion.is_cancelled(),
            auth_prompt::NeedsInput("Connection settings changed. Reload the saved connection.")
        );
        Ok(())
    }

    /// Consume once. A stale resume button can never silently become permission
    /// to log in again at an earlier hop.
    pub fn resume(&self, token: Option<&str>) -> Result<()> {
        let mut entries = lock(&self.registry.0);
        self.check_revision()?;
        let mut n = 0;
        if let Some(id) = token {
            ensure!(
                entries
                    .retained
                    .get(&self.connection)
                    .is_some_and(|p| p.id == id),
                Expired
            );
            let prefix = entries.retained.remove(&self.connection).ok_or(Expired)?;
            ensure!(
                self.progress.is_some()
                    && prefix.profile == self.profile
                    && Some(&prefix.key) == self.key.as_ref()
                    && prefix.expires > Instant::now()
                    && prefix.sessions.iter().all(|h| !h.is_closed()),
                Expired
            );
            n = prefix.sessions.len();
            let mut stage = lock(&self.stage);
            // A password gateway might have required an additional challenge.
            // Resuming it never grants permission to silently authenticate again.
            stage.interaction = true;
            stage.sessions = prefix.sessions;
        } else {
            entries.retained.remove(&self.connection);
        }
        // Early rejection avoids dialing a common ancestor before reaching
        // a busy intermediate hop. enter() performs the definitive check.
        for end in n + 1..=self.route.len() {
            if let Some(owner) = entries.accounts.get(&self.route[..end]) {
                return Err(owner.clone().into());
            }
        }
        Ok(())
    }

    pub fn park(&self) -> Option<String> {
        let key = self.key.as_ref()?;
        let mut entries = lock(&self.registry.0);
        if self.progress.is_none() || self.cancelled() || self.expansion.is_cancelled() {
            return None;
        }
        let sessions = {
            let mut stage = lock(&self.stage);
            // An intermediate gateway can fail independently of the earlier
            // hops. Keep only the contiguous, still-live prefix.
            if let Some(lost) = stage.sessions.iter().position(|s| s.is_closed()) {
                stage.sessions.truncate(lost);
            }
            if stage.sessions.is_empty() {
                return None;
            }
            std::mem::take(&mut stage.sessions)
        };
        let id = format!("{:032x}", rand::random::<u128>());
        let expires = Instant::now() + RESUME_TTL;
        entries.retained.insert(
            self.connection.clone(),
            Retained {
                id: id.clone(),
                profile: self.profile.clone(),
                key: key.clone(),
                sessions,
                expires,
            },
        );
        let weak = Arc::downgrade(&self.registry.0);
        let connection = self.connection.clone();
        let token = id.clone();
        tokio::spawn(async move {
            tokio::time::sleep_until(expires).await;
            if let Some(entries) = weak.upgrade() {
                let mut entries = lock(&entries);
                if entries
                    .retained
                    .get(&connection)
                    .is_some_and(|old| old.id == token)
                {
                    entries.retained.remove(&connection);
                }
            }
        });
        Some(id)
    }

    fn reserve(&self, index: usize) -> Result<()> {
        let mut entries = lock(&self.registry.0);
        ensure!(!self.cancelled(), auth_prompt::Cancelled);
        let path = &self.route[..=index];
        if let Some(owner) = entries.accounts.get(path) {
            if owner.0 != self.connection || owner.1 != self.id {
                return Err(owner.clone().into());
            }
        } else {
            entries.accounts.insert(
                path.to_vec(),
                Busy(self.connection.clone(), self.id.clone(), index),
            );
        }
        Ok(())
    }

    fn notify(
        &self,
        state: &str,
        id: &str,
        request: Option<&auth_prompt::AuthPromptRequest>,
    ) -> Result<()> {
        let Some(send) = &self.progress else {
            return Ok(());
        };
        let update = {
            let mut stage = lock(&self.stage);
            let endpoint = &self.route[stage.index];
            stage.revision += 1;
            let payload = json!({"connection_id":self.connection, "attempt_id":self.id,
                "revision":stage.revision,"hop_index":stage.index,"hop_count":self.route.len(),
                "host":endpoint.host,"port":endpoint.port,"username":endpoint.username,
                "state":state, "id":id,"request":request});
            stage.snapshot = Some(payload.clone());
            payload
        };
        send(update)
    }

    pub fn sink(self: &Arc<Self>) -> Option<PromptSink> {
        self.progress.as_ref()?;
        let a = self.clone();
        Some(Arc::new(move |event| match event {
            PromptEvent::Interactive => {
                let i = {
                    let mut stage = lock(&a.stage);
                    stage.interaction = true;
                    stage.index
                };
                a.reserve(i)
            }
            PromptEvent::Ask(req) => {
                lock(&a.stage).interaction = true;
                a.notify("ask", &req.id, Some(&req))
            }
            PromptEvent::Verifying(id) => a.notify("verifying", &id, None),
            PromptEvent::Closed(id) => a.notify("closed", &id, None),
        }))
    }
}

/// After the first authentication exchange a network error no longer
/// proves that the server did not already start a second factor.
pub(super) fn starting_authentication() -> Result<()> {
    CURRENT
        .try_with(|a| {
            a.check_revision()?;
            ensure!(!a.cancelled(), auth_prompt::Cancelled);
            lock(&a.stage).authentication_started = true;
            Ok(())
        })
        .unwrap_or(Ok(()))
}

pub(crate) fn token() -> CancellationToken {
    CURRENT.try_with(|a| a.cancel.clone()).unwrap_or_default()
}
pub(crate) fn reuse_only() -> bool {
    CURRENT.try_with(|a| a.reuse_only).unwrap_or(false)
}
/// Captured only after the entire route authenticated. Revoking a grant
/// prevents new transfer dials without interrupting the original connection.
#[derive(Default)]
pub(crate) struct Expansion(Option<CancellationToken>);

impl Expansion {
    /// A settings change aborts any handshake or authentication in progress.
    /// Keeping cancellation inside each dial also checks the grant before
    /// starting the next dial in the same poll of join_all.
    pub(crate) async fn collect<F: Future>(
        &self,
        cancel: &CancellationToken,
        dials: impl IntoIterator<Item = F>,
    ) -> Vec<F::Output> {
        let Some(grant) = &self.0 else {
            return Vec::new();
        };
        if grant.is_cancelled() || cancel.is_cancelled() {
            return Vec::new();
        }
        let guarded = dials.into_iter().map(|dial| async move {
            tokio::select! {
                biased;
                _ = grant.cancelled() => None,
                _ = cancel.cancelled() => None,
                result = dial => Some(result),
            }
        });
        futures::future::join_all(guarded)
            .await
            .into_iter()
            .collect::<Option<Vec<_>>>()
            .unwrap_or_default()
    }
}

pub(crate) fn expansion() -> Expansion {
    CURRENT
        .try_with(|a| {
            Expansion(
                (!a.disable_extra && !lock(&a.stage).interaction).then(|| a.expansion.clone()),
            )
        })
        .unwrap_or_else(|_| Expansion(Some(CancellationToken::new())))
}

/// Called after the prior hop is authenticated and before this hop's handshake.
pub(super) fn enter(index: usize) -> Result<String> {
    CURRENT
        .try_with(|a| {
            a.check_revision()?;
            ensure!(!a.cancelled(), auth_prompt::Cancelled);
            ensure!(
                !a.reuse_only,
                auth_prompt::NeedsInput("Manual login required")
            );
            ensure!(index < a.route.len(), "Invalid login stage");
            if index + 1 < a.route.len() || a.exclusive_target {
                a.reserve(index)?;
            }
            lock(&a.stage).index = index;
            a.notify("stage", "", None)?;
            Ok(a.route[index].username.clone())
        })
        .unwrap_or_else(|_| Ok(String::new()))
}

pub(super) fn retained(index: usize) -> Result<Option<Session>> {
    CURRENT
        .try_with(|a| {
            let stage = lock(&a.stage);
            if let Some(s) = stage.sessions.get(index) {
                ensure!(!s.is_closed(), Expired);
                Ok(Some(s.clone()))
            } else {
                Ok(None)
            }
        })
        .unwrap_or(Ok(None))
}

pub(crate) fn authenticated(session: Option<Session>) -> Result<()> {
    CURRENT
        .try_with(|a| {
            let index = {
                let mut stage = lock(&a.stage);
                if let Some(session) = session {
                    stage.sessions.push(session);
                }
                stage.index
            };
            let mut entries = lock(&a.registry.0);
            let path = &a.route[..=index];
            if entries
                .accounts
                .get(path)
                .is_some_and(|owner| owner.0 == a.connection && owner.1 == a.id)
            {
                entries.accounts.remove(path);
            }
            drop(entries);
            a.notify("released", "", None)
        })
        .unwrap_or(Ok(()))
}
