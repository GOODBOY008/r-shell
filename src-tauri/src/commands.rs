use crate::connection_manager::ConnectionManager;
use crate::cpu_stats::{parse_cpu_stats, CpuCoreGroup, CpuCoreUsage};
use crate::ftp_client::FtpConfig;
use crate::os_detect::{self, OsInfo};
use crate::os_keypath::resolve_private_key_path;
use crate::proxy::ProxyRequest;
use crate::sftp_client::{FileEntry, FileEntryType, SftpConfig};
use crate::sftp_transfer;
use crate::ssh::auth_prompt;
use crate::ssh::login::{self, Origin, Policy};
use crate::ssh::passphrase_store::{PassphraseAttempt, PassphraseStore, SavedKeyPassphrase};
use crate::ssh::{
    AuthMethod, HostKeyChanged, HostKeyPolicy, SshConfig, TunnelConfig,
    DEFAULT_COMMAND_TIMEOUT_SECS,
};
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{Emitter, Manager, State};
use tauri_plugin_fs::FsExt;
use tauri_plugin_updater::UpdaterExt;
use tokio_util::sync::CancellationToken;

#[derive(Clone, Default, Serialize, Deserialize)]
pub struct IdentityRequest {
    #[serde(default)]
    login_origin: Origin,
    #[serde(default)]
    saved_connection_id: Option<String>,
    #[serde(default)]
    login_revision: Option<String>,
    #[serde(default)]
    reuse_only: bool,
    #[serde(default)]
    login_policy: Option<Policy>,
    #[serde(default)]
    tunnel_login_policy: Option<Policy>,
    #[serde(default)]
    sealed_secrets: std::collections::BTreeMap<String, String>,
    #[serde(default)]
    resume_id: Option<String>,
    pub identity_files: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub managed_key_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tunnel_managed_key_id: Option<String>,
    #[serde(skip)]
    vault: Option<Result<crate::managed_keys::Vault, String>>,
    pub identity_agent: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub prefer_agent_rsa_sha512: bool,
    #[serde(default)]
    pub identities_only: bool,
    #[serde(default)]
    pub attempt_id: String,
    #[serde(default)]
    pub auth_responses: Vec<crate::ssh::auto_auth::AuthReply>,
    #[serde(skip)]
    passphrases: Option<PassphraseAttempt>,
}
impl std::fmt::Debug for IdentityRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("IdentityRequest").finish_non_exhaustive()
    }
}

fn build_auth(
    method: &str,
    password: Option<String>,
    key_path: Option<String>,
    passphrase: Option<String>,
    identity: &IdentityRequest,
    endpoint: String,
) -> Result<AuthMethod, String> {
    if let Some(id) = &identity.managed_key_id {
        if method != "publickey" {
            return Err("MANAGED_KEY_AUTH_METHOD".into());
        }
        let vault = identity.vault.clone().ok_or("MANAGED_KEY_STORAGE")??;
        // Check availability before transport reuse, including dashboard leases.
        let revision = vault.revision_for_key(id)?;
        let reply = identity
            .auth_responses
            .iter()
            .rev()
            .find(|reply| {
                reply.endpoint == endpoint
                    && reply.attempt_id.as_ref() == Some(&identity.attempt_id)
                    && reply.managed_key_id.as_ref() == Some(id)
                    && reply.key_digest.as_ref() == Some(id)
            })
            .cloned();
        return Ok(AuthMethod::ManagedKey {
            id: id.clone(),
            revision,
            runtime: Some(crate::managed_keys::ManagedAuth::new(
                vault,
                identity.attempt_id.clone(),
                endpoint,
                reply,
                identity.passphrases.clone(),
            )),
        });
    }
    match method {
        "password" => Ok(AuthMethod::Password {
            password: password.ok_or("Password required")?,
        }),
        "publickey" => {
            let key_path = resolve_private_key_path(key_path.as_deref())?;
            if identity.attempt_id.is_empty() {
                return Ok(AuthMethod::PublicKey {
                    key_path,
                    passphrase,
                });
            }
            let files = if key_path.is_empty() {
                crate::os_keypath::default_key_candidates()
            } else {
                vec![key_path]
            };
            let mut replies = Vec::new();
            if let Some(passphrase) = passphrase {
                for file in &files {
                    replies.push(crate::ssh::auto_auth::AuthReply {
                        endpoint: endpoint.clone(),
                        key_path: file.clone(),
                        passphrase: Some(passphrase.clone()),
                        ..Default::default()
                    });
                }
            }
            replies.extend(
                identity
                    .auth_responses
                    .iter()
                    .filter(|r| r.endpoint == endpoint)
                    .cloned(),
            );
            Ok(AuthMethod::AutoKey {
                options: crate::ssh::auto_auth::AutoKeyOptions {
                    identity_files: Some(files),
                    identity_agent: Some("none".into()),
                    prefer_agent_rsa_sha512: false,
                    identities_only: true,
                    attempt_id: identity.attempt_id.clone(),
                    endpoint,
                    replies,
                    passphrases: identity.passphrases.clone(),
                },
            })
        }
        "auto" => Ok(AuthMethod::AutoKey {
            options: crate::ssh::auto_auth::AutoKeyOptions {
                identity_files: identity.identity_files.clone(),
                identity_agent: identity.identity_agent.clone(),
                prefer_agent_rsa_sha512: identity.prefer_agent_rsa_sha512,
                identities_only: identity.identities_only,
                attempt_id: identity.attempt_id.clone(),
                endpoint,
                replies: identity.auth_responses.clone(),
                passphrases: identity.passphrases.clone(),
            },
        }),
        // Never offer a retained password when the profile explicitly
        // selects server-driven prompts. Password + MFA starts in Password.
        "keyboard-interactive" => Ok(AuthMethod::KeyboardInteractive),
        _ => Err("Invalid SSH auth method".into()),
    }
}

pub(crate) fn build_jump_chain(
    hops: &[crate::ssh_config::SshEndpoint],
    identity: &IdentityRequest,
) -> Result<Option<TunnelConfig>, String> {
    if hops.len() > crate::ssh_config::MAX_JUMPS {
        return Err("ProxyJump exceeds 8 hops".into());
    }
    let mut chain = None;
    for (index, hop) in hops.iter().enumerate() {
        // The gateway resolves later hops. SSH direct-tcpip carries no family
        // selector, so reject a reordered or hand-edited route before dialing.
        if index > 0 && hop.address_family.is_some() {
            return Err("Only the first SSH jump host can specify an address family".into());
        }
        if hop.host.trim().is_empty() || hop.username.trim().is_empty() || hop.port == 0 {
            return Err(format!(
                "Jump host {} requires a host, username and valid port",
                index + 1
            ));
        }
        let hop_identity = IdentityRequest {
            managed_key_id: hop.managed_key_id.clone(),
            identity_files: hop.identity_files.clone(),
            identity_agent: hop.identity_agent.clone(),
            prefer_agent_rsa_sha512: hop.prefer_agent_rsa_sha512,
            identities_only: hop.identities_only,
            ..identity.clone()
        };
        let auth_method = build_auth(
            &hop.auth_method,
            hop.password.clone(),
            hop.private_key_path.clone(),
            hop.passphrase.clone(),
            &hop_identity,
            format!(
                "jump {} {}@{}:{}",
                index + 1,
                hop.username,
                hop.host,
                hop.port
            ),
        )?;
        chain = Some(TunnelConfig {
            host: hop.host.clone(),
            port: hop.port,
            username: hop.username.clone(),
            auth_method,
            via: chain.map(Box::new),
            options: Some(crate::ssh::JumpConnectionOptions {
                address_family: hop.address_family,
                require_known_host_key: hop.require_known_host_key,
                connect_timeout: hop.connect_timeout,
                compression: hop.compression,
                keepalive_interval: if hop.keep_alive && hop.keep_alive_interval > 0 {
                    Some(hop.keep_alive_interval)
                } else {
                    None
                },
                keepalive_max: Some(hop.server_alive_count_max),
            }),
        });
    }
    Ok(chain)
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ConnectRequest {
    #[serde(flatten)]
    pub identity: IdentityRequest,
    pub jump_hosts: Option<Vec<crate::ssh_config::SshEndpoint>>,
    pub connection_id: String,
    /// Dashboard-only opt-in; normal terminal logins retain their own transport.
    #[serde(default)]
    pub reuse_existing: bool,
    /// Only foreground attempts with a listening window may ask questions.
    #[serde(default)]
    pub allow_interaction: bool,
    #[serde(default)]
    pub terminal_only: bool,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth_method: String,
    pub password: Option<String>,
    pub key_path: Option<String>,
    pub passphrase: Option<String>,
    /// "strict" (default), "accept-new" (after the user confirmed a changed
    /// key) or "off" (Host Key Verification switched off in Settings).
    pub host_key_policy: Option<String>,
    #[serde(default)]
    pub require_known_host_key: bool,
    /// With "accept-new": the endpoint (target or jump host) whose changed
    /// key the user confirmed. Missing means the target.
    pub accept_new_for: Option<AcceptNewFor>,
    /// TCP/SSH handshake timeout in seconds — from the Settings "Connection
    /// Timeout" slider. `None` keeps the backend default (3 s).
    pub connect_timeout: Option<u64>,
    /// Advanced SSH options — `Option` so legacy callers that omit them keep
    /// the previous defaults (compression on, keepalive 60 s / 3).
    pub compression: Option<bool>,
    pub keepalive_enabled: Option<bool>,
    pub keepalive_interval: Option<u64>,
    pub keepalive_max: Option<u32>,
    /// Proxy options — ignored when `proxy_type` is "none" or missing.
    #[serde(flatten)]
    pub proxy: ProxyRequest,
    /// SSH tunnel (jump host) options — ignored when `tunnel_enabled` is
    /// false/missing. Legacy callers that omit them connect directly.
    pub tunnel_enabled: Option<bool>,
    pub tunnel_host: Option<String>,
    pub tunnel_port: Option<u16>,
    pub tunnel_username: Option<String>,
    pub tunnel_auth_method: Option<String>,
    pub tunnel_password: Option<String>,
    pub tunnel_key_path: Option<String>,
    pub tunnel_passphrase: Option<String>,
    /// Optional X11 forwarding config. Omitted by older frontends (serde default).
    #[serde(default)]
    pub x11: Option<crate::x11::X11Config>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct MemoryStats {
    pub total: u64,
    pub used: u64,
    pub free: u64,
    pub available: u64,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct DiskStats {
    pub total: String,
    pub used: String,
    pub available: String,
    pub use_percent: f64,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct SystemStats {
    pub cpu_percent: f64,
    pub cpu_logical_count: Option<usize>,
    pub cpu_cores: Vec<CpuCoreUsage>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub cpu_core_groups: Vec<CpuCoreGroup>,
    pub memory: MemoryStats,
    pub swap: MemoryStats,
    pub disk: DiskStats,
    pub uptime: String,
    pub load_average: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct CommandResponse {
    pub success: bool,
    pub output: Option<String>,
    pub error: Option<String>,
}

/// `ssh_connect` result. Same shape as `CommandResponse` plus the details
/// of a refused host key, so the UI can offer to trust the new key.
#[derive(Debug, Default, Serialize)]
pub struct SshConnectResponse {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub busy_connection_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub busy_attempt_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub busy_hop_index: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resume_id: Option<String>,
    pub needs_reconnect: bool,
    pub credential_error: bool,
    pub authentication_started: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub credential_field: Option<String>,
    pub success: bool,
    pub output: Option<String>,
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host_key_changed: Option<HostKeyChanged>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auth_required: Option<crate::ssh::auto_auth::AuthRequired>,
    pub passphrase_save_failed: bool,
    pub cancelled: bool,
    pub needs_input: bool,
}

// Keep the UI handle at the command boundary. Authentication state also lives in
// pooled SSH transports and is used by the standalone Windows test binary.
async fn save_connection_passphrases(
    app: &tauri::AppHandle,
    passphrases: PassphraseAttempt,
) -> bool {
    let outcome = passphrases.save().await;
    if outcome.managed_keys_changed {
        let _ = app.emit("managed-keys-changed", ());
    }
    !outcome.failed
}

/// Endpoint named by an "accept-new" request: the host whose changed key the
/// user confirmed in the "host key changed" dialog.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AcceptNewFor {
    pub host: String,
    pub port: u16,
}

fn parse_host_key_policy(value: Option<&str>, accept_new_for: AcceptNewFor) -> HostKeyPolicy {
    match value {
        Some("off") => HostKeyPolicy::Off,
        Some("accept-new") => HostKeyPolicy::AcceptNew {
            host: accept_new_for.host,
            port: accept_new_for.port,
        },
        _ => HostKeyPolicy::Strict,
    }
}

#[tauri::command]
pub async fn preview_ssh_config_import(
    path: Option<String>,
) -> Result<crate::ssh_config::ImportPreview, crate::ssh_config::Reason> {
    tauri::async_runtime::spawn_blocking(move || crate::ssh_config::preview(path))
        .await
        .map_err(|e| crate::ssh_config::Reason::PreviewFailed {
            detail: e.to_string(),
        })?
}

fn manual_route(
    identity: &IdentityRequest,
    menu: bool,
    hops: Option<&[crate::ssh_config::SshEndpoint]>,
    tunnel: Option<bool>,
) -> bool {
    identity.login_policy.map_or(menu, |p| p == Policy::Manual)
        || hops.map_or_else(
            || tunnel == Some(true) && identity.tunnel_login_policy == Some(Policy::Manual),
            |hops| hops.iter().any(|h| h.login_policy == Some(Policy::Manual)),
        )
}

impl ConnectRequest {
    /// Resolve storage values only after identifying the effective fields.
    /// Never reinterpret a typed password based on its shape.
    fn open_saved(&mut self, open: impl Fn(&str) -> Result<String, String>) -> Result<(), String> {
        let mut stored = std::mem::take(&mut self.identity.sealed_secrets);
        let mut read = |field: &str, value: &mut Option<String>| -> Result<(), String> {
            if let Some(sealed) = stored.remove(field) {
                if value.is_some() {
                    return Err(field.into());
                }
                *value = Some(open(&sealed).map_err(|_| field.to_owned())?);
            }
            Ok(())
        };
        match self.auth_method.as_str() {
            "password" => read("password", &mut self.password)?,
            "publickey" if self.identity.managed_key_id.is_none() => {
                read("passphrase", &mut self.passphrase)?
            }
            _ => {}
        }
        let tunneled = self
            .jump_hosts
            .as_ref()
            .map_or(self.tunnel_enabled == Some(true), |h| !h.is_empty());
        if !tunneled && matches!(self.proxy.proxy_type.as_deref(), Some("http" | "socks5")) {
            read("proxyPassword", &mut self.proxy.proxy_password)?;
        }
        if let Some(hops) = &mut self.jump_hosts {
            for (i, hop) in hops.iter_mut().enumerate() {
                match hop.auth_method.as_str() {
                    "password" => read(&format!("password.{i}"), &mut hop.password)?,
                    "publickey" if hop.managed_key_id.is_none() => {
                        read(&format!("passphrase.{i}"), &mut hop.passphrase)?
                    }
                    _ => {}
                }
            }
        } else if tunneled {
            match self.tunnel_auth_method.as_deref().unwrap_or("password") {
                "password" => read("tunnelPassword", &mut self.tunnel_password)?,
                "publickey" if self.identity.tunnel_managed_key_id.is_none() => {
                    read("tunnelPassphrase", &mut self.tunnel_passphrase)?
                }
                _ => {}
            }
        }
        if !stored.is_empty() {
            return Err("unknown".into());
        }
        Ok(())
    }
}

#[tauri::command]
pub async fn ssh_connect(
    app: tauri::AppHandle,
    mut request: ConnectRequest,
    webview: tauri::Webview,
    on_progress: Option<tauri::ipc::JavaScriptChannelId>,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<SshConnectResponse, String> {
    let passphrases = PassphraseAttempt::for_app(&app);
    request.identity.vault = Some(crate::managed_keys::Vault::for_app(&app));
    request.identity.passphrases = Some(passphrases.clone());
    if webview.label() != "main" {
        return Err("SSH login requires the main window".into());
    }
    let background = request.identity.login_origin != Origin::User
        || !request.allow_interaction
        || on_progress.is_none()
        || request.reuse_existing;
    let manual = request.identity.reuse_only
        || manual_route(
            &request.identity,
            request.terminal_only,
            request.jump_hosts.as_deref(),
            request.tunnel_enabled,
        );
    let progress: Option<login::Progress> = on_progress.filter(|_| !background).map(|id| {
        let channel: tauri::ipc::Channel<serde_json::Value> = id.channel_on(webview);
        Arc::new(move |value| {
            channel.send(value)?;
            Ok(())
        }) as login::Progress
    });
    let interactive = request.auth_method == "keyboard-interactive"
        || request.jump_hosts.as_deref().map_or_else(
            || {
                request.tunnel_enabled == Some(true)
                    && request.tunnel_auth_method.as_deref() == Some("keyboard-interactive")
            },
            |hops| {
                hops.iter()
                    .any(|hop| hop.auth_method == "keyboard-interactive")
            },
        );
    if background && (manual || interactive) && !request.reuse_existing {
        return Ok(SshConnectResponse {
            needs_input: true,
            ..Default::default()
        });
    }
    let preflight = state
        .logins
        .prepare(&request.connection_id, &request.identity.attempt_id)
        .map_err(|error| error.to_string())?;
    if let Err(field) = request.open_saved(|sealed| {
        let key = master_key(dev_master_key_path(&app)?.as_deref())?;
        open_with_key(&key, sealed, b"")
    }) {
        return Ok(SshConnectResponse {
            credential_error: true,
            credential_field: Some(field),
            ..Default::default()
        });
    }
    // SSH approval and key unlock now belong to a live decision only.
    request.identity.auth_responses.clear();
    if request.host_key_policy.as_deref() == Some("accept-new") {
        request.host_key_policy = None;
    }
    let attempt_id = request.identity.attempt_id.clone();
    let resume_id = request.identity.resume_id.clone();
    let tunnel = build_tunnel(&request)?;
    let proxy = if tunnel.is_some() {
        None
    } else {
        request.proxy.to_config()?
    };

    // Keepalive defaults match the connection dialog UI: enabled at 60 s / 3.
    let keepalive_enabled = request.keepalive_enabled.unwrap_or(true);
    let keepalive_interval = if keepalive_enabled {
        Some(request.keepalive_interval.unwrap_or(60))
    } else {
        None
    };
    let keepalive_max = if keepalive_enabled {
        Some(request.keepalive_max.unwrap_or(3))
    } else {
        None
    };

    let auth_method = build_auth(
        &request.auth_method,
        request.password,
        request.key_path,
        request.passphrase,
        &request.identity,
        format!(
            "target {}@{}:{}",
            request.username, request.host, request.port
        ),
    )?;

    let host_key_policy = parse_host_key_policy(
        request.host_key_policy.as_deref(),
        request.accept_new_for.unwrap_or(AcceptNewFor {
            host: request.host.clone(),
            port: request.port,
        }),
    );
    let config = SshConfig {
        host: request.host,
        port: request.port,
        username: request.username,
        auth_method,
        compression: request.compression.unwrap_or(true),
        keepalive_interval,
        keepalive_max,
        proxy,
        tunnel,
        host_key_policy,
        require_known_host_key: request.require_known_host_key,
        connect_timeout: request.connect_timeout.unwrap_or(3),
        x11: request.x11,
        terminal_only: request.terminal_only,
    };

    let key = if progress.is_some() && config.tunnel.is_some() {
        Some(config.reuse_key().map_err(|e| e.to_string())?)
    } else {
        None
    };
    let login = state
        .logins
        .begin(
            &request.connection_id,
            &attempt_id,
            login::Route::ssh(&config, manual).profile(
                request.identity.saved_connection_id.as_deref(),
                request.identity.login_revision.as_deref(),
            ),
            progress,
            background,
            key,
        )
        .map_err(|e| e.to_string())?;
    if preflight.cancelled() {
        return Ok(SshConnectResponse {
            cancelled: true,
            ..Default::default()
        });
    }
    let connected = match login.resume(resume_id.as_deref()) {
        Err(e) => Err(e),
        Ok(()) => {
            login
                .run(state.create_ssh_connection(
                    request.connection_id.clone(),
                    config,
                    request.reuse_existing,
                    login.sink(),
                ))
                .await
        }
    };
    match connected {
        Ok(_) => Ok(SshConnectResponse {
            success: true,
            output: Some(format!("Connected: {}", request.connection_id)),
            error: None,
            host_key_changed: None,
            auth_required: None,
            cancelled: false,
            needs_input: false,
            passphrase_save_failed: !save_connection_passphrases(&app, passphrases).await,
            ..Default::default()
        }),
        Err(e) => Ok(SshConnectResponse {
            success: false,
            output: None,
            error: Some(format!("{e:#}")),
            host_key_changed: e.downcast_ref::<HostKeyChanged>().cloned(),
            auth_required: e
                .downcast_ref::<crate::ssh::auto_auth::AuthRequired>()
                .cloned(),
            cancelled: login.cancelled() || e.is::<auth_prompt::Cancelled>(),
            needs_input: e.is::<auth_prompt::NeedsInput>(),
            busy_connection_id: e.downcast_ref::<login::Busy>().map(|b| b.0.clone()),
            busy_attempt_id: e.downcast_ref::<login::Busy>().map(|b| b.1.clone()),
            busy_hop_index: e.downcast_ref::<login::Busy>().map(|b| b.2),
            authentication_started: login.authentication_started(),
            needs_reconnect: e.is::<login::Expired>() || login.has_lost_upstream(),
            resume_id: if e.is::<auth_prompt::Cancelled>()
                || e.is::<login::Busy>()
                || e.is::<login::Expired>()
            {
                None
            } else {
                login.park()
            },
            ..Default::default()
        }),
    }
}

/// A webview can only answer a still-open decision from the same attempt.
#[tauri::command]
pub fn ssh_auth_respond(
    state: State<'_, Arc<ConnectionManager>>,
    id: String,
    connection_id: String,
    attempt_id: String,
    responses: Vec<String>,
    cancelled: bool,
) -> bool {
    state.logins.respond(
        &connection_id,
        &attempt_id,
        &id,
        (!cancelled).then_some(responses),
    )
}

#[tauri::command]
pub fn ssh_login_snapshot(
    state: State<'_, Arc<ConnectionManager>>,
    connection_id: String,
    attempt_id: String,
) -> Option<serde_json::Value> {
    state.logins.snapshot(&connection_id, &attempt_id)
}

#[tauri::command]
pub fn ssh_invalidate_login_policy(
    state: State<'_, Arc<ConnectionManager>>,
    saved_connection_id: String,
    revision: String,
) {
    state.logins.invalidate(&saved_connection_id, &revision);
}

/// Map the tunnel request fields into a `TunnelConfig` (SSH jump host), or
/// `None` when the tunnel is disabled.
fn build_tunnel(request: &ConnectRequest) -> Result<Option<TunnelConfig>, String> {
    if let Some(hops) = &request.jump_hosts {
        return build_jump_chain(hops, &request.identity);
    }
    build_tunnel_config(
        request.tunnel_enabled,
        request.tunnel_host.clone(),
        request.tunnel_port,
        request.tunnel_username.clone(),
        request.tunnel_auth_method.clone(),
        request.tunnel_password.clone(),
        request.tunnel_key_path.clone(),
        request.tunnel_passphrase.clone(),
        &request.identity,
    )
}

/// Shared tunnel-config builder, used by both the SSH and SFTP commands.
///
/// Keeps legacy tunnel fields independent of the target and of ProxyJump identities.
#[allow(clippy::too_many_arguments)]
fn build_tunnel_config(
    enabled: Option<bool>,
    host: Option<String>,
    port: Option<u16>,
    username: Option<String>,
    auth_method: Option<String>,
    password: Option<String>,
    key_path: Option<String>,
    passphrase: Option<String>,
    identity: &IdentityRequest,
) -> Result<Option<TunnelConfig>, String> {
    match enabled {
        Some(true) => {
            let host = host
                .filter(|h| !h.trim().is_empty())
                .ok_or("SSH tunnel host is required")?;
            let username = username
                .filter(|u| !u.trim().is_empty())
                .ok_or("SSH tunnel username is required")?;
            let method = auth_method.as_deref().unwrap_or("password");
            if !matches!(method, "publickey" | "password" | "keyboard-interactive") {
                return Err(format!("Invalid SSH tunnel auth method: {method:?}"));
            }
            if method == "publickey"
                && key_path.is_none()
                && identity.tunnel_managed_key_id.is_none()
            {
                return Err("SSH tunnel key path required".into());
            }
            let hop_identity = IdentityRequest {
                managed_key_id: identity.tunnel_managed_key_id.clone(),
                ..identity.clone()
            };
            // Legacy tunnel callers without a UI attempt keep deferred path lookup.
            let auth_method = if method == "publickey"
                && hop_identity.managed_key_id.is_none()
                && identity.attempt_id.is_empty()
            {
                AuthMethod::PublicKey {
                    key_path: key_path.unwrap_or_default(),
                    passphrase,
                }
            } else {
                build_auth(
                    method,
                    Some(password.unwrap_or_default()),
                    key_path,
                    passphrase,
                    &hop_identity,
                    format!("jump 1 {username}@{host}:{}", port.unwrap_or(22)),
                )?
            };
            Ok(Some(TunnelConfig {
                via: None,
                options: None,
                host,
                port: port.unwrap_or(22),
                username,
                auth_method,
            }))
        }
        _ => Ok(None),
    }
}

#[tauri::command(rename_all = "snake_case")]
pub async fn ssh_cancel_connect(
    connection_id: String,
    attempt_id: Option<String>,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<CommandResponse, String> {
    let cancelled = match attempt_id {
        Some(id) => state.logins.cancel(&connection_id, &id),
        None => state.cancel_pending_connection(&connection_id).await,
    };
    if cancelled {
        Ok(CommandResponse {
            success: true,
            output: Some("Connection cancelled".to_string()),
            error: None,
        })
    } else {
        Ok(CommandResponse {
            success: false,
            output: None,
            error: Some("No pending connection to cancel".to_string()),
        })
    }
}

#[tauri::command(rename_all = "snake_case")]
pub async fn ssh_disconnect(
    connection_id: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<CommandResponse, String> {
    match state.close_connection(&connection_id).await {
        Ok(_) => Ok(CommandResponse {
            success: true,
            output: Some("Disconnected".to_string()),
            error: None,
        }),
        Err(e) => Ok(CommandResponse {
            success: false,
            output: None,
            error: Some(e.to_string()),
        }),
    }
}

/// Per-subsystem health snapshot for a connection's terminal pipeline
/// (SSH alive / PTY attached / generation / detached). Used by the frontend
/// to reconcile tab status so "Connected" can't outlive a dead PTY.
#[tauri::command]
pub async fn get_session_health(
    connection_id: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<crate::connection_manager::SessionHealth, String> {
    Ok(state.session_health(&connection_id).await)
}

/// List connection IDs that currently have a detached (background) session.
#[tauri::command]
pub async fn list_detached_sessions(
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<Vec<String>, String> {
    Ok(state.list_detached_sessions().await)
}

/// Check whether a connection currently has a detached session.
#[tauri::command(rename_all = "snake_case")]
pub async fn has_detached_session(
    connection_id: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<bool, String> {
    Ok(state.has_detached_session(&connection_id).await)
}

/// Terminate a detached background session (PTY + SSH connection).
#[tauri::command(rename_all = "snake_case")]
pub async fn close_detached_session(
    connection_id: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<CommandResponse, String> {
    match state.close_detached_session(&connection_id).await {
        Ok(_) => Ok(CommandResponse {
            success: true,
            output: Some("Detached session closed".to_string()),
            error: None,
        }),
        Err(e) => Ok(CommandResponse {
            success: false,
            output: None,
            error: Some(e.to_string()),
        }),
    }
}

#[tauri::command]
pub async fn ssh_execute_command(
    connection_id: String,
    command: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<CommandResponse, String> {
    let connection = state
        .get_connection(&connection_id)
        .await
        .ok_or("Connection not found")?;

    let client = connection.read().await;

    // Transform interactive commands to batch mode
    let transformed_command = transform_interactive_command(&command);

    match client.execute_command(&transformed_command).await {
        Ok(output) => Ok(CommandResponse {
            success: true,
            output: Some(output),
            error: None,
        }),
        Err(e) => {
            // Check if it's an interactive command that failed
            let error_msg = if is_interactive_command(&command) {
                format!("{}\n\nNote: Interactive commands like '{}' may not work in this terminal. Try using batch mode alternatives.",
                    e,
                    get_command_name(&command))
            } else {
                e.to_string()
            };

            Ok(CommandResponse {
                success: false,
                output: None,
                error: Some(error_msg),
            })
        }
    }
}

#[tauri::command]
pub async fn run_monitor_command(
    connection_id: String,
    run_id: String,
    command: String,
    timeout_ms: u64,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<crate::ssh::monitor::MonitorResult, String> {
    if command.trim().is_empty()
        || command.len() > 64 * 1024
        || run_id.is_empty()
        || run_id.len() > 128
        || !(1000..=60000).contains(&timeout_ms)
    {
        return Err("Invalid monitor command parameters".into());
    }
    let (client, job) = state.start_monitor_job(&connection_id, &run_id).await?;
    Ok(crate::ssh::monitor::execute(client, job, &command, timeout_ms).await)
}

#[tauri::command]
pub async fn cancel_monitor_command(
    connection_id: String,
    run_id: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<(), String> {
    if run_id.is_empty() || run_id.len() > 128 {
        return Err("Invalid monitor run id".into());
    }
    state.monitor_jobs.cancel(&connection_id, &run_id);
    Ok(())
}

// Helper function to transform interactive commands to batch mode
fn transform_interactive_command(command: &str) -> String {
    let cmd = command.trim();

    // Handle 'top' - convert to batch mode with 1 iteration
    if cmd == "top" || cmd.starts_with("top ") {
        return format!("{} -bn1", cmd);
    }

    // Handle 'htop' - suggest alternative
    if cmd == "htop" || cmd.starts_with("htop ") {
        return "top -bn1".to_string();
    }

    // Return original command if no transformation needed
    command.to_string()
}

// Helper function to check if a command is interactive
fn is_interactive_command(command: &str) -> bool {
    let cmd_name = get_command_name(command);
    matches!(
        cmd_name.as_str(),
        "top"
            | "htop"
            | "vim"
            | "vi"
            | "nano"
            | "emacs"
            | "less"
            | "more"
            | "man"
            | "tmux"
            | "screen"
    )
}

// Helper function to extract command name
fn get_command_name(command: &str) -> String {
    command.split_whitespace().next().unwrap_or("").to_string()
}

/// Get or detect OS info for a connection (cached after first call).
///
/// Concurrent callers for the same connection share a single in-flight
/// detection via `OnceCell`; only the first caller runs `detect_os`.
async fn get_os_info(
    connection_id: &str,
    client: &crate::ssh::SshClient,
    state: &Arc<ConnectionManager>,
) -> OsInfo {
    state
        .os_info_cache()
        .get_or_init(connection_id, || async {
            let info = os_detect::detect_os(client).await;
            tracing::info!(
                "Detected OS for {}: {} ({})",
                connection_id,
                info.pretty_name,
                info.id
            );
            info
        })
        .await
}

#[tauri::command]
pub async fn get_system_stats(
    connection_id: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<SystemStats, String> {
    let connection = state
        .get_connection(&connection_id)
        .await
        .ok_or("Connection not found")?;

    let client = connection.read().await;

    // Detect OS for distro-aware commands
    let os_info = get_os_info(&connection_id, &client, state.inner()).await;

    // Aggregate and logical-CPU usage share the same sampling window/request.
    let cpu_cmd = os_info.cpu_cmd();
    let cpu_output = client
        .execute_command(cpu_cmd)
        .await
        .map_err(|error| format!("Failed to sample CPU usage: {error}"))?;
    let cpu = parse_cpu_stats(&cpu_output);
    let cpu_percent = cpu
        .percent
        .ok_or_else(|| "CPU usage unavailable".to_string())?;

    // Memory stats (in MB)
    let mem_cmd = os_info.memory_cmd();
    let mem_output = client.execute_command(mem_cmd).await.unwrap_or_default();
    let mem_parts: Vec<&str> = mem_output.split_whitespace().collect();
    let memory = MemoryStats {
        total: mem_parts.first().and_then(|s| s.parse().ok()).unwrap_or(0),
        used: mem_parts.get(1).and_then(|s| s.parse().ok()).unwrap_or(0),
        free: mem_parts.get(2).and_then(|s| s.parse().ok()).unwrap_or(0),
        available: mem_parts.get(3).and_then(|s| s.parse().ok()).unwrap_or(0),
    };

    // Swap stats (in MB)
    let swap_cmd = os_info.swap_cmd();
    let swap_output = client.execute_command(swap_cmd).await.unwrap_or_default();
    let swap_parts: Vec<&str> = swap_output.split_whitespace().collect();
    let swap = MemoryStats {
        total: swap_parts.first().and_then(|s| s.parse().ok()).unwrap_or(0),
        used: swap_parts.get(1).and_then(|s| s.parse().ok()).unwrap_or(0),
        free: swap_parts.get(2).and_then(|s| s.parse().ok()).unwrap_or(0),
        available: 0, // Swap doesn't have 'available' concept
    };

    // Disk stats for root filesystem
    let disk_cmd = os_info.disk_cmd();
    let disk_output = client.execute_command(disk_cmd).await.unwrap_or_default();
    let disk_parts: Vec<&str> = disk_output.split_whitespace().collect();
    let disk = DiskStats {
        total: disk_parts.first().unwrap_or(&"0").to_string(),
        used: disk_parts.get(1).unwrap_or(&"0").to_string(),
        available: disk_parts.get(2).unwrap_or(&"0").to_string(),
        use_percent: disk_parts
            .get(3)
            .and_then(|s| s.trim_end_matches('%').parse().ok())
            .unwrap_or(0.0),
    };

    // Uptime
    let uptime_cmd = os_info.uptime_cmd();
    let uptime = client
        .execute_command(uptime_cmd)
        .await
        .unwrap_or_else(|_| "Unknown".to_string())
        .trim()
        .to_string();

    // Load average
    let load_cmd = os_info.load_average_cmd();
    let load_average = client
        .execute_command(load_cmd)
        .await
        .ok()
        .map(|s| s.trim().to_string());

    Ok(SystemStats {
        cpu_percent,
        cpu_logical_count: cpu.logical_count,
        cpu_cores: cpu.cores,
        cpu_core_groups: cpu.core_groups,
        memory,
        swap,
        disk,
        uptime,
        load_average,
    })
}

#[tauri::command]
pub async fn list_files(
    connection_id: String,
    path: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<Vec<FileEntry>, String> {
    let connection = state
        .get_connection(&connection_id)
        .await
        .ok_or("Connection not found")?;

    let client = connection.read().await;
    let os_info = get_os_info(&connection_id, &client, state.inner()).await;
    let command = os_info.list_files_cmd(&path);

    let output = client
        .execute_command(&command)
        .await
        .map_err(|e| e.to_string())?;

    // Parse the `ls -l` output on the backend so the frontend never has to
    // guess the column layout. Supports GNU `--time-style=long-iso` (used when
    // GNU coreutils are detected) and the BusyBox/BSD default layout, plus
    // ACL/SELinux/no-group variants. See `ls_parser` for details.
    let entries = output
        .lines()
        .filter_map(crate::ls_parser::parse_ls_long_line)
        .collect::<Vec<_>>();

    Ok(entries)
}

/// Resolve the session user's home directory on the remote host.
///
/// The file browser used to hard-code `/home`, which is wrong for any host
/// whose user home lives elsewhere (macOS, BSD, `/root`, containers). SFTP's
/// `canonicalize(".")` resolves the server-side default directory without
/// assuming a shell, so it is the primary source for SFTP/SSH. An SSH
/// connection falls back to `$HOME` when the server has no SFTP subsystem.
#[tauri::command]
pub async fn get_remote_home_dir(
    connection_id: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<String, String> {
    let connection_type = state.get_connection_type(&connection_id).await;

    match connection_type.as_deref() {
        Some("SFTP") => {
            let sftp_map = state.get_sftp_connection().await;
            let connections = sftp_map.read().await;
            let client = connections
                .get(&connection_id)
                .ok_or("SFTP connection not found")?;
            let sftp = client.sftp_session().map_err(|e| e.to_string())?;
            let path = sftp.canonicalize(".").await.map_err(|e| e.to_string())?;
            Ok(path)
        }
        // FTP has no per-user home concept in this client; stay at the root.
        Some("FTP") => Ok("/".to_string()),
        None | Some("SSH") => {
            let connection = state
                .get_connection(&connection_id)
                .await
                .ok_or("Connection not found")?;
            let client = connection.read().await;

            // Prefer the SFTP default directory: it is shell-independent and
            // matches what an `sftp` client lands on.
            if let Ok(sftp) = client.open_sftp_session().await {
                if let Ok(path) = sftp.canonicalize(".").await {
                    if path.starts_with('/') {
                        return Ok(path);
                    }
                }
            }

            // No SFTP subsystem — fall back to the login shell's $HOME.
            let output = client
                .execute_command(r#"printf '%s' "$HOME""#)
                .await
                .map_err(|e| e.to_string())?;
            let home = output.trim();
            if home.starts_with('/') {
                Ok(home.to_string())
            } else {
                Err("Unable to resolve remote home directory".to_string())
            }
        }
        Some(other) => Err(format!("Unsupported protocol: {}", other)),
    }
}

#[derive(Debug, Serialize, Deserialize)]
pub struct FileTransferRequest {
    pub connection_id: String,
    pub local_path: String,
    pub remote_path: String,
    pub data: Option<Vec<u8>>, // For upload: file contents
}

#[derive(Debug, Serialize)]
pub struct FileTransferResponse {
    pub success: bool,
    pub bytes_transferred: Option<u64>,
    pub data: Option<Vec<u8>>, // For download: file contents
    pub error: Option<String>,
}

/// @deprecated Use `download_remote_file` instead. Kept for backward compatibility.
#[tauri::command]
pub async fn sftp_download_file(
    request: FileTransferRequest,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<FileTransferResponse, String> {
    let connection = state
        .get_connection(&request.connection_id)
        .await
        .ok_or("Connection not found")?;

    let client = connection.read().await;

    // If local_path is empty, download to memory (for browser download)
    if request.local_path.is_empty() {
        match client.download_file_to_memory(&request.remote_path).await {
            Ok(data) => {
                let bytes = data.len() as u64;
                Ok(FileTransferResponse {
                    success: true,
                    bytes_transferred: Some(bytes),
                    data: Some(data),
                    error: None,
                })
            }
            Err(e) => Ok(FileTransferResponse {
                success: false,
                bytes_transferred: None,
                data: None,
                error: Some(e.to_string()),
            }),
        }
    } else {
        // Download to local file
        match client
            .download_file(&request.remote_path, &request.local_path)
            .await
        {
            Ok(bytes) => Ok(FileTransferResponse {
                success: true,
                bytes_transferred: Some(bytes),
                data: None,
                error: None,
            }),
            Err(e) => Ok(FileTransferResponse {
                success: false,
                bytes_transferred: None,
                data: None,
                error: Some(e.to_string()),
            }),
        }
    }
}

/// @deprecated Use `upload_remote_file` instead. Kept for backward compatibility.
#[tauri::command]
pub async fn sftp_upload_file(
    request: FileTransferRequest,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<FileTransferResponse, String> {
    let connection = state
        .get_connection(&request.connection_id)
        .await
        .ok_or("Connection not found")?;

    let client = connection.read().await;

    // If data is provided, write directly; otherwise read from local_path
    let result = if let Some(data) = &request.data {
        client
            .upload_file_from_bytes(data, &request.remote_path)
            .await
    } else {
        client
            .upload_file(&request.local_path, &request.remote_path)
            .await
    };

    match result {
        Ok(bytes) => Ok(FileTransferResponse {
            success: true,
            bytes_transferred: Some(bytes),
            data: None,
            error: None,
        }),
        Err(e) => Ok(FileTransferResponse {
            success: false,
            bytes_transferred: None,
            data: None,
            error: Some(e.to_string()),
        }),
    }
}

// File operation commands

/// Grant the fs plugin access to one local file.
///
/// The app's capability no longer allows the whole disk to the webview, so
/// every local file the frontend touches has to be granted explicitly. The
/// frontend calls this right after the user picked a file in a native
/// dialog.
///
/// This is defence in depth, not a trust boundary: the path arrives from the
/// webview, so a script running in the main window could ask for any path it
/// likes. Opening the dialog from Rust and returning the picked path is the
/// follow-up that would bind the grant to a real user gesture.
#[tauri::command]
pub async fn authorize_local_file(path: String, app: tauri::AppHandle) -> Result<(), String> {
    let path = std::path::PathBuf::from(path);
    // The fs plugin resolves symlinks before it checks the scope, so the
    // granted path has to be canonical as well: a literal pattern for
    // `/tmp/report.json` never matches the resolved `/private/tmp/...` on
    // macOS, and the grant would silently do nothing.
    let resolved = canonicalize_for_scope(&path);
    app.fs_scope()
        .allow_file(&resolved)
        .map_err(|e| format!("Failed to authorize '{}': {}", resolved.display(), e))
}

/// Canonicalize a path the way the fs plugin compares it.
///
/// An existing file is resolved directly. A path that does not exist yet (an
/// export target) is resolved through its parent directory so the file name
/// is preserved.
fn canonicalize_for_scope(path: &std::path::Path) -> std::path::PathBuf {
    if let Ok(canonical) = path.canonicalize() {
        return canonical;
    }
    if let (Some(parent), Some(name)) = (path.parent(), path.file_name()) {
        if let Ok(canonical_parent) = parent.canonicalize() {
            return canonical_parent.join(name);
        }
    }
    path.to_path_buf()
}

/// Deadline for user-initiated reads that legitimately take minutes: a grep
/// over a large log tree, a `du` across log sources, opening a big text file
/// in the editor. Monitoring polls keep the shorter default via
/// `SshClient::execute_command`.
const LONG_COMMAND_TIMEOUT: Duration = Duration::from_secs(300);

/// Deadline for streaming `file_size` bytes through the base64 preview:
/// floored at the default command timeout, then budgeted at 256 KB/s (2 Mbps)
/// with a 1.5× margin. A 20 MB image (~27 MB of base64) gets 159 s (integer
/// division of the 160 s budget) instead of dying at the 60 s default the
/// review flagged.
fn base64_transfer_deadline(file_size: u64) -> Duration {
    const MIN_BYTES_PER_SEC: u64 = 256 * 1024;
    let payload = file_size.saturating_mul(4) / 3; // base64 expands by 4/3
    let secs = payload.saturating_mul(3) / (MIN_BYTES_PER_SEC * 2);
    Duration::from_secs(secs.max(DEFAULT_COMMAND_TIMEOUT_SECS))
}

/// Validate the arguments of `kill_process` before they reach the shell.
/// Only a numeric pid and a small whitelist of signals are accepted; both
/// values are interpolated into `kill -SIG PID` and were previously passed
/// through unvalidated.
fn validate_kill_args(pid: &str, signal: Option<&str>) -> Result<(u32, &'static str), String> {
    let pid: u32 = pid
        .trim()
        .parse()
        .map_err(|_| format!("Invalid process id '{}'", pid))?;
    let sig = match signal.unwrap_or("15") {
        "2" => "2",
        "9" => "9",
        "15" => "15",
        other => {
            return Err(format!(
                "Unsupported signal '{}'. Use 2 (INT), 9 (KILL) or 15 (TERM).",
                other
            ))
        }
    };
    Ok((pid, sig))
}

#[tauri::command]
pub async fn create_directory(
    connection_id: String,
    path: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<bool, String> {
    let connection = state
        .get_connection(&connection_id)
        .await
        .ok_or("Connection not found")?;

    let client = connection.read().await;
    let command = exact_remote_path_command("mkdir -p", &path);

    match client.execute_command(&command).await {
        Ok(_) => Ok(true),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
pub async fn delete_file(
    connection_id: String,
    path: String,
    is_directory: bool,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<bool, String> {
    let connection = state
        .get_connection(&connection_id)
        .await
        .ok_or("Connection not found")?;

    let client = connection.read().await;
    let operation = if is_directory { "rm -rf" } else { "rm -f" };
    let command = exact_remote_path_command(operation, &path);

    match client.execute_command(&command).await {
        Ok(_) => Ok(true),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
pub async fn rename_file(
    connection_id: String,
    old_path: String,
    new_path: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<bool, String> {
    let connection = state
        .get_connection(&connection_id)
        .await
        .ok_or("Connection not found")?;

    let client = connection.read().await;
    let command = exact_remote_file_command("mv", &old_path, &new_path);

    match client.execute_command(&command).await {
        Ok(_) => Ok(true),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
pub async fn create_file(
    connection_id: String,
    path: String,
    content: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<bool, String> {
    if crate::remote_editor::write_file(&state, &connection_id, &path, content.as_bytes())
        .await
        .map_err(|error| error.to_string())?
    {
        return Ok(true);
    }
    let connection = state
        .get_connection(&connection_id)
        .await
        .ok_or("Connection not found")?;

    let client = connection.read().await;

    // Upload the content as bytes
    match client
        .upload_file_from_bytes(content.as_bytes(), &path)
        .await
    {
        Ok(_) => Ok(true),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
pub async fn read_file_content(
    connection_id: String,
    path: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<String, String> {
    if let Some(bytes) = crate::remote_editor::read_file(&state, &connection_id, &path)
        .await
        .map_err(|error| error.to_string())?
    {
        return crate::remote_editor::decode_text(bytes).map_err(|error| error.to_string());
    }
    let connection = state
        .get_connection(&connection_id)
        .await
        .ok_or("Connection not found")?;

    let client = connection.read().await;
    let command = exact_remote_path_command("cat", &path);

    // The editor opens arbitrary text files; a large one streams for a while
    // and must not die at the 60 s monitoring deadline.
    match client
        .execute_command_with_timeout(&command, LONG_COMMAND_TIMEOUT)
        .await
    {
        Ok(output) => Ok(output),
        Err(e) => Err(e.to_string()),
    }
}

/// Response for `read_remote_file_base64`.
#[derive(Debug, Serialize, Deserialize)]
pub struct Base64FileResponse {
    pub data: String,
    pub size: u64,
    pub mime_type: String,
}

/// Read a remote file and return its content as base64 with an inferred MIME type.
/// Used for image previews in the embedded file viewer. Refuses files > 20 MB.
#[tauri::command]
pub async fn read_remote_file_base64(
    connection_id: String,
    path: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<Base64FileResponse, String> {
    if let Some(bytes) = crate::remote_editor::read_file(&state, &connection_id, &path)
        .await
        .map_err(|error| error.to_string())?
    {
        return Ok(Base64FileResponse {
            size: bytes.len() as u64,
            data: BASE64.encode(&bytes),
            mime_type: editor_mime_type(&path).to_string(),
        });
    }
    let connection = state
        .get_connection(&connection_id)
        .await
        .ok_or("Connection not found")?;

    let client = connection.read().await;

    // Refuse very large files to avoid memory / performance issues
    let size_cmd = remote_file_size_command(&path);
    let size_str = client
        .execute_command(&size_cmd)
        .await
        .unwrap_or_default()
        .trim()
        .to_string();
    let file_size: u64 = size_str.parse().unwrap_or(0);
    if file_size > 20 * 1024 * 1024 {
        return Err(format!(
            "File too large for preview ({} MB). Download it first to open with your local application.",
            file_size / (1024 * 1024)
        ));
    }

    // Read raw bytes via `cat` then base64-encode on the remote side.
    let b64_cmd = remote_base64_command(&path);
    let b64_data = client
        .execute_command_with_timeout(&b64_cmd, base64_transfer_deadline(file_size))
        .await
        .map_err(|e| e.to_string())?;

    Ok(Base64FileResponse {
        data: b64_data.trim().to_string(),
        size: file_size,
        mime_type: editor_mime_type(&path).to_string(),
    })
}

fn editor_mime_type(path: &str) -> &'static str {
    let ext = path.rsplit('.').next().unwrap_or("").to_lowercase();
    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "bmp" => "image/bmp",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "ico" => "image/x-icon",
        "tiff" | "tif" => "image/tiff",
        "avif" => "image/avif",
        _ => "application/octet-stream",
    }
}

#[tauri::command]
pub async fn copy_file(
    connection_id: String,
    source_path: String,
    dest_path: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<bool, String> {
    let connection = state
        .get_connection(&connection_id)
        .await
        .ok_or("Connection not found")?;

    let client = connection.read().await;
    copy_remote_path(&client, &source_path, &dest_path).await?;
    Ok(true)
}

async fn copy_remote_path(
    client: &crate::ssh::SshClient,
    source_path: &str,
    dest_path: &str,
) -> Result<(), String> {
    let command = exact_remote_file_command("cp -R", source_path, dest_path);
    client
        .execute_command(&command)
        .await
        .map(|_| ())
        .map_err(|error| error.to_string())
}

fn exact_remote_file_command(operation: &str, source_path: &str, dest_path: &str) -> String {
    crate::ssh::remote_shell::sh_with_args(
        &format!(
            r#"if [ -d "$2" ]; then printf "Destination is an existing directory: %s\n" "$2" >&2; exit 1; fi; exec {operation} -- "$1" "$2""#
        ),
        &[source_path, dest_path],
    )
}

/// `<operation> -- <path>` run by sh, so the login shell never parses the path.
/// Fish reads `\'` inside single quotes as a literal quote, which let a file
/// name containing `\'` end the old `'\''` quoting early and run the rest.
fn exact_remote_path_command(operation: &str, path: &str) -> String {
    crate::ssh::remote_shell::sh_with_args(&format!(r#"{operation} -- "$1""#), &[path])
}

fn remote_file_size_command(path: &str) -> String {
    crate::ssh::remote_shell::sh_with_args(
        r#"stat -c %s -- "$1" 2>/dev/null || stat -f %z -- "$1""#,
        &[path],
    )
}

/// `base64 -w0` (GNU) disables line wrapping; on macOS `base64` wraps by
/// default, so we pipe through `tr -d "\n"` as a portable fallback.
fn remote_base64_command(path: &str) -> String {
    crate::ssh::remote_shell::sh_with_args(
        r#"base64 -w0 -- "$1" 2>/dev/null || base64 -- "$1" | tr -d "\n""#,
        &[path],
    )
}

fn log_sizes_command(paths: &[&str]) -> String {
    crate::ssh::remote_shell::sh_with_args(r#"du -h -- "$@" 2>/dev/null"#, paths)
}

fn read_log_command(source_type: &str, path: &str, lines: u32) -> String {
    let script = match source_type {
        "journal" => format!(r#"journalctl -u "$1" -n {lines} --no-pager 2>/dev/null"#),
        "docker" => format!(r#"docker logs --tail {lines} "$1" 2>&1"#),
        _ => format!(r#"tail -n {lines} -- "$1" 2>/dev/null"#),
    };
    crate::ssh::remote_shell::sh_with_args(&script, &[path])
}

fn search_log_command(
    source_type: &str,
    path: &str,
    pattern: &str,
    is_regex: bool,
    limit: u32,
) -> String {
    let grep = if is_regex {
        "grep -nE -i"
    } else {
        "grep -nF -i"
    };
    let script = match source_type {
        "journal" => format!(
            r#"journalctl -u "$1" --no-pager 2>/dev/null | {grep} -- "$2" | tail -n {limit}"#
        ),
        "docker" => format!(r#"docker logs "$1" 2>&1 | {grep} -- "$2" | tail -n {limit}"#),
        _ => format!(r#"{grep} -- "$2" "$1" 2>/dev/null | tail -n {limit}"#),
    };
    crate::ssh::remote_shell::sh_with_args(&script, &[path, pattern])
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ProcessInfo {
    pub pid: String,
    pub user: String,
    pub cpu: String,
    pub mem: String,
    pub command: String,
}

pub(crate) fn parse_process_output(output: &str) -> Vec<ProcessInfo> {
    output
        .lines()
        .filter_map(|line| {
            let parts: Vec<&str> = line.split_whitespace().collect();
            if parts.len() < 5 || parts[1].parse::<u32>().ok()? == 0 {
                return None;
            }
            let cpu = parts[2].parse::<f64>().ok()?;
            let mem = parts[3].parse::<f64>().ok()?;
            if !cpu.is_finite() || cpu < 0.0 || !mem.is_finite() || mem < 0.0 {
                return None;
            }
            Some(ProcessInfo {
                user: parts[0].to_string(),
                pid: parts[1].to_string(),
                cpu: parts[2].to_string(),
                mem: parts[3].to_string(),
                command: parts[4..].join(" "),
            })
        })
        .collect()
}

#[cfg(test)]
mod process_output_tests {
    use super::parse_process_output;

    #[test]
    fn preserves_first_process_and_commands_with_arguments() {
        let processes = parse_process_output(
            "root 1 0.0 0.1 /sbin/init\nuser 42 125.5 3.2 /usr/bin/worker --name two words\n",
        );
        assert_eq!(processes.len(), 2);
        assert_eq!(processes[0].pid, "1");
        assert_eq!(processes[0].command, "/sbin/init");
        assert_eq!(processes[1].cpu, "125.5");
        assert_eq!(processes[1].command, "/usr/bin/worker --name two words");
    }

    #[test]
    fn parses_macos_and_normalized_busybox_rows() {
        let processes = parse_process_output(
            "  aiden 321  4.5  0.7 /Applications/My App.app/Contents/MacOS/app\n\
             testuser 36 0.0 0.1 sshd: testuser@pts/0\n",
        );
        assert_eq!(processes.len(), 2);
        assert_eq!(processes[0].user, "aiden");
        assert_eq!(processes[0].mem, "0.7");
        assert_eq!(processes[1].pid, "36");
        assert_eq!(processes[1].command, "sshd: testuser@pts/0");
    }

    #[test]
    fn ignores_headers_malformed_ids_and_non_finite_percentages() {
        let processes = parse_process_output(
            "USER PID CPU MEM COMMAND\n\
             root bad 0.0 0.0 invalid-pid\n\
             root 12oops 0.0 0.0 partial-pid\n\
             root 0 0.0 0.0 invalid-pid\n\
             root 12 NaN 0.0 invalid-cpu\n\
             root 13 0.0 inf invalid-memory\n\
             root 14 -1.0 0.0 negative-cpu\n\
             root 15 0.0 -1.0 negative-memory\n\
             root 16 0.0 0.0\n\
             root 17 1.0 2.0 valid\n",
        );
        assert_eq!(processes.len(), 1);
        assert_eq!(processes[0].pid, "17");
    }
}

#[derive(Debug, Serialize)]
pub struct ProcessListResponse {
    pub success: bool,
    pub processes: Option<Vec<ProcessInfo>>,
    pub error: Option<String>,
}

#[tauri::command]
pub async fn get_processes(
    connection_id: String,
    sort_by: Option<String>,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<ProcessListResponse, String> {
    let connection = state
        .get_connection(&connection_id)
        .await
        .ok_or("Connection not found")?;

    let client = connection.read().await;

    // Use OS-aware process listing command
    let os_info = get_os_info(&connection_id, &client, state.inner()).await;
    let sort_option = match sort_by.as_deref() {
        Some("mem") => "mem",
        _ => "cpu",
    };
    let command = os_info.process_cmd(sort_option);

    match client.execute_command(&command).await {
        Ok(output) => {
            let processes = parse_process_output(&output);

            Ok(ProcessListResponse {
                success: true,
                processes: Some(processes),
                error: None,
            })
        }
        Err(e) => Ok(ProcessListResponse {
            success: false,
            processes: None,
            error: Some(e.to_string()),
        }),
    }
}

#[tauri::command]
pub async fn kill_process(
    connection_id: String,
    pid: String,
    signal: Option<String>,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<CommandResponse, String> {
    let connection = state
        .get_connection(&connection_id)
        .await
        .ok_or("Connection not found")?;

    let client = connection.read().await;

    // Default to SIGTERM (15), can also use SIGINT (2) or SIGKILL (9).
    let (pid, sig) = validate_kill_args(&pid, signal.as_deref())?;
    let command = format!("kill -{} {}", sig, pid);

    match client.execute_command(&command).await {
        Ok(output) => Ok(CommandResponse {
            success: true,
            output: Some(output),
            error: None,
        }),
        Err(e) => Ok(CommandResponse {
            success: false,
            output: None,
            error: Some(e.to_string()),
        }),
    }
}

#[tauri::command]
pub async fn list_connections(
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<Vec<String>, String> {
    Ok(state.list_connections().await)
}

#[tauri::command]
pub async fn tail_log(
    connection_id: String,
    log_path: String,
    lines: Option<u32>,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<CommandResponse, String> {
    let connection = state
        .get_connection(&connection_id)
        .await
        .ok_or("Connection not found")?;

    let client = connection.read().await;

    let line_count = lines.unwrap_or(50);
    let command = exact_remote_path_command(&format!("tail -n {line_count}"), &log_path);

    match client.execute_command(&command).await {
        Ok(output) => Ok(CommandResponse {
            success: true,
            output: Some(output),
            error: None,
        }),
        Err(e) => Ok(CommandResponse {
            success: false,
            output: None,
            error: Some(e.to_string()),
        }),
    }
}

#[tauri::command]
pub async fn list_log_files(
    connection_id: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<CommandResponse, String> {
    let connection = state
        .get_connection(&connection_id)
        .await
        .ok_or("Connection not found")?;

    let client = connection.read().await;

    // Common log directories
    let command = "find /var/log -type f -name '*.log' 2>/dev/null | head -50";

    match client.execute_command(command).await {
        Ok(output) => Ok(CommandResponse {
            success: true,
            output: Some(output),
            error: None,
        }),
        Err(e) => Ok(CommandResponse {
            success: false,
            output: None,
            error: Some(e.to_string()),
        }),
    }
}

// ── Enhanced Log Monitor Commands ──

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct LogSource {
    pub id: String,
    pub name: String,
    pub source_type: String, // "file" | "journal" | "docker"
    pub path: String,
    pub category: String, // "system" | "auth" | "kernel" | "service" | "container" | "application" | ...
    pub size_human: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct LogSourcesResponse {
    pub success: bool,
    pub sources: Vec<LogSource>,
    pub error: Option<String>,
}

fn categorize_log_file(name: &str) -> String {
    let lower = name.to_lowercase();
    if lower.contains("auth") || lower.contains("secure") || lower.contains("faillog") {
        "auth".into()
    } else if lower.contains("kern") || lower.contains("dmesg") {
        "kernel".into()
    } else if lower.contains("syslog") || lower.contains("messages") || lower.contains("boot") {
        "system".into()
    } else if lower.contains("cron") {
        "cron".into()
    } else if lower.contains("mail") {
        "mail".into()
    } else if lower.contains("dpkg") || lower.contains("yum") || lower.contains("apt") {
        "package".into()
    } else if lower.contains("nginx") || lower.contains("apache") || lower.contains("httpd") {
        "web".into()
    } else {
        "application".into()
    }
}

// BSD and GNU find both support -exec; test -r checks access as the SSH user.
const LOG_DISCOVERY_COMMAND: &str = concat!(
    "find /var/log -maxdepth 3 -type f \\( ",
    "-name '*.log' -o -name '*.log.*' -o ",
    "-name 'syslog' -o -name 'syslog.*' -o ",
    "-name 'messages' -o -name 'messages.*' -o ",
    "-name 'auth.log' -o -name 'auth.log.*' -o ",
    "-name 'secure' -o -name 'secure.*' -o ",
    "-name 'kern.log' -o -name 'daemon.log' -o ",
    "-name 'dmesg' -o -name 'mail.log' -o ",
    "-name 'cron' -o -name 'cron.log' -o ",
    "-name 'boot.log' -o -name 'dpkg.log' -o ",
    "-name 'yum.log' -o -name 'alternatives.log' ",
    "\\) -exec test -r {} \\; -print 2>/dev/null | head -80"
);

#[cfg(all(test, unix))]
mod log_discovery_command_tests {
    use super::LOG_DISCOVERY_COMMAND;
    use std::{fs, os::unix::fs::PermissionsExt, process::Command};

    #[test]
    fn discovers_only_matching_files_readable_by_the_current_user() {
        let dir = tempfile::tempdir().unwrap();
        let private = dir.path().join("private.log");
        fs::write(&private, "").unwrap();
        fs::set_permissions(&private, fs::Permissions::from_mode(0o000)).unwrap();
        fs::write(dir.path().join("with spaces.log"), "").unwrap();
        fs::write(dir.path().join("other.txt"), "").unwrap();

        let output = Command::new("sh")
            .args(["-c", &LOG_DISCOVERY_COMMAND.replacen("/var/log", ".", 1)])
            .current_dir(dir.path())
            .output()
            .unwrap();
        assert!(output.status.success());
        let stdout = String::from_utf8(output.stdout).unwrap();
        let paths: Vec<_> = stdout.lines().collect();
        assert!(paths.contains(&"./with spaces.log"));
        assert!(!paths.contains(&"./other.txt"));
        // A privileged account can legitimately read a mode-000 file.
        assert_eq!(
            paths.contains(&"./private.log"),
            fs::File::open(private).is_ok()
        );
    }
}

#[tauri::command]
pub async fn discover_log_sources(
    connection_id: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<LogSourcesResponse, String> {
    let connection = state
        .get_connection(&connection_id)
        .await
        .ok_or("Connection not found")?;
    let client = connection.read().await;

    let mut sources: Vec<LogSource> = Vec::new();

    // 1. Discover readable log files in /var/log.
    if let Ok(output) = client
        .execute_command_with_timeout(LOG_DISCOVERY_COMMAND, LONG_COMMAND_TIMEOUT)
        .await
    {
        for path in output
            .lines()
            .map(str::trim)
            .filter(|path| !path.is_empty())
        {
            let name = path.rsplit('/').next().unwrap_or(path).to_string();
            let category = categorize_log_file(&name);
            sources.push(LogSource {
                id: format!("file:{}", path),
                name,
                source_type: "file".into(),
                path: path.to_string(),
                category,
                size_human: None,
            });
        }
    }

    // Get file sizes using du -h
    if !sources.is_empty() {
        let file_paths: Vec<&str> = sources
            .iter()
            .filter(|s| s.source_type == "file")
            .map(|s| s.path.as_str())
            .collect();

        if !file_paths.is_empty() {
            let size_cmd = log_sizes_command(&file_paths);
            if let Ok(output) = client.execute_command(&size_cmd).await {
                for line in output.lines() {
                    let parts: Vec<&str> = line.trim().split('\t').collect();
                    if parts.len() >= 2 {
                        let size = parts[0].trim();
                        let path = parts[1].trim();
                        if let Some(src) = sources.iter_mut().find(|s| s.path == path) {
                            src.size_human = Some(size.to_string());
                        }
                    }
                }
            }
        }
    }

    // 2. Discover journalctl services
    let journal_cmd = "systemctl list-units --type=service --state=running --no-pager --no-legend 2>/dev/null | awk '{print $1}' | head -30";
    if let Ok(output) = client.execute_command(journal_cmd).await {
        for line in output.lines() {
            let unit = line.trim().to_string();
            if unit.is_empty() || unit.starts_with("UNIT") {
                continue;
            }
            let name = unit.strip_suffix(".service").unwrap_or(&unit).to_string();
            sources.push(LogSource {
                id: format!("journal:{}", unit),
                name,
                source_type: "journal".into(),
                path: unit,
                category: "service".to_string(),
                size_human: None,
            });
        }
    }

    // 3. Discover docker containers
    let docker_cmd = r#"docker ps --format '{{.Names}}\t{{.Status}}' 2>/dev/null | head -20"#;
    if let Ok(output) = client.execute_command(docker_cmd).await {
        if !output.contains("command not found") && !output.contains("Cannot connect") {
            for line in output.lines() {
                let parts: Vec<&str> = line.trim().splitn(2, '\t').collect();
                if parts.is_empty() || parts[0].is_empty() {
                    continue;
                }
                let container = parts[0].to_string();
                let status = parts.get(1).map(|s| s.to_string());
                sources.push(LogSource {
                    id: format!("docker:{}", container),
                    name: container.clone(),
                    source_type: "docker".into(),
                    path: container,
                    category: "container".to_string(),
                    size_human: status,
                });
            }
        }
    }

    // Sort: files first (by category), then journals, then docker
    sources.sort_by(|a, b| {
        let type_order = |t: &str| match t {
            "file" => 0,
            "journal" => 1,
            "docker" => 2,
            _ => 3,
        };
        type_order(&a.source_type)
            .cmp(&type_order(&b.source_type))
            .then(a.category.cmp(&b.category))
            .then(a.name.cmp(&b.name))
    });

    Ok(LogSourcesResponse {
        success: true,
        sources,
        error: None,
    })
}

#[tauri::command]
pub async fn read_log(
    connection_id: String,
    source_type: String, // "file" | "journal" | "docker" | "custom"
    path: String,
    lines: Option<u32>,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<CommandResponse, String> {
    let connection = state
        .get_connection(&connection_id)
        .await
        .ok_or("Connection not found")?;
    let client = connection.read().await;

    let line_count = lines.unwrap_or(200);

    let cmd = read_log_command(&source_type, &path, line_count);

    match client
        .execute_command_with_timeout(&cmd, LONG_COMMAND_TIMEOUT)
        .await
    {
        Ok(output) => Ok(CommandResponse {
            success: true,
            output: Some(output),
            error: None,
        }),
        Err(e) => Ok(CommandResponse {
            success: false,
            output: None,
            error: Some(e.to_string()),
        }),
    }
}

#[tauri::command]
pub async fn search_log(
    connection_id: String,
    source_type: String,
    path: String,
    pattern: String,
    is_regex: Option<bool>,
    max_results: Option<u32>,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<CommandResponse, String> {
    let connection = state
        .get_connection(&connection_id)
        .await
        .ok_or("Connection not found")?;
    let client = connection.read().await;

    let limit = max_results.unwrap_or(500);
    let cmd = search_log_command(
        &source_type,
        &path,
        &pattern,
        is_regex.unwrap_or(false),
        limit,
    );

    // A grep over a multi-GB log legitimately runs past the 60 s monitoring
    // deadline — this is the path the review flagged as a regression.
    match client
        .execute_command_with_timeout(&cmd, LONG_COMMAND_TIMEOUT)
        .await
    {
        Ok(output) => Ok(CommandResponse {
            success: true,
            output: Some(output),
            error: None,
        }),
        Err(e) => Ok(CommandResponse {
            success: false,
            output: None,
            error: Some(e.to_string()),
        }),
    }
}

// Network interface statistics
#[derive(Debug, serde::Serialize, serde::Deserialize)]
pub struct NetworkInterface {
    pub name: String,
    pub rx_bytes: u64,
    pub tx_bytes: u64,
    pub rx_packets: u64,
    pub tx_packets: u64,
}

#[derive(Debug, serde::Serialize)]
pub struct NetworkStatsResponse {
    pub success: bool,
    pub interfaces: Vec<NetworkInterface>,
    pub error: Option<String>,
}

#[tauri::command]
pub async fn get_network_stats(
    connection_id: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<NetworkStatsResponse, String> {
    let connection = state
        .get_connection(&connection_id)
        .await
        .ok_or("Connection not found")?;

    let client = connection.read().await;

    // Use OS-aware network stats command
    let os_info = get_os_info(&connection_id, &client, state.inner()).await;
    let command = os_info.network_stats_cmd();

    match client.execute_command(command).await {
        Ok(output) => {
            let mut interfaces = Vec::new();

            for line in output.lines() {
                if line.trim().is_empty() {
                    continue;
                }

                let parts: Vec<&str> = line.split(',').collect();
                if parts.len() == 5 {
                    if let (Ok(rx_bytes), Ok(tx_bytes), Ok(rx_packets), Ok(tx_packets)) = (
                        parts[1].parse::<u64>(),
                        parts[2].parse::<u64>(),
                        parts[3].parse::<u64>(),
                        parts[4].parse::<u64>(),
                    ) {
                        interfaces.push(NetworkInterface {
                            name: parts[0].to_string(),
                            rx_bytes,
                            tx_bytes,
                            rx_packets,
                            tx_packets,
                        });
                    }
                }
            }

            Ok(NetworkStatsResponse {
                success: true,
                interfaces,
                error: None,
            })
        }
        Err(e) => Ok(NetworkStatsResponse {
            success: false,
            interfaces: Vec::new(),
            error: Some(e.to_string()),
        }),
    }
}

// Active network connections
#[derive(Debug, serde::Serialize, serde::Deserialize)]
pub struct NetworkConnection {
    pub protocol: String,
    pub local_address: String,
    pub remote_address: String,
    pub state: String,
    pub pid_program: String,
}

#[derive(Debug, serde::Serialize)]
pub struct ConnectionsResponse {
    pub success: bool,
    pub connections: Vec<NetworkConnection>,
    pub error: Option<String>,
}

/// States `netstat` prints in the column between the peer address and the
/// PID/program.
///
/// `has_ss == false` covers two different hosts: Linux without iproute2
/// (BusyBox netstat) and BSD/macOS. They spell the same states differently,
/// so both families are listed. On macOS the current command string
/// (`os_detect.rs`) is itself rejected by netstat, so these BSD entries are
/// defensive: they keep the parser correct for the output shape rather than
/// for the host.
const NETSTAT_STATES: &[&str] = &[
    // Linux (procps-ng, BusyBox)
    "ESTABLISHED",
    "SYN_SENT",
    "SYN_RECV",
    "FIN_WAIT1",
    "FIN_WAIT2",
    "TIME_WAIT",
    "CLOSE",
    "CLOSE_WAIT",
    "LAST_ACK",
    "LISTEN",
    "CLOSING",
    // BSD / macOS
    "SYN_RCVD",
    "FIN_WAIT_1",
    "FIN_WAIT_2",
    "CLOSED",
];

/// Parse the output of `ss -tunp` or `netstat -tunp` into connection rows.
///
/// The two tools share neither column order nor column count:
///
/// - `ss`:      `Netid State Recv-Q Send-Q Local Peer [Process]`
/// - `netstat`: `Proto Recv-Q Send-Q Local Foreign [State] [PID/Program]`
///
/// An `ss` row is six tokens without the Process column and seven or more
/// with it (a process name may itself contain spaces). A `netstat` row is
/// five tokens on BSD UDP (no state, no PID), six on BSD TCP (state, no PID)
/// and seven or more on Linux (state + PID/program). Rows shorter than the
/// minimum for their branch are truncated output, not connections: every
/// access goes through `get()`, so a short row is skipped instead of indexed.
fn parse_active_connections(output: &str, is_ss: bool) -> Vec<NetworkConnection> {
    output
        .lines()
        .filter_map(|line| {
            let parts: Vec<&str> = line.split_whitespace().collect();
            let proto = *parts.first()?;
            // The commands strip their headers, but tolerate them anyway in
            // case a remote shell echoes extra context. `Proto/ID` is macOS.
            if proto == "Netid" || proto == "Proto" || proto == "Proto/ID" || proto == "Active" {
                return None;
            }

            if is_ss {
                // Local and peer are columns 4 and 5; anything after them is
                // the Process column.
                let local = parts.get(4)?;
                let peer = parts.get(5)?;
                Some(NetworkConnection {
                    protocol: proto.to_string(),
                    local_address: (*local).to_string(),
                    remote_address: (*peer).to_string(),
                    state: parts.get(1).copied().unwrap_or("").to_string(),
                    pid_program: parts.get(6..).map(|p| p.join(" ")).unwrap_or_default(),
                })
            } else {
                let local = parts.get(3)?;
                let peer = parts.get(4)?;
                // The token after the peer is the state on TCP rows and, on
                // rows that print no state (BSD UDP), nothing at all or the
                // PID/program. Only treat it as a state when it looks like
                // one.
                let state = parts
                    .get(5)
                    .copied()
                    .filter(|token| NETSTAT_STATES.contains(token));
                let pid_start = if state.is_some() { 6 } else { 5 };
                Some(NetworkConnection {
                    protocol: proto.to_string(),
                    local_address: (*local).to_string(),
                    remote_address: (*peer).to_string(),
                    state: state.unwrap_or_default().to_string(),
                    pid_program: parts
                        .get(pid_start..)
                        .map(|p| p.join(" "))
                        .unwrap_or_default(),
                })
            }
        })
        .collect()
}

#[tauri::command]
pub async fn get_active_connections(
    connection_id: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<ConnectionsResponse, String> {
    let connection = state
        .get_connection(&connection_id)
        .await
        .ok_or("Connection not found")?;

    let client = connection.read().await;

    // Use OS-aware command (ss on modern systems, netstat on older ones)
    let os_info = get_os_info(&connection_id, &client, state.inner()).await;
    let command = os_info.active_connections_cmd();

    match client.execute_command(command).await {
        Ok(output) => {
            let connections = parse_active_connections(&output, os_info.has_ss);

            Ok(ConnectionsResponse {
                success: true,
                connections,
                error: None,
            })
        }
        Err(e) => Ok(ConnectionsResponse {
            success: false,
            connections: Vec::new(),
            error: Some(e.to_string()),
        }),
    }
}

// Network bandwidth monitoring (real-time)
#[derive(Debug, serde::Serialize, serde::Deserialize)]
pub struct NetworkBandwidth {
    pub interface: String,
    pub rx_bytes_per_sec: f64,
    pub tx_bytes_per_sec: f64,
}

#[derive(Debug, serde::Serialize)]
pub struct BandwidthResponse {
    pub success: bool,
    pub bandwidth: Vec<NetworkBandwidth>,
    pub error: Option<String>,
}

#[tauri::command]
pub async fn get_network_bandwidth(
    connection_id: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<BandwidthResponse, String> {
    let connection = state
        .get_connection(&connection_id)
        .await
        .ok_or("Connection not found")?;

    let client = connection.read().await;

    // Use OS-aware bandwidth sampling command
    let os_info = get_os_info(&connection_id, &client, state.inner()).await;
    let command = os_info.network_bandwidth_cmd();

    match client.execute_command(command).await {
        Ok(output) => {
            let mut bandwidth = Vec::new();

            // The command already diffs its two samples and emits a flat
            // `interface,rx_per_sec,tx_per_sec` list, so there is nothing to
            // pair up here. It used to emit both snapshots and match them by
            // splitting the line count in half, which made this parser depend
            // on the command emitting exactly two well-formed blocks in order.
            for line in output.lines() {
                let line = line.trim();
                if line.is_empty() {
                    continue;
                }
                let parts: Vec<&str> = line.split(',').collect();
                if parts.len() != 3 {
                    continue;
                }
                if let (Ok(rx), Ok(tx)) = (parts[1].parse::<f64>(), parts[2].parse::<f64>()) {
                    bandwidth.push(NetworkBandwidth {
                        interface: parts[0].to_string(),
                        rx_bytes_per_sec: rx,
                        tx_bytes_per_sec: tx,
                    });
                }
            }

            Ok(BandwidthResponse {
                success: true,
                bandwidth,
                error: None,
            })
        }
        Err(e) => Ok(BandwidthResponse {
            success: false,
            bandwidth: Vec::new(),
            error: Some(e.to_string()),
        }),
    }
}

// Network latency monitoring (SSH connection latency)
#[derive(Debug, serde::Serialize)]
pub struct LatencyResponse {
    pub success: bool,
    pub latency_ms: Option<f64>,
    pub error: Option<String>,
}

#[tauri::command]
pub async fn get_network_latency(
    connection_id: String,
    _target: Option<String>,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<LatencyResponse, String> {
    let connection = state
        .get_connection(&connection_id)
        .await
        .ok_or("Connection not found")?;

    let client = connection.read().await;

    // Measure SSH connection latency by timing a simple command execution
    // This gives us the round-trip time between client and remote server
    let start = std::time::Instant::now();

    // Execute a lightweight command (echo) to measure latency
    match client.execute_command("echo ping").await {
        Ok(output) => {
            let duration = start.elapsed();
            let latency_ms = duration.as_secs_f64() * 1000.0;

            // Verify the command executed successfully
            if output.trim() == "ping" {
                Ok(LatencyResponse {
                    success: true,
                    latency_ms: Some(latency_ms),
                    error: None,
                })
            } else {
                Ok(LatencyResponse {
                    success: false,
                    latency_ms: None,
                    error: Some("Command verification failed".to_string()),
                })
            }
        }
        Err(e) => Ok(LatencyResponse {
            success: false,
            latency_ms: None,
            error: Some(format!("SSH connection error: {}", e)),
        }),
    }
}

// Disk usage details
#[derive(Debug, serde::Serialize, serde::Deserialize)]
pub struct DiskInfo {
    pub filesystem: String,
    pub path: String,
    pub total: String,
    pub used: String,
    pub available: String,
    pub usage: u32,
}

#[derive(Debug, serde::Serialize)]
pub struct DiskUsageResponse {
    pub success: bool,
    pub disks: Vec<DiskInfo>,
    pub error: Option<String>,
}

#[tauri::command]
pub async fn get_disk_usage(
    connection_id: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<DiskUsageResponse, String> {
    let connection = state
        .get_connection(&connection_id)
        .await
        .ok_or("Connection not found")?;

    let client = connection.read().await;

    // Use OS-aware disk usage command
    let os_info = get_os_info(&connection_id, &client, state.inner()).await;
    let command = os_info.disk_usage_cmd();

    match client.execute_command(command).await {
        Ok(output) => {
            let mut disks = Vec::new();

            for line in output.lines() {
                if line.trim().is_empty() {
                    continue;
                }

                // Parse format: filesystem|mountpoint|size|used|avail|use%
                let parts: Vec<&str> = line.split('|').collect();
                if parts.len() == 6 {
                    // Parse usage percentage (remove % sign)
                    let usage_str = parts[5].trim_end_matches('%');
                    let usage = usage_str.parse::<u32>().unwrap_or(0);

                    disks.push(DiskInfo {
                        filesystem: parts[0].to_string(),
                        path: parts[1].to_string(),
                        total: parts[2].to_string(),
                        used: parts[3].to_string(),
                        available: parts[4].to_string(),
                        usage,
                    });
                }
            }

            Ok(DiskUsageResponse {
                success: true,
                disks,
                error: None,
            })
        }
        Err(e) => Ok(DiskUsageResponse {
            success: false,
            disks: Vec::new(),
            error: Some(e.to_string()),
        }),
    }
}

// ========== GPU Monitoring ==========

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum GpuVendor {
    Nvidia,
    Amd,
    Apple,
    Unknown,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct GpuInfo {
    pub index: u32,
    pub name: String,
    pub vendor: GpuVendor,
    pub driver_version: Option<String>,
    pub cuda_version: Option<String>, // NVIDIA only
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct GpuStats {
    pub index: u32,
    pub name: String,
    pub vendor: GpuVendor,
    pub utilization: f64,  // GPU core usage %
    pub memory_used: u64,  // MiB
    pub memory_total: u64, // MiB
    pub memory_percent: Option<f64>,
    pub temperature: Option<f64>,  // Celsius
    pub power_draw: Option<f64>,   // Watts
    pub power_limit: Option<f64>,  // Watts
    pub fan_speed: Option<f64>,    // %
    pub encoder_util: Option<f64>, // NVIDIA NVENC %
    pub decoder_util: Option<f64>, // NVIDIA NVDEC %
}

#[derive(Debug, Serialize, Deserialize)]
pub struct GpuDetectionResult {
    pub available: bool,
    pub vendor: GpuVendor,
    pub gpus: Vec<GpuInfo>,
    pub detection_method: String, // "nvidia-smi", "rocm-smi", "sysfs", "none"
}

#[derive(Debug, Serialize)]
pub struct GpuStatsResponse {
    pub success: bool,
    pub gpus: Vec<GpuStats>,
    pub error: Option<String>,
}

/// Values read from `ioreg -c IOAccelerator` on Apple Silicon macOS.
#[derive(Debug, Default, PartialEq)]
pub(crate) struct AppleGpuSample {
    pub model: Option<String>,
    pub utilization: Option<f64>,
    pub memory_used_bytes: Option<u64>,
}

/// Extract a quoted value from an ioreg assignment. Handles both `"model" = "Apple M4"`
/// (plain `-w 0` output) and the `"model" = <"Apple M4">` form older ioreg versions print.
fn parse_ioreg_string(value: &str) -> Option<String> {
    let value = value.trim().trim_end_matches(',').trim();
    let inner = if value.starts_with('<') && value.ends_with('>') {
        &value[1..value.len() - 1]
    } else {
        value
    };
    let inner = inner.trim().trim_matches('"').trim();
    (!inner.is_empty()).then(|| inner.to_string())
}

/// Find `"key"` in an ioreg line and parse the numeric value after the following `=`.
/// An exact key match avoids picking up `"In use system memory (driver)"`.
fn parse_ioreg_number(output: &str, key: &str) -> Option<f64> {
    let needle = format!("\"{}\"", key);
    for line in output.lines() {
        let Some(key_pos) = line.find(&needle) else {
            continue;
        };
        let Some(eq_offset) = line[key_pos + needle.len()..].find('=') else {
            continue;
        };
        let rest = line[key_pos + needle.len() + eq_offset + 1..].trim_start();
        let token: String = rest
            .chars()
            .take_while(|c| c.is_ascii_digit() || *c == '.' || *c == '-')
            .collect();
        if let Ok(value) = token.parse::<f64>() {
            return Some(value);
        }
    }
    None
}

/// Parse the GPU block emitted by `ioreg -r -d 1 -w 0 -c IOAccelerator`.
/// Returns `None` when the output has no recognisable Apple accelerator data.
pub(crate) fn parse_apple_gpu_ioreg(output: &str) -> Option<AppleGpuSample> {
    // At depth 1 each root accelerator starts with "+-o ". The performance
    // keys are shared with other vendors, so read only the Apple device's block.
    let devices = output.trim_start().strip_prefix("+-o ")?;
    devices.split("\n+-o ").find_map(|device| {
        let (header, properties) = device.split_once('\n')?;
        let agx = header.contains("<class AGXAccelerator");
        let apple_vendor = properties
            .lines()
            .any(|line| line.trim() == "\"vendor-id\" = <6b100000>");
        if !agx && !apple_vendor {
            return None;
        }
        let model = properties.lines().find_map(|line| {
            let rest = line.trim().strip_prefix("\"model\"")?;
            parse_ioreg_string(rest.trim_start().strip_prefix('=')?)
        });
        let utilization = parse_ioreg_number(properties, "Device Utilization %");
        let memory_used_bytes = parse_ioreg_number(properties, "In use system memory")
            .map(|bytes| bytes.max(0.0) as u64);
        if model.is_none() && utilization.is_none() && memory_used_bytes.is_none() {
            return None;
        }
        Some(AppleGpuSample {
            model,
            utilization,
            memory_used_bytes,
        })
    })
}

fn gpu_memory_percent(used: u64, total: u64) -> Option<f64> {
    if total == 0 {
        return None;
    }
    Some(used as f64 / total as f64 * 100.0)
}

const IOREG_GPU_COMMAND: &str = "ioreg -r -d 1 -w 0 -c IOAccelerator 2>/dev/null";

#[cfg(test)]
mod apple_gpu_parse_tests {
    use super::{gpu_memory_percent, parse_apple_gpu_ioreg};

    const SAMPLE: &str = r#"
+-o AGXAcceleratorG16G  <class AGXAcceleratorG16G, id 0x1000005d9>
    {
      "vendor-id" = <6b100000>
      "PerformanceStatistics" = {"In use system memory (driver)"=0,"Alloc system memory"=3576643584,"Tiler Utilization %"=9,"Renderer Utilization %"=9,"Device Utilization %"=9,"In use system memory"=724271104}
      "model" = "Apple M4"
      "gpu-core-count" = 10
    }
"#;

    #[test]
    fn parses_model_utilization_and_unified_memory() {
        let sample = parse_apple_gpu_ioreg(SAMPLE).expect("sample must parse");
        assert_eq!(sample.model.as_deref(), Some("Apple M4"));
        assert_eq!(sample.utilization, Some(9.0));
        assert_eq!(sample.memory_used_bytes, Some(724271104));
    }

    #[test]
    fn ignores_the_driver_memory_key() {
        let sample = parse_apple_gpu_ioreg(SAMPLE).unwrap();
        assert_ne!(sample.memory_used_bytes, Some(0));
    }

    #[test]
    fn accepts_the_older_angle_bracket_model_form() {
        let output = r#"+-o gpu  <class IOAccelerator>
            "vendor-id" = <6b100000>
            "model" = <"Apple M2">
        "#;
        let sample = parse_apple_gpu_ioreg(output).unwrap();
        assert_eq!(sample.model.as_deref(), Some("Apple M2"));
        assert_eq!(sample.utilization, None);
    }

    #[test]
    fn rejects_output_without_accelerator_fields() {
        assert_eq!(parse_apple_gpu_ioreg(""), None);
        assert_eq!(
            parse_apple_gpu_ioreg("+-o something\n  \"foo\" = 1\n"),
            None
        );
    }

    #[test]
    fn ignores_other_vendors_and_keeps_counters_on_their_own_accelerator() {
        let intel = r#"+-o IntelAccelerator  <class IntelAccelerator>
    "model" = "Intel Iris"
    "PerformanceStatistics" = {"Device Utilization %"=89,"In use system memory"=4096}
"#;
        let apple = "+-o gpu  <class AGXAcceleratorG16G>\n  \"model\" = \"Apple M4\"\n";
        assert_eq!(parse_apple_gpu_ioreg(intel), None);
        for output in [format!("{intel}{apple}"), format!("{apple}{intel}")] {
            let sample = parse_apple_gpu_ioreg(&output).unwrap();
            assert_eq!(sample.model.as_deref(), Some("Apple M4"));
            assert_eq!(sample.utilization, None);
            assert_eq!(sample.memory_used_bytes, None);
        }
    }

    #[test]
    fn distinguishes_missing_vram_capacity_from_an_idle_device() {
        assert_eq!(gpu_memory_percent(807, 0), None);
        assert_eq!(gpu_memory_percent(0, 4096), Some(0.0));
        assert_eq!(gpu_memory_percent(100, 400), Some(25.0));
    }
}

#[tauri::command]
pub async fn detect_gpu(
    connection_id: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<GpuDetectionResult, String> {
    let connection = state
        .get_connection(&connection_id)
        .await
        .ok_or("Connection not found")?;

    let client = connection.read().await;

    // Check for NVIDIA GPU first (most common)
    let nvidia_check = client
        .execute_command("which nvidia-smi 2>/dev/null && nvidia-smi --query-gpu=index,name,driver_version --format=csv,noheader 2>/dev/null")
        .await;

    if let Ok(output) = nvidia_check {
        let output = output.trim();
        if !output.is_empty() && !output.contains("not found") && !output.contains("No such file") {
            let mut gpus = Vec::new();
            // Skip first line if it's the path to nvidia-smi
            for line in output.lines() {
                if line.contains("nvidia-smi") || line.trim().is_empty() {
                    continue;
                }
                let parts: Vec<&str> = line.split(',').map(|s| s.trim()).collect();
                if parts.len() >= 2 {
                    let index = parts[0].parse::<u32>().unwrap_or(0);
                    let name = parts[1].to_string();
                    let driver_version = parts.get(2).map(|s| s.to_string());

                    // Get CUDA version from nvidia-smi header (more reliable than query flag)
                    let cuda_version = client
                        .execute_command("nvidia-smi | sed -n 's/.*CUDA Version: \\([0-9.]*\\).*/\\1/p' | head -1")
                        .await
                        .ok()
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty());

                    gpus.push(GpuInfo {
                        index,
                        name,
                        vendor: GpuVendor::Nvidia,
                        driver_version,
                        cuda_version,
                    });
                }
            }

            if !gpus.is_empty() {
                return Ok(GpuDetectionResult {
                    available: true,
                    vendor: GpuVendor::Nvidia,
                    gpus,
                    detection_method: "nvidia-smi".to_string(),
                });
            }
        }
    }

    // Check for AMD GPU with rocm-smi
    let amd_rocm_check = client
        .execute_command(
            "which rocm-smi 2>/dev/null && rocm-smi --showid --showproductname 2>/dev/null",
        )
        .await;

    if let Ok(output) = amd_rocm_check {
        let output = output.trim();
        if !output.is_empty() && !output.contains("not found") && output.contains("GPU") {
            let mut gpus = Vec::new();
            let mut current_index = 0u32;
            let mut current_name = String::new();

            for line in output.lines() {
                if line.contains("rocm-smi") || line.trim().is_empty() || line.starts_with("=") {
                    continue;
                }
                // Parse rocm-smi output format
                if line.contains("GPU[") {
                    // Extract GPU index from GPU[X]
                    if let Some(start) = line.find("GPU[") {
                        if let Some(end) = line[start..].find(']') {
                            let idx_str = &line[start + 4..start + end];
                            current_index = idx_str.parse::<u32>().unwrap_or(current_index);
                        }
                    }
                }
                if line.contains("Card series:") || line.contains("Card model:") {
                    if let Some(name) = line.split(':').nth(1) {
                        current_name = name.trim().to_string();
                    }
                }
            }

            // If we couldn't parse properly, create a generic entry
            if current_name.is_empty() {
                current_name = "AMD GPU".to_string();
            }

            gpus.push(GpuInfo {
                index: current_index,
                name: current_name,
                vendor: GpuVendor::Amd,
                driver_version: None,
                cuda_version: None,
            });

            if !gpus.is_empty() {
                return Ok(GpuDetectionResult {
                    available: true,
                    vendor: GpuVendor::Amd,
                    gpus,
                    detection_method: "rocm-smi".to_string(),
                });
            }
        }
    }

    // Fallback: Check for AMD GPU via sysfs
    let amd_sysfs_check = client
        .execute_command("ls /sys/class/drm/card*/device/gpu_busy_percent 2>/dev/null | head -1")
        .await;

    if let Ok(output) = amd_sysfs_check {
        let output = output.trim();
        if !output.is_empty() && output.contains("gpu_busy_percent") {
            // Count available cards
            let card_count = client
                .execute_command(
                    "ls -d /sys/class/drm/card[0-9]*/device/gpu_busy_percent 2>/dev/null | wc -l",
                )
                .await
                .ok()
                .and_then(|s| s.trim().parse::<u32>().ok())
                .unwrap_or(1);

            let gpus: Vec<GpuInfo> = (0..card_count)
                .map(|i| GpuInfo {
                    index: i,
                    name: format!("AMD GPU {}", i),
                    vendor: GpuVendor::Amd,
                    driver_version: None,
                    cuda_version: None,
                })
                .collect();

            return Ok(GpuDetectionResult {
                available: true,
                vendor: GpuVendor::Amd,
                gpus,
                detection_method: "sysfs".to_string(),
            });
        }
    }

    // Apple Silicon GPU (macOS): ioreg exposes the AGX accelerator and its
    // performance counters. `ioreg` is absent on other platforms, where the
    // command simply produces no parseable output.
    if let Ok(output) = client.execute_command(IOREG_GPU_COMMAND).await {
        if let Some(sample) = parse_apple_gpu_ioreg(&output) {
            return Ok(GpuDetectionResult {
                available: true,
                vendor: GpuVendor::Apple,
                gpus: vec![GpuInfo {
                    index: 0,
                    name: sample.model.unwrap_or_else(|| "Apple GPU".to_string()),
                    vendor: GpuVendor::Apple,
                    driver_version: None,
                    cuda_version: None,
                }],
                detection_method: "ioreg".to_string(),
            });
        }
    }

    // No GPU detected
    Ok(GpuDetectionResult {
        available: false,
        vendor: GpuVendor::Unknown,
        gpus: Vec::new(),
        detection_method: "none".to_string(),
    })
}

#[tauri::command]
pub async fn get_gpu_stats(
    connection_id: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<GpuStatsResponse, String> {
    let connection = state
        .get_connection(&connection_id)
        .await
        .ok_or("Connection not found")?;

    let client = connection.read().await;

    // Try NVIDIA first
    let nvidia_cmd = "nvidia-smi --query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,power.limit,fan.speed,utilization.encoder,utilization.decoder --format=csv,noheader,nounits 2>/dev/null";

    if let Ok(output) = client.execute_command(nvidia_cmd).await {
        let output = output.trim();
        if !output.is_empty() && !output.contains("not found") && !output.contains("Failed") {
            let mut gpus = Vec::new();

            for line in output.lines() {
                if line.trim().is_empty() {
                    continue;
                }

                let parts: Vec<&str> = line.split(',').map(|s| s.trim()).collect();
                if parts.len() >= 5 {
                    let index = parts[0].parse::<u32>().unwrap_or(0);
                    let name = parts[1].to_string();
                    let utilization = parts[2].parse::<f64>().unwrap_or(0.0);
                    let memory_used = parts[3].parse::<u64>().unwrap_or(0);
                    let memory_total = parts[4].parse::<u64>().unwrap_or(0);

                    let temperature = parts.get(5).and_then(|s| s.parse::<f64>().ok());
                    let power_draw = parts.get(6).and_then(|s| s.parse::<f64>().ok());
                    let power_limit = parts.get(7).and_then(|s| s.parse::<f64>().ok());
                    let fan_speed = parts.get(8).and_then(|s| s.parse::<f64>().ok());
                    let encoder_util = parts.get(9).and_then(|s| s.parse::<f64>().ok());
                    let decoder_util = parts.get(10).and_then(|s| s.parse::<f64>().ok());

                    gpus.push(GpuStats {
                        index,
                        name,
                        vendor: GpuVendor::Nvidia,
                        utilization,
                        memory_used,
                        memory_total,
                        memory_percent: gpu_memory_percent(memory_used, memory_total),
                        temperature,
                        power_draw,
                        power_limit,
                        fan_speed,
                        encoder_util,
                        decoder_util,
                    });
                }
            }

            if !gpus.is_empty() {
                return Ok(GpuStatsResponse {
                    success: true,
                    gpus,
                    error: None,
                });
            }
        }
    }

    // Try AMD rocm-smi with JSON output
    let amd_rocm_cmd =
        "rocm-smi --showuse --showmeminfo vram --showtemp --showpower --showfan --json 2>/dev/null";

    if let Ok(output) = client.execute_command(amd_rocm_cmd).await {
        let output = output.trim();
        if !output.is_empty() && output.starts_with('{') {
            // Parse JSON output from rocm-smi
            if let Ok(json) = serde_json::from_str::<serde_json::Value>(output) {
                let mut gpus = Vec::new();

                // rocm-smi JSON format varies, try to extract data
                if let Some(obj) = json.as_object() {
                    for (key, value) in obj {
                        if key.starts_with("card") {
                            let index = key.trim_start_matches("card").parse::<u32>().unwrap_or(0);

                            let utilization = value
                                .get("GPU use (%)")
                                .and_then(|v| v.as_str())
                                .and_then(|s| s.trim_end_matches('%').parse::<f64>().ok())
                                .unwrap_or(0.0);

                            let memory_used = value
                                .get("VRAM Total Used Memory (B)")
                                .and_then(|v| v.as_str())
                                .and_then(|s| s.parse::<u64>().ok())
                                .map(|b| b / (1024 * 1024)) // Convert to MiB
                                .unwrap_or(0);

                            let memory_total = value
                                .get("VRAM Total Memory (B)")
                                .and_then(|v| v.as_str())
                                .and_then(|s| s.parse::<u64>().ok())
                                .map(|b| b / (1024 * 1024))
                                .unwrap_or(0);

                            let temperature = value
                                .get("Temperature (Sensor edge) (C)")
                                .and_then(|v| v.as_str())
                                .and_then(|s| s.parse::<f64>().ok());

                            let power_draw = value
                                .get("Average Graphics Package Power (W)")
                                .and_then(|v| v.as_str())
                                .and_then(|s| s.parse::<f64>().ok());

                            let fan_speed = value
                                .get("Fan speed (%)")
                                .and_then(|v| v.as_str())
                                .and_then(|s| s.trim_end_matches('%').parse::<f64>().ok());

                            gpus.push(GpuStats {
                                index,
                                name: format!("AMD GPU {}", index),
                                vendor: GpuVendor::Amd,
                                utilization,
                                memory_used,
                                memory_total,
                                memory_percent: gpu_memory_percent(memory_used, memory_total),
                                temperature,
                                power_draw,
                                power_limit: None,
                                fan_speed,
                                encoder_util: None,
                                decoder_util: None,
                            });
                        }
                    }
                }

                if !gpus.is_empty() {
                    return Ok(GpuStatsResponse {
                        success: true,
                        gpus,
                        error: None,
                    });
                }
            }
        }
    }

    // Fallback: AMD sysfs
    let amd_sysfs_cmd = r#"
for card in /sys/class/drm/card[0-9]*; do
    if [ -f "$card/device/gpu_busy_percent" ]; then
        idx=$(basename $card | sed 's/card//')
        util=$(cat "$card/device/gpu_busy_percent" 2>/dev/null || echo "0")
        vram_used=$(cat "$card/device/mem_info_vram_used" 2>/dev/null || echo "0")
        vram_total=$(cat "$card/device/mem_info_vram_total" 2>/dev/null || echo "0")
        hwmon=$(ls -d "$card/device/hwmon/hwmon"* 2>/dev/null | head -1)
        if [ -n "$hwmon" ]; then
            temp=$(cat "$hwmon/temp1_input" 2>/dev/null || echo "0")
            power=$(cat "$hwmon/power1_average" 2>/dev/null || echo "0")
            fan=$(cat "$hwmon/fan1_input" 2>/dev/null || echo "0")
            fan_max=$(cat "$hwmon/fan1_max" 2>/dev/null || echo "1")
        else
            temp="0"
            power="0"
            fan="0"
            fan_max="1"
        fi
        echo "$idx|$util|$vram_used|$vram_total|$temp|$power|$fan|$fan_max"
    fi
done
"#;

    if let Ok(output) = client.execute_command(amd_sysfs_cmd).await {
        let output = output.trim();
        if !output.is_empty() {
            let mut gpus = Vec::new();

            for line in output.lines() {
                if line.trim().is_empty() {
                    continue;
                }

                let parts: Vec<&str> = line.split('|').collect();
                if parts.len() >= 8 {
                    let index = parts[0].parse::<u32>().unwrap_or(0);
                    let utilization = parts[1].parse::<f64>().unwrap_or(0.0);
                    let memory_used = parts[2].parse::<u64>().unwrap_or(0) / (1024 * 1024); // bytes to MiB
                    let memory_total = parts[3].parse::<u64>().unwrap_or(0) / (1024 * 1024);

                    // Temperature is in millidegrees
                    let temperature = parts[4].parse::<f64>().ok().map(|t| t / 1000.0);
                    // Power is in microwatts
                    let power_draw = parts[5].parse::<f64>().ok().map(|p| p / 1_000_000.0);
                    // Fan speed as percentage of max
                    let fan_speed = match (parts[6].parse::<f64>(), parts[7].parse::<f64>()) {
                        (Ok(fan), Ok(max)) if max > 0.0 => Some((fan / max) * 100.0),
                        _ => None,
                    };

                    gpus.push(GpuStats {
                        index,
                        name: format!("AMD GPU {}", index),
                        vendor: GpuVendor::Amd,
                        utilization,
                        memory_used,
                        memory_total,
                        memory_percent: gpu_memory_percent(memory_used, memory_total),
                        temperature,
                        power_draw,
                        power_limit: None,
                        fan_speed,
                        encoder_util: None,
                        decoder_util: None,
                    });
                }
            }

            if !gpus.is_empty() {
                return Ok(GpuStatsResponse {
                    success: true,
                    gpus,
                    error: None,
                });
            }
        }
    }

    // Apple Silicon GPU (macOS). Unified memory has no VRAM total exposed by
    // ioreg, so memory_total stays 0 and the UI shows the in-use amount only.
    if let Ok(output) = client.execute_command(IOREG_GPU_COMMAND).await {
        if let Some(sample) = parse_apple_gpu_ioreg(&output) {
            let name = sample.model.unwrap_or_else(|| "Apple GPU".to_string());
            let memory_used = sample.memory_used_bytes.unwrap_or(0) / (1024 * 1024);
            return Ok(GpuStatsResponse {
                success: true,
                gpus: vec![GpuStats {
                    index: 0,
                    name,
                    vendor: GpuVendor::Apple,
                    utilization: sample.utilization.unwrap_or(0.0),
                    memory_used,
                    memory_total: 0,
                    memory_percent: None,
                    temperature: None,
                    power_draw: None,
                    power_limit: None,
                    fan_speed: None,
                    encoder_util: None,
                    decoder_util: None,
                }],
                error: None,
            });
        }
    }

    // No GPU stats available
    Ok(GpuStatsResponse {
        success: false,
        gpus: Vec::new(),
        error: Some("No GPU detected or drivers not installed".to_string()),
    })
}

// ========== WebSocket Port ==========

/// Get the dynamically assigned WebSocket port for PTY terminal connections
#[tauri::command]
pub async fn get_websocket_port() -> Result<u16, String> {
    use crate::WEBSOCKET_PORT;
    use std::sync::atomic::Ordering;

    let port = WEBSOCKET_PORT.load(Ordering::SeqCst);
    if port == 0 {
        Err("WebSocket server not yet started".to_string())
    } else {
        Ok(port)
    }
}

/// What the webview needs to open the PTY bridge: the bound port and the
/// per-launch token the server demands in the handshake (issue #138).
#[derive(Debug, Serialize)]
pub struct WebSocketEndpoint {
    pub port: u16,
    pub token: String,
}

#[tauri::command]
pub async fn get_websocket_endpoint() -> Result<WebSocketEndpoint, String> {
    let port = get_websocket_port().await?;
    let token = crate::WEBSOCKET_TOKEN
        .get()
        .cloned()
        .ok_or_else(|| "WebSocket server not yet started".to_string())?;
    Ok(WebSocketEndpoint { port, token })
}

// ========== PTY Connection ==========
// PTY terminal I/O now uses WebSocket instead of IPC for better performance
// WebSocket server runs on a dynamically assigned port (9001-9010)
// Use get_websocket_port() command to get the actual port
// See src/websocket_server.rs for implementation

// ========== Standalone SFTP Connection ==========

#[derive(Debug, Deserialize)]
pub struct SftpConnectRequest {
    #[serde(flatten)]
    pub identity: IdentityRequest,
    pub jump_hosts: Option<Vec<crate::ssh_config::SshEndpoint>>,
    pub accept_new_for: Option<AcceptNewFor>,
    pub connection_id: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth_method: String,
    pub password: Option<String>,
    pub key_path: Option<String>,
    pub passphrase: Option<String>,
    /// "strict" (default), "accept-new" or "off" — see `HostKeyPolicy`.
    pub host_key_policy: Option<String>,
    #[serde(default)]
    pub require_known_host_key: bool,
    /// TCP/SSH handshake timeout in seconds — from the Settings "Connection
    /// Timeout" slider. `None` keeps the backend default (10 s).
    pub connect_timeout: Option<u64>,
    pub compression: Option<bool>,
    pub keepalive_enabled: Option<bool>,
    pub keepalive_interval: Option<u64>,
    pub keepalive_max: Option<u32>,
    /// SSH tunnel (jump host) options — ignored when `tunnel_enabled` is
    /// false/missing. Legacy callers that omit them connect directly.
    pub tunnel_enabled: Option<bool>,
    pub tunnel_host: Option<String>,
    pub tunnel_port: Option<u16>,
    pub tunnel_username: Option<String>,
    pub tunnel_auth_method: Option<String>,
    pub tunnel_password: Option<String>,
    pub tunnel_key_path: Option<String>,
    pub tunnel_passphrase: Option<String>,
}

#[tauri::command]
pub async fn sftp_connect(
    app: tauri::AppHandle,
    mut request: SftpConnectRequest,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<SshConnectResponse, String> {
    let manual = manual_route(
        &request.identity,
        false,
        request.jump_hosts.as_deref(),
        request.tunnel_enabled,
    );
    let background = request.identity.login_origin != Origin::User;
    let preflight = state
        .logins
        .prepare(&request.connection_id, &request.identity.attempt_id)
        .map_err(|error| error.to_string())?;
    let passphrases = PassphraseAttempt::for_app(&app);
    request.identity.vault = Some(crate::managed_keys::Vault::for_app(&app));
    request.identity.passphrases = Some(passphrases.clone());
    let auth = build_auth(
        &request.auth_method,
        Some(request.password.unwrap_or_default()),
        request.key_path,
        request.passphrase,
        &request.identity,
        format!(
            "target {}@{}:{}",
            request.username, request.host, request.port
        ),
    )?;
    let tunnel = if let Some(hops) = &request.jump_hosts {
        build_jump_chain(hops, &request.identity)?
    } else {
        build_tunnel_config(
            request.tunnel_enabled,
            request.tunnel_host,
            request.tunnel_port,
            request.tunnel_username,
            request.tunnel_auth_method,
            request.tunnel_password,
            request.tunnel_key_path,
            request.tunnel_passphrase,
            &request.identity,
        )?
    };

    let host_key_policy = parse_host_key_policy(
        request.host_key_policy.as_deref(),
        request.accept_new_for.unwrap_or(AcceptNewFor {
            host: request.host.clone(),
            port: request.port,
        }),
    );
    let config = SftpConfig {
        host: request.host,
        port: request.port,
        username: request.username,
        auth_method: auth,
        options: Some(crate::ssh::JumpConnectionOptions {
            address_family: None,
            require_known_host_key: false,
            connect_timeout: request.connect_timeout,
            compression: request.compression.unwrap_or(false),
            keepalive_interval: request
                .keepalive_enabled
                .unwrap_or(false)
                .then_some(request.keepalive_interval.unwrap_or(60)),
            keepalive_max: request.keepalive_max,
        }),
        tunnel,
        host_key_policy,
        require_known_host_key: request.require_known_host_key,
        connect_timeout: request.connect_timeout.unwrap_or(10),
    };

    let login = state
        .logins
        .begin(
            &request.connection_id,
            &request.identity.attempt_id,
            login::Route::sftp(&config, manual).profile(
                request.identity.saved_connection_id.as_deref(),
                request.identity.login_revision.as_deref(),
            ),
            None,
            background,
            None,
        )
        .map_err(|e| e.to_string())?;
    if preflight.cancelled() {
        return Ok(SshConnectResponse {
            cancelled: true,
            ..Default::default()
        });
    }
    let result = match login.resume(None) {
        Ok(()) => {
            login
                .run(state.create_sftp_connection(request.connection_id.clone(), config))
                .await
        }
        Err(e) => Err(e),
    };
    match result {
        Ok(_) => Ok(SshConnectResponse {
            success: true,
            output: None,
            error: None,
            host_key_changed: None,
            auth_required: None,
            cancelled: false,
            needs_input: false,
            passphrase_save_failed: !save_connection_passphrases(&app, passphrases).await,
            ..Default::default()
        }),
        Err(e) => Ok(SshConnectResponse {
            success: false,
            output: None,
            error: Some(format!("{e:#}")),
            host_key_changed: e.downcast_ref::<HostKeyChanged>().cloned(),
            auth_required: e
                .downcast_ref::<crate::ssh::auto_auth::AuthRequired>()
                .cloned(),
            cancelled: login.cancelled() || e.is::<auth_prompt::Cancelled>(),
            needs_input: e.is::<auth_prompt::NeedsInput>() || e.is::<login::Busy>(),
            passphrase_save_failed: false,
            ..Default::default()
        }),
    }
}

#[tauri::command]
pub async fn sftp_standalone_disconnect(
    connection_id: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<CommandResponse, String> {
    match state.close_sftp_connection(&connection_id).await {
        Ok(_) => Ok(CommandResponse {
            success: true,
            output: Some("SFTP disconnected".to_string()),
            error: None,
        }),
        Err(e) => Ok(CommandResponse {
            success: false,
            output: None,
            error: Some(e.to_string()),
        }),
    }
}

// ========== FTP Connection ==========

#[derive(Debug, Deserialize)]
pub struct FtpConnectRequest {
    pub connection_id: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub password: Option<String>,
    pub ftps_enabled: bool,
    /// Verify the FTPS certificate; defaults to `true` for older clients
    /// that predate the explicit opt-out. The default lives in
    /// `ftp_client` so the two deserializers can never drift.
    #[serde(default = "crate::ftp_client::default_ftps_verify_cert")]
    pub ftps_verify_cert: bool,
    pub anonymous: bool,
}

#[tauri::command]
pub async fn ftp_connect(
    request: FtpConnectRequest,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<CommandResponse, String> {
    tracing::info!(
        "ftp_connect: id={}, host={}:{}, user={}, ftps={}, anon={}",
        request.connection_id,
        request.host,
        request.port,
        request.username,
        request.ftps_enabled,
        request.anonymous
    );

    let config = FtpConfig {
        host: request.host,
        port: request.port,
        username: if request.anonymous {
            "anonymous".to_string()
        } else {
            request.username
        },
        password: if request.anonymous {
            "anonymous@".to_string()
        } else {
            request.password.unwrap_or_default()
        },
        ftps_enabled: request.ftps_enabled,
        ftps_verify_cert: request.ftps_verify_cert,
        anonymous: request.anonymous,
    };

    match state
        .create_ftp_connection(request.connection_id.clone(), config)
        .await
    {
        Ok(_) => Ok(CommandResponse {
            success: true,
            output: Some(format!("FTP connected: {}", request.connection_id)),
            error: None,
        }),
        Err(e) => Err(format!("FTP connection failed: {}", e)),
    }
}

#[tauri::command]
pub async fn ftp_disconnect(
    connection_id: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<CommandResponse, String> {
    match state.close_ftp_connection(&connection_id).await {
        Ok(_) => Ok(CommandResponse {
            success: true,
            output: Some("FTP disconnected".to_string()),
            error: None,
        }),
        Err(e) => Ok(CommandResponse {
            success: false,
            output: None,
            error: Some(e.to_string()),
        }),
    }
}

// ========== Unified File Operations ==========

#[tauri::command]
pub async fn list_remote_files(
    connection_id: String,
    path: String,
    for_sync: Option<bool>,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<Vec<FileEntry>, String> {
    let conn_type = state
        .get_connection_type(&connection_id)
        .await
        .ok_or_else(|| format!("No file connection found for '{}'", connection_id))?;

    match conn_type.as_str() {
        "SFTP" => {
            let sftp_map = state.get_sftp_connection().await;
            let connections = sftp_map.read().await;
            let client = connections
                .get(&connection_id)
                .ok_or("SFTP connection not found")?;
            client.list_dir(&path).await.map_err(|e| e.to_string())
        }
        "FTP" => {
            let ftp_map = state.get_ftp_connection().await;
            let client = {
                let connections = ftp_map.read().await;
                connections
                    .get(&connection_id)
                    .cloned()
                    .ok_or("FTP connection not found")?
            };
            let mut client = client.lock().await;
            if for_sync.unwrap_or(false) {
                client.folder_entries(&path).await
            } else {
                client.list_dir(&path).await
            }
            .map_err(|e| e.to_string())
        }
        _ => Err(format!("Unsupported protocol: {}", conn_type)),
    }
}

/// Build a boxed progress callback that forwards transfer progress to the
/// frontend over the invoke's IPC channel.
fn transfer_progress_callback(
    on_progress: tauri::ipc::Channel<sftp_transfer::TransferProgress>,
) -> Box<dyn Fn(u64, u64) + Send + Sync> {
    Box::new(move |transferred: u64, total: u64| {
        let _ = on_progress.send(sftp_transfer::TransferProgress { transferred, total });
    })
}

/// Log the outcome of one transfer command. `ok_bytes` is `Some(bytes)` on
/// success so finish lines always carry the moved byte count.
fn trace_transfer_finish(
    transfer_id: &str,
    connection_id: &str,
    direction: &str,
    remote_path: &str,
    started: Instant,
    outcome: &Result<u64, anyhow::Error>,
) {
    match outcome {
        Ok(bytes) => tracing::info!(
            transfer_id,
            connection_id,
            direction,
            remote_path,
            bytes,
            elapsed_ms = started.elapsed().as_millis() as u64,
            "transfer finished"
        ),
        Err(e) => tracing::info!(
            transfer_id,
            connection_id,
            direction,
            remote_path,
            elapsed_ms = started.elapsed().as_millis() as u64,
            error = %e,
            "transfer failed"
        ),
    }
}

/// Register the transfer's cancellation token, run `body`, then always
/// unregister — on every outcome — so tokens can never leak. Returns the
/// transfer result mapped into the command response.
async fn run_registered_transfer<F, Fut>(
    state: &Arc<ConnectionManager>,
    connection_id: &str,
    transfer_id: &str,
    direction: &str,
    remote_path: &str,
    body: F,
) -> Result<FileTransferResponse, String>
where
    F: FnOnce(CancellationToken) -> Fut,
    Fut: std::future::Future<Output = anyhow::Result<u64>>,
{
    let cancel = state.register_transfer(connection_id, transfer_id).await;
    let started = Instant::now();
    tracing::info!(
        transfer_id,
        connection_id,
        direction,
        remote_path,
        "transfer start"
    );
    let result = body(cancel.clone()).await;
    trace_transfer_finish(
        transfer_id,
        connection_id,
        direction,
        remote_path,
        started,
        &result,
    );
    state.finish_transfer(connection_id, transfer_id).await;

    Ok(match result {
        Ok(bytes) => FileTransferResponse {
            success: true,
            bytes_transferred: Some(bytes),
            data: None,
            error: None,
        },
        Err(e) => FileTransferResponse {
            success: false,
            bytes_transferred: None,
            data: None,
            error: Some(e.to_string()),
        },
    })
}

async fn download_remote_file_to_path(
    connection_id: &str,
    transfer_id: &str,
    remote_path: &str,
    local_path: &str,
    state: &Arc<ConnectionManager>,
    on_progress: tauri::ipc::Channel<sftp_transfer::TransferProgress>,
) -> Result<FileTransferResponse, String> {
    let conn_type = state.get_connection_type(connection_id).await;

    run_registered_transfer(
        state,
        connection_id,
        transfer_id,
        "download",
        remote_path,
        |cancel| async move {
            let progress = transfer_progress_callback(on_progress);
            let progress_ref: Option<&(dyn Fn(u64, u64) + Send + Sync)> = Some(progress.as_ref());

            match conn_type.as_deref() {
                Some("SFTP") => {
                    let sftp_map = state.get_sftp_connection().await;
                    // Prepare (stat + dial extra connections for parallel
                    // segments) under the map read guard, then drop the
                    // guard — a long transfer must not block other clients.
                    let mut sessions = {
                        let connections = sftp_map.read().await;
                        let client = connections
                            .get(connection_id)
                            .ok_or_else(|| anyhow::anyhow!("SFTP connection not found"))?;
                        client
                            .prepare_download_transfer_sessions(remote_path, &cancel)
                            .await?
                    };
                    let result = sftp_transfer::download_file(
                        &sessions.0,
                        remote_path,
                        local_path,
                        progress_ref,
                        &cancel,
                    )
                    .await;
                    if sessions.0.len() > 1 {
                        let extras = sessions.0.split_off(1);
                        crate::ssh::SshClient::close_extra_sessions(extras).await;
                    }
                    result
                }
                Some("FTP") => {
                    let ftp_map = state.get_ftp_connection().await;
                    let client = {
                        let connections = ftp_map.read().await;
                        connections
                            .get(connection_id)
                            .cloned()
                            .ok_or_else(|| anyhow::anyhow!("FTP connection not found"))?
                    };
                    // Per-connection mutex: serializes this connection's FTP
                    // operations without blocking the whole map.
                    let mut client = client.lock().await;
                    client
                        .download_file_with_progress(remote_path, local_path, progress_ref, &cancel)
                        .await
                }
                Some(other) => Err(anyhow::anyhow!("Unsupported protocol: {}", other)),
                None => {
                    // Fallback: try SSH connection (integrated file browser
                    // uses SSH connections which are not registered in
                    // connection_types). Sessions (incl. parallel-transfer
                    // extras) are prepared under the client read guard, then
                    // the guard is dropped — a long download must not block
                    // disconnect().
                    let connection =
                        state.get_connection(connection_id).await.ok_or_else(|| {
                            anyhow::anyhow!("No connection found for '{}'", connection_id)
                        })?;
                    let mut sessions = {
                        let client = connection.read().await;
                        client
                            .prepare_download_transfer_sessions(remote_path, &cancel)
                            .await?
                    };
                    let result = sftp_transfer::download_file(
                        &sessions.0,
                        remote_path,
                        local_path,
                        progress_ref,
                        &cancel,
                    )
                    .await;
                    if sessions.0.len() > 1 {
                        let extras = sessions.0.split_off(1);
                        crate::ssh::SshClient::close_extra_sessions(extras).await;
                    }
                    result
                }
            }
        },
    )
    .await
}

/// Cancel an in-flight transfer. Idempotent: cancelling an unknown/finished
/// transfer id reports `success: false` without erroring, so the frontend
/// can fire it best-effort (e.g. against an already-dead connection).
#[tauri::command]
pub async fn cancel_transfer(
    transfer_id: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<CommandResponse, String> {
    if state.cancel_transfer_by_id(&transfer_id).await {
        tracing::info!(transfer_id, "transfer cancelled by user");
        Ok(CommandResponse {
            success: true,
            output: Some("Transfer cancelled".to_string()),
            error: None,
        })
    } else {
        Ok(CommandResponse {
            success: false,
            output: None,
            error: Some("No active transfer for this id".to_string()),
        })
    }
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn transfer_directory(
    connection_id: String,
    upload: bool,
    local_path: std::path::PathBuf,
    remote_path: String,
    directory_name: Option<String>,
    transfer_id: String,
    on_progress: tauri::ipc::Channel<crate::folder_transfer::FolderProgress>,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<FileTransferResponse, String> {
    let manager = state.inner();
    run_registered_transfer(
        manager,
        &connection_id,
        &transfer_id,
        if upload {
            "folder upload"
        } else {
            "folder download"
        },
        &remote_path,
        |cancel| {
            crate::folder_transfer::run(
                manager,
                &connection_id,
                upload,
                &local_path,
                &remote_path,
                directory_name.as_deref(),
                move |event| {
                    let _ = on_progress.send(event);
                },
                cancel,
            )
        },
    )
    .await
}

#[tauri::command]
pub async fn download_remote_file(
    connection_id: String,
    remote_path: String,
    local_path: String,
    transfer_id: String,
    on_progress: tauri::ipc::Channel<sftp_transfer::TransferProgress>,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<FileTransferResponse, String> {
    download_remote_file_to_path(
        &connection_id,
        &transfer_id,
        &remote_path,
        &local_path,
        state.inner(),
        on_progress,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn download_remote_file_confined(
    connection_id: String,
    remote_root: String,
    destination_root: String,
    remote_relative_path: String,
    destination_relative_path: String,
    transfer_id: String,
    on_progress: tauri::ipc::Channel<sftp_transfer::TransferProgress>,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<FileTransferResponse, String> {
    validate_remote_relative_path(&remote_relative_path)?;
    let local_path = resolve_confined_local_path(
        std::path::Path::new(&destination_root),
        &destination_relative_path,
    )?;
    let local_path = local_path
        .to_str()
        .ok_or_else(|| "Local destination path is not valid UTF-8".to_string())?;
    let remote_path = if remote_root == "/" {
        format!("/{}", remote_relative_path)
    } else {
        format!(
            "{}/{}",
            remote_root.trim_end_matches('/'),
            remote_relative_path
        )
    };

    download_remote_file_to_path(
        &connection_id,
        &transfer_id,
        &remote_path,
        local_path,
        state.inner(),
        on_progress,
    )
    .await
}

#[tauri::command]
pub async fn upload_remote_file(
    connection_id: String,
    local_path: String,
    remote_path: String,
    transfer_id: String,
    on_progress: tauri::ipc::Channel<sftp_transfer::TransferProgress>,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<FileTransferResponse, String> {
    let conn_type = state.get_connection_type(&connection_id).await;

    // Owned copies for the async block (the registry call borrows the originals).
    let conn_id = connection_id.clone();
    let local = local_path.clone();
    let remote = remote_path.clone();

    run_registered_transfer(
        state.inner(),
        &connection_id,
        &transfer_id,
        "upload",
        &remote_path,
        |cancel| async move {
            let progress = transfer_progress_callback(on_progress);
            let progress_ref: Option<&(dyn Fn(u64, u64) + Send + Sync)> = Some(progress.as_ref());

            match conn_type.as_deref() {
                Some("SFTP") => {
                    let sftp_map = state.get_sftp_connection().await;
                    // Prepare (dial extra connections for parallel segments)
                    // under the map read guard, then drop the guard.
                    let mut sessions = {
                        let connections = sftp_map.read().await;
                        let client = connections
                            .get(&conn_id)
                            .ok_or_else(|| anyhow::anyhow!("SFTP connection not found"))?;
                        client
                            .prepare_upload_transfer_sessions(&local, &cancel)
                            .await?
                    };
                    let result = sftp_transfer::upload_file(
                        &sessions,
                        &local,
                        &remote,
                        progress_ref,
                        &cancel,
                    )
                    .await;
                    if sessions.len() > 1 {
                        let extras = sessions.split_off(1);
                        crate::ssh::SshClient::close_extra_sessions(extras).await;
                    }
                    result
                }
                Some("FTP") => {
                    let ftp_map = state.get_ftp_connection().await;
                    let client = {
                        let connections = ftp_map.read().await;
                        connections
                            .get(&conn_id)
                            .cloned()
                            .ok_or_else(|| anyhow::anyhow!("FTP connection not found"))?
                    };
                    let mut client = client.lock().await;
                    client
                        .upload_file_with_progress(&local, &remote, progress_ref, &cancel)
                        .await
                }
                Some(other) => Err(anyhow::anyhow!("Unsupported protocol: {}", other)),
                None => {
                    // Fallback: try SSH connection (integrated file browser uses
                    // SSH connections which are not registered in
                    // connection_types). Sessions are prepared under the
                    // client read guard, then the guard is dropped — a long
                    // upload must not block disconnect().
                    let connection = state
                        .get_connection(&conn_id)
                        .await
                        .ok_or_else(|| anyhow::anyhow!("No connection found for '{}'", conn_id))?;
                    let mut sessions = {
                        let client = connection.read().await;
                        client
                            .prepare_upload_transfer_sessions(&local, &cancel)
                            .await?
                    };
                    let result = sftp_transfer::upload_file(
                        &sessions,
                        &local,
                        &remote,
                        progress_ref,
                        &cancel,
                    )
                    .await;
                    if sessions.len() > 1 {
                        let extras = sessions.split_off(1);
                        crate::ssh::SshClient::close_extra_sessions(extras).await;
                    }
                    result
                }
            }
        },
    )
    .await
}

#[tauri::command]
pub async fn delete_remote_item(
    connection_id: String,
    path: String,
    is_directory: bool,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<CommandResponse, String> {
    let conn_type = state
        .get_connection_type(&connection_id)
        .await
        .ok_or_else(|| format!("No file connection found for '{}'", connection_id))?;

    let result = match conn_type.as_str() {
        "SFTP" => {
            let sftp_map = state.get_sftp_connection().await;
            let connections = sftp_map.read().await;
            let client = connections
                .get(&connection_id)
                .ok_or("SFTP connection not found")?;
            if is_directory {
                client.delete_dir(&path).await
            } else {
                client.delete_file(&path).await
            }
        }
        "FTP" => {
            let ftp_map = state.get_ftp_connection().await;
            let client = {
                let connections = ftp_map.read().await;
                connections
                    .get(&connection_id)
                    .cloned()
                    .ok_or("FTP connection not found")?
            };
            let mut client = client.lock().await;
            if is_directory {
                client.delete_dir(&path).await
            } else {
                client.delete_file(&path).await
            }
        }
        _ => return Err(format!("Unsupported protocol: {}", conn_type)),
    };

    match result {
        Ok(_) => Ok(CommandResponse {
            success: true,
            output: Some(format!("Deleted: {}", path)),
            error: None,
        }),
        Err(e) => Ok(CommandResponse {
            success: false,
            output: None,
            error: Some(e.to_string()),
        }),
    }
}

#[tauri::command]
pub async fn create_remote_directory(
    connection_id: String,
    path: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<CommandResponse, String> {
    let conn_type = state
        .get_connection_type(&connection_id)
        .await
        .ok_or_else(|| format!("No file connection found for '{}'", connection_id))?;

    let result = match conn_type.as_str() {
        "SFTP" => {
            let sftp_map = state.get_sftp_connection().await;
            let connections = sftp_map.read().await;
            let client = connections
                .get(&connection_id)
                .ok_or("SFTP connection not found".to_string())?;
            client.create_dir(&path).await
        }
        "FTP" => {
            let ftp_map = state.get_ftp_connection().await;
            let client = {
                let connections = ftp_map.read().await;
                connections
                    .get(&connection_id)
                    .cloned()
                    .ok_or("FTP connection not found".to_string())?
            };
            let mut client = client.lock().await;
            client.create_dir(&path).await
        }
        _ => return Err(format!("Unsupported protocol: {}", conn_type)),
    };

    match result {
        Ok(_) => Ok(CommandResponse {
            success: true,
            output: Some(format!("Created directory: {}", path)),
            error: None,
        }),
        Err(e) => Ok(CommandResponse {
            success: false,
            output: None,
            error: Some(e.to_string()),
        }),
    }
}

#[tauri::command]
pub async fn rename_remote_item(
    connection_id: String,
    old_path: String,
    new_path: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<CommandResponse, String> {
    let conn_type = state
        .get_connection_type(&connection_id)
        .await
        .ok_or_else(|| format!("No file connection found for '{}'", connection_id))?;

    let result = match conn_type.as_str() {
        "SFTP" => {
            let sftp_map = state.get_sftp_connection().await;
            let connections = sftp_map.read().await;
            let client = connections
                .get(&connection_id)
                .ok_or("SFTP connection not found".to_string())?;
            client.rename(&old_path, &new_path).await
        }
        "FTP" => {
            let ftp_map = state.get_ftp_connection().await;
            let client = {
                let connections = ftp_map.read().await;
                connections
                    .get(&connection_id)
                    .cloned()
                    .ok_or("FTP connection not found".to_string())?
            };
            let mut client = client.lock().await;
            client.rename(&old_path, &new_path).await
        }
        _ => return Err(format!("Unsupported protocol: {}", conn_type)),
    };

    match result {
        Ok(_) => Ok(CommandResponse {
            success: true,
            output: Some(format!("Renamed '{}' to '{}'", old_path, new_path)),
            error: None,
        }),
        Err(e) => Ok(CommandResponse {
            success: false,
            output: None,
            error: Some(e.to_string()),
        }),
    }
}

// ========== Local Filesystem Commands ==========

fn sync_file_name(item: &std::fs::DirEntry) -> Result<String, String> {
    item.file_name()
        .into_string()
        .map_err(|_| format!("Filename is not valid UTF-8: {}", item.path().display()))
}

fn local_entry_type(metadata: &std::fs::Metadata, for_sync: bool) -> FileEntryType {
    // Sync must not traverse Windows junctions and other reparse points.
    let is_link = if for_sync {
        crate::folder_transfer::is_link(metadata)
    } else {
        metadata.is_symlink()
    };
    if is_link {
        FileEntryType::Symlink
    } else if metadata.is_dir() {
        FileEntryType::Directory
    } else {
        FileEntryType::File
    }
}

#[tauri::command]
pub async fn list_local_files(
    path: String,
    for_sync: Option<bool>,
) -> Result<Vec<FileEntry>, String> {
    use std::fs;

    let dir_path = std::path::Path::new(&path);
    if !dir_path.exists() {
        return Err(format!("Path does not exist: {}", path));
    }
    if !dir_path.is_dir() {
        return Err(format!("Path is not a directory: {}", path));
    }

    let read_dir = fs::read_dir(dir_path)
        .map_err(|e| format!("Failed to read directory '{}': {}", path, e))?;

    // Browsing is best effort. Sync must not mistake an unreadable or
    // unrepresentable name for a missing file and offer to delete its peer.
    let strict = for_sync.unwrap_or(false);
    let mut entries: Vec<FileEntry> = Vec::new();
    for item in read_dir {
        let item = match item {
            Ok(i) => i,
            Err(e) if strict => return Err(format!("Failed to read '{}': {}", path, e)),
            Err(_) => continue,
        };

        let name = if strict {
            sync_file_name(&item)?
        } else {
            item.file_name().to_string_lossy().to_string()
        };

        let metadata = match item.metadata() {
            Ok(m) => m,
            Err(e) if strict => {
                return Err(format!("Failed to stat '{}': {}", item.path().display(), e))
            }
            Err(_) => continue,
        };

        let file_type = local_entry_type(&metadata, strict);

        let size = metadata.len();

        let modified = metadata.modified().ok().map(|t| {
            let duration = t.duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
            let secs = duration.as_secs() as i64;
            format_unix_timestamp(secs)
        });

        #[cfg(unix)]
        let permissions = {
            use std::os::unix::fs::PermissionsExt;
            let mode = metadata.permissions().mode();
            Some(format_unix_permissions(mode))
        };
        #[cfg(not(unix))]
        let permissions: Option<String> = None;

        // Numeric uid/gid — the filesystem exposes ids, not names, without a
        // passwd/group lookup. Symbolic names come from remote `ls -l` listings.
        #[cfg(unix)]
        let (owner, group): (Option<String>, Option<String>) = {
            use std::os::unix::fs::MetadataExt;
            (
                Some(metadata.uid().to_string()),
                Some(metadata.gid().to_string()),
            )
        };
        #[cfg(not(unix))]
        let (owner, group): (Option<String>, Option<String>) = (None, None);

        entries.push(FileEntry {
            name,
            size,
            modified,
            permissions,
            file_type,
            owner,
            group,
        });
    }

    // Sort: directories first, then files, alphabetical within each group
    entries.sort_by(|a, b| {
        let a_is_dir = matches!(a.file_type, FileEntryType::Directory);
        let b_is_dir = matches!(b.file_type, FileEntryType::Directory);
        match (a_is_dir, b_is_dir) {
            (true, false) => std::cmp::Ordering::Less,
            (false, true) => std::cmp::Ordering::Greater,
            _ => a.name.to_lowercase().cmp(&b.name.to_lowercase()),
        }
    });

    Ok(entries)
}

/// Format a unix timestamp (seconds since epoch) into an ISO-like datetime string.
pub(crate) fn format_unix_timestamp(secs: i64) -> String {
    // Simple manual conversion for local display
    // This avoids pulling in chrono — we just need a readable date string
    let days = secs / 86400;
    let time_of_day = secs % 86400;
    let hours = time_of_day / 3600;
    let minutes = (time_of_day % 3600) / 60;
    let seconds = time_of_day % 60;

    // Compute year, month, day from days since epoch (1970-01-01)
    let mut y = 1970i64;
    let mut remaining_days = days;

    loop {
        let days_in_year = if is_leap_year(y) { 366 } else { 365 };
        if remaining_days < days_in_year {
            break;
        }
        remaining_days -= days_in_year;
        y += 1;
    }

    let month_days = if is_leap_year(y) {
        [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
    } else {
        [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
    };

    let mut m = 0usize;
    for (i, &md) in month_days.iter().enumerate() {
        if remaining_days < md as i64 {
            m = i;
            break;
        }
        remaining_days -= md as i64;
    }

    let d = remaining_days + 1;
    format!(
        "{:04}-{:02}-{:02} {:02}:{:02}:{:02}",
        y,
        m + 1,
        d,
        hours,
        minutes,
        seconds
    )
}

fn is_leap_year(y: i64) -> bool {
    (y % 4 == 0 && y % 100 != 0) || (y % 400 == 0)
}

/// Format Unix file mode bits into a human-readable rwx string.
#[cfg(unix)]
fn format_unix_permissions(mode: u32) -> String {
    let mut s = String::with_capacity(10);
    // File type
    s.push(match mode & 0o170000 {
        0o040000 => 'd',
        0o120000 => 'l',
        _ => '-',
    });
    // Owner
    s.push(if mode & 0o400 != 0 { 'r' } else { '-' });
    s.push(if mode & 0o200 != 0 { 'w' } else { '-' });
    s.push(if mode & 0o100 != 0 { 'x' } else { '-' });
    // Group
    s.push(if mode & 0o040 != 0 { 'r' } else { '-' });
    s.push(if mode & 0o020 != 0 { 'w' } else { '-' });
    s.push(if mode & 0o010 != 0 { 'x' } else { '-' });
    // Other
    s.push(if mode & 0o004 != 0 { 'r' } else { '-' });
    s.push(if mode & 0o002 != 0 { 'w' } else { '-' });
    s.push(if mode & 0o001 != 0 { 'x' } else { '-' });
    s
}

#[tauri::command]
pub async fn get_home_directory() -> Result<String, String> {
    dirs::home_dir()
        .map(|p| p.to_string_lossy().to_string())
        .ok_or_else(|| "Could not determine home directory".to_string())
}

#[tauri::command]
pub async fn delete_local_item(path: String, is_directory: bool) -> Result<(), String> {
    use std::fs;
    let p = std::path::Path::new(&path);
    if !p.exists() {
        return Err(format!("Path does not exist: {}", path));
    }
    if is_directory {
        fs::remove_dir_all(p).map_err(|e| format!("Failed to delete directory '{}': {}", path, e))
    } else {
        fs::remove_file(p).map_err(|e| format!("Failed to delete file '{}': {}", path, e))
    }
}

#[tauri::command]
pub async fn rename_local_item(old_path: String, new_path: String) -> Result<(), String> {
    use std::fs;
    let p = std::path::Path::new(&old_path);
    if !p.exists() {
        return Err(format!("Path does not exist: {}", old_path));
    }
    fs::rename(&old_path, &new_path)
        .map_err(|e| format!("Failed to rename '{}' to '{}': {}", old_path, new_path, e))
}

pub(crate) fn validate_remote_relative_path(remote_relative_path: &str) -> Result<(), String> {
    if remote_relative_path.is_empty()
        || remote_relative_path.starts_with('/')
        || remote_relative_path.starts_with('\\')
        || remote_relative_path.contains('\\')
    {
        return Err(format!(
            "Unsafe remote relative path: {}",
            remote_relative_path
        ));
    }

    for (index, component) in remote_relative_path.split('/').enumerate() {
        let has_windows_prefix = index == 0
            && component
                .as_bytes()
                .get(1)
                .is_some_and(|separator| *separator == b':');
        if component.is_empty()
            || component == "."
            || component == ".."
            || component.contains('\0')
            || has_windows_prefix
        {
            return Err(format!(
                "Unsafe remote relative path: {}",
                remote_relative_path
            ));
        }
    }
    Ok(())
}

fn resolve_confined_local_path(
    destination_root: &std::path::Path,
    remote_relative_path: &str,
) -> Result<std::path::PathBuf, String> {
    if !destination_root.is_absolute() {
        return Err("Destination root must be absolute".to_string());
    }
    let mut resolved = destination_root.to_path_buf();
    for component in remote_relative_path.split('/') {
        resolved.push(crate::folder_transfer::component(component).map_err(|e| e.to_string())?);
        // A lexical prefix alone cannot prevent a pre-existing link from
        // directing mkdir or a file write outside the selected root.
        if let Err(error) = crate::folder_transfer::no_link(&resolved) {
            if error.kind() != std::io::ErrorKind::NotFound {
                return Err(error.to_string());
            }
        }
    }

    if !resolved.starts_with(destination_root) {
        return Err(format!(
            "Remote path escapes destination root: {}",
            remote_relative_path
        ));
    }
    Ok(resolved)
}

#[tauri::command]
pub async fn create_local_directory(path: String) -> Result<(), String> {
    use std::fs;
    fs::create_dir_all(&path).map_err(|e| format!("Failed to create directory '{}': {}", path, e))
}

#[tauri::command]
pub async fn create_local_directory_confined(
    destination_root: String,
    relative_path: String,
) -> Result<(), String> {
    let path =
        resolve_confined_local_path(std::path::Path::new(&destination_root), &relative_path)?;
    std::fs::create_dir_all(&path)
        .map_err(|e| format!("Failed to create directory '{}': {}", path.display(), e))
}

#[tauri::command]
pub async fn open_in_os(path: String) -> Result<(), String> {
    open::that(&path).map_err(|e| format!("Failed to open '{}': {}", path, e))
}

/// Metadata for a local path. Returned by `stat_local_path` so the frontend can
/// cheaply decide (without recursing) whether a dropped filesystem entry is a
/// file or a directory before building an upload plan.
///
/// `is_symlink` is true iff the path itself is a symlink (we read the link's own
/// metadata). `is_directory` / `size` follow the link's target; if the target is
/// missing (broken link or network share down) we fall back to the link's own
/// metadata so `exists` stays true and the path is treated as a file (size 0).
#[derive(Debug, Clone, serde::Serialize)]
pub struct LocalPathStat {
    pub exists: bool,
    pub is_directory: bool,
    pub is_symlink: bool,
    pub size: u64,
}

#[tauri::command]
pub async fn stat_local_path(path: String) -> Result<LocalPathStat, String> {
    use std::fs;
    let p = std::path::Path::new(&path);
    // `symlink_metadata` never follows the link — works on Windows without the
    // SE_CREATE_SYMBOLIC_LINK privilege.
    let sym = match fs::symlink_metadata(p) {
        Ok(m) => m,
        Err(_) => {
            return Ok(LocalPathStat {
                exists: false,
                is_directory: false,
                is_symlink: false,
                size: 0,
            })
        }
    };
    let is_symlink = sym.file_type().is_symlink();
    // Follow the link; if the target is missing (broken link, unmounted share,
    // etc.) fall back to the link's own metadata so `exists` stays true and we
    // still surface the entry as a (zero-byte) file to the upload pipeline.
    let md = match fs::metadata(p) {
        Ok(m) => m,
        Err(_) => sym,
    };
    Ok(LocalPathStat {
        exists: true,
        is_directory: md.is_dir(),
        is_symlink,
        size: if md.is_file() { md.len() } else { 0 },
    })
}

// ========== Directory Synchronization ==========

/// A file entry with a relative path (used for recursive listing comparisons).
#[derive(Debug, Clone, Serialize)]
pub struct SyncFileEntry {
    pub relative_path: String,
    pub name: String,
    pub size: u64,
    pub modified: Option<String>,
    pub file_type: FileEntryType,
}

/// Recursively list all files/dirs under a local directory, returning relative paths.
#[tauri::command]
pub async fn list_local_files_recursive(
    path: String,
    exclude_patterns: Vec<String>,
) -> Result<Vec<SyncFileEntry>, String> {
    use std::fs;

    fn walk_dir(
        prefix: &str,
        current: &std::path::Path,
        exclude: &[String],
        results: &mut Vec<SyncFileEntry>,
    ) -> Result<(), String> {
        let read_dir = fs::read_dir(current)
            .map_err(|e| format!("Failed to read '{}': {}", current.display(), e))?;

        for item in read_dir {
            let item =
                item.map_err(|e| format!("Failed to read '{}': {}", current.display(), e))?;
            let name = sync_file_name(&item)?;

            // Check exclude patterns
            if matches_exclude(&name, exclude) {
                continue;
            }

            let metadata = item
                .metadata()
                .map_err(|e| format!("Failed to stat '{}': {}", item.path().display(), e))?;
            let rel_path = if prefix.is_empty() {
                name.clone()
            } else {
                format!("{prefix}/{name}")
            };
            let file_type = local_entry_type(&metadata, true);
            let is_directory = file_type == FileEntryType::Directory;

            let modified = metadata.modified().ok().map(|t| {
                let duration = t.duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
                let secs = duration.as_secs() as i64;
                format_unix_timestamp(secs)
            });

            results.push(SyncFileEntry {
                relative_path: rel_path.clone(),
                name,
                size: metadata.len(),
                modified,
                file_type,
            });

            // Recurse into directories
            if is_directory {
                walk_dir(&rel_path, &item.path(), exclude, results)?;
            }
        }
        Ok(())
    }

    let base_path = std::path::Path::new(&path);
    if !base_path.exists() || !base_path.is_dir() {
        return Err(format!(
            "Path does not exist or is not a directory: {}",
            path
        ));
    }

    let mut results = Vec::new();
    walk_dir("", base_path, &exclude_patterns, &mut results)?;

    // Sort: directories first, then by relative path
    results.sort_by(|a, b| {
        let a_dir = matches!(a.file_type, FileEntryType::Directory);
        let b_dir = matches!(b.file_type, FileEntryType::Directory);
        match (a_dir, b_dir) {
            (true, false) => std::cmp::Ordering::Less,
            (false, true) => std::cmp::Ordering::Greater,
            _ => a.relative_path.cmp(&b.relative_path),
        }
    });

    Ok(results)
}

fn walk_sftp<'a>(
    sftp: &'a russh_sftp::client::SftpSession,
    base: &'a str,
    current: &'a str,
    exclude: &'a [String],
    results: &'a mut Vec<SyncFileEntry>,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send + 'a>> {
    Box::pin(async move {
        let entries = crate::sftp_client::list_sftp_dir(sftp, current)
            .await
            .map_err(|e| e.to_string())?;
        for entry in entries {
            if matches_exclude(&entry.name, exclude) {
                continue;
            }
            let full_path = sync_child_path(current, &entry.name)?;
            let relative_path = full_path
                .strip_prefix(base.trim_end_matches('/'))
                .unwrap_or(&full_path)
                .trim_start_matches('/')
                .to_string();
            let is_dir = matches!(entry.file_type, FileEntryType::Directory);

            results.push(SyncFileEntry {
                relative_path,
                name: entry.name,
                size: entry.size,
                modified: entry.modified,
                file_type: entry.file_type,
            });

            if is_dir {
                walk_sftp(sftp, base, &full_path, exclude, results).await?;
            }
        }
        Ok(())
    })
}

/// Recursively list all files/dirs under a remote directory (SSH/SFTP/FTP).
#[tauri::command]
pub async fn list_remote_files_recursive(
    connection_id: String,
    path: String,
    exclude_patterns: Vec<String>,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<Vec<SyncFileEntry>, String> {
    let conn_type = state.get_connection_type(&connection_id).await;

    let mut results = Vec::new();

    match conn_type.as_deref() {
        Some("SFTP") => {
            let sftp_map = state.get_sftp_connection().await;
            let connections = sftp_map.read().await;
            let client = connections
                .get(&connection_id)
                .ok_or("SFTP connection not found")?;
            let sftp = client.sftp_session().map_err(|e| e.to_string())?;
            walk_sftp(sftp, &path, &path, &exclude_patterns, &mut results).await?;
        }
        Some("FTP") => {
            let ftp_map = state.get_ftp_connection().await;
            let client = {
                let connections = ftp_map.read().await;
                connections
                    .get(&connection_id)
                    .cloned()
                    .ok_or("FTP connection not found")?
            };
            let mut client = client.lock().await;

            // FTP recursive walk — iterative with a queue since we need &mut
            let mut dirs_to_visit: Vec<String> = vec![path.clone()];
            while let Some(dir) = dirs_to_visit.pop() {
                let entries = client
                    .folder_entries(&dir)
                    .await
                    .map_err(|e| e.to_string())?;
                for entry in entries {
                    if matches_exclude(&entry.name, &exclude_patterns) {
                        continue;
                    }
                    let full_path = sync_child_path(&dir, &entry.name)?;
                    let rel = full_path
                        .strip_prefix(path.trim_end_matches('/'))
                        .unwrap_or(&full_path)
                        .trim_start_matches('/')
                        .to_string();

                    let is_dir = matches!(entry.file_type, FileEntryType::Directory);

                    results.push(SyncFileEntry {
                        relative_path: rel.clone(),
                        name: entry.name.clone(),
                        size: entry.size,
                        modified: entry.modified.clone(),
                        file_type: entry.file_type.clone(),
                    });

                    if is_dir {
                        dirs_to_visit.push(full_path);
                    }
                }
            }
        }
        None | Some("SSH") => {
            let connection = state
                .get_connection(&connection_id)
                .await
                .ok_or("SSH connection not found")?;
            let client = connection.read().await;
            let sftp = client
                .open_sftp_session()
                .await
                .map_err(|e| e.to_string())?;
            walk_sftp(&sftp, &path, &path, &exclude_patterns, &mut results).await?;
        }
        Some(other) => return Err(format!("Unsupported protocol: {}", other)),
    }

    // Sort similarly
    results.sort_by(|a, b| {
        let a_dir = matches!(a.file_type, FileEntryType::Directory);
        let b_dir = matches!(b.file_type, FileEntryType::Directory);
        match (a_dir, b_dir) {
            (true, false) => std::cmp::Ordering::Less,
            (false, true) => std::cmp::Ordering::Greater,
            _ => a.relative_path.cmp(&b.relative_path),
        }
    });

    Ok(results)
}

fn sync_child_path(parent: &str, name: &str) -> Result<String, String> {
    crate::folder_transfer::component(name).map_err(|e| e.to_string())?;
    Ok(format!("{}/{name}", parent.trim_end_matches('/')))
}

/// Simple glob-like pattern matching for exclude filter.
fn matches_exclude(name: &str, patterns: &[String]) -> bool {
    for pat in patterns {
        if pat.starts_with("*.") {
            // Extension match
            let ext = &pat[1..]; // e.g., ".log"
            if name.ends_with(ext) {
                return true;
            }
        } else if name == pat {
            return true;
        }
    }
    false
}

// ========== Desktop (RDP/VNC) Commands ==========

/// Connect to a remote desktop via RDP or VNC
#[tauri::command]
pub async fn desktop_connect(
    connection_id: String,
    request: crate::desktop_protocol::DesktopConnectRequest,
    on_progress: tauri::ipc::Channel<crate::desktop_protocol::DesktopConnectProgress>,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<crate::desktop_protocol::DesktopConnectResponse, String> {
    tracing::info!(
        "Desktop connect: {} ({}) to {}:{}",
        connection_id,
        request.protocol,
        request.host,
        request.port
    );

    let (width, height) = state
        .create_desktop_connection(
            connection_id,
            &request,
            Arc::new(move |progress| {
                let _ = on_progress.send(progress);
            }),
        )
        .await
        .map_err(|e| e.to_string())?;

    Ok(crate::desktop_protocol::DesktopConnectResponse { width, height })
}

/// Disconnect a remote desktop session
#[tauri::command]
pub async fn desktop_disconnect(
    connection_id: String,
    app: tauri::AppHandle,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<(), String> {
    tracing::info!("Desktop disconnect: {}", connection_id);
    #[cfg(target_os = "macos")]
    {
        let id = connection_id.clone();
        let _ =
            app.run_on_main_thread(move || crate::rdp::keyboard_capture::release_connection(&id));
    }
    // Tear down a native RDP window first — closing the connection cancels
    // the session and would leave the window showing a frozen last frame.
    close_rdp_native_window(&app, &state, &connection_id).await;
    state
        .close_desktop_connection(&connection_id)
        .await
        .map_err(|e| e.to_string())
}

/// Mute just this session without changing the remote or system mixer.
#[tauri::command]
pub async fn rdp_set_audio_muted(
    connection_id: String,
    muted: bool,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<(), String> {
    let client = state
        .get_desktop_connection(&connection_id)
        .await
        .ok_or_else(|| format!("Desktop connection not found: {}", connection_id))?;
    // Muting joins the device thread. Serialize it with reattachment and
    // disconnect without blocking an async runtime worker.
    tokio::task::spawn_blocking(move || {
        let client = client.blocking_write();
        if !client.is_connected() {
            return Err("RDP session is disconnected".into());
        }
        client
            .audio_playback()
            .ok_or("RDP audio playback is disabled")?
            .set_muted(muted);
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Only the active RDP view may own the shared system clipboard. The
/// connection must also have opted in and completed CLIPRDR negotiation.
#[tauri::command]
pub fn rdp_set_clipboard_active(
    window: tauri::Window,
    connection_id: String,
    owner: String,
    active: bool,
) -> Result<(), String> {
    let app = window.app_handle().clone();
    app.run_on_main_thread(move || {
        if !active || window.is_focused().unwrap_or(false) {
            crate::rdp::clipboard::set_active(window.label(), connection_id, owner, active);
        }
    })
    .map_err(|e| e.to_string())
}

/// Capture a focused embedded RDP surface before native menu accelerators.
/// The invoking window supplies its own identity; a stale focus cleanup can
/// release only its own lease, never a different session's capture.
#[tauri::command]
pub async fn rdp_set_keyboard_capture(
    connection_id: String,
    owner: String,
    capture: bool,
    window: tauri::Window,
    app: tauri::AppHandle,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<bool, String> {
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (connection_id, owner, capture, window, app, state);
        Ok(false)
    }
    #[cfg(target_os = "macos")]
    {
        let input_tx = if capture {
            let client = state
                .get_desktop_connection(&connection_id)
                .await
                .ok_or_else(|| format!("Desktop connection not found: {}", connection_id))?;
            let client = client.read().await;
            if !client.is_connected() {
                return Err("RDP session is disconnected".into());
            }
            Some(
                client
                    .input_sender()
                    .ok_or_else(|| "Session does not support native keyboard input".to_string())?,
            )
        } else {
            None
        };
        let (tx, rx) = tokio::sync::oneshot::channel();
        app.run_on_main_thread(move || {
            let result = (|| {
                if let Some(input_tx) = input_tx {
                    if !window.is_focused().map_err(|e| e.to_string())? {
                        return Ok(false);
                    }
                    let handles = extract_window_handles(&window)?;
                    let window_id = get_macos_window_number(handles.window);
                    crate::rdp::keyboard_capture::acquire(
                        window.label(),
                        &owner,
                        &connection_id,
                        window_id,
                        input_tx,
                    )?;
                    Ok(true)
                } else {
                    crate::rdp::keyboard_capture::release_owner(window.label(), &owner);
                    Ok(false)
                }
            })();
            let _ = tx.send(result);
        })
        .map_err(|e| e.to_string())?;
        rx.await
            .map_err(|_| "RDP keyboard capture task was cancelled".to_string())?
    }
}

/// Send a keyboard event to a remote desktop session
#[tauri::command]
pub async fn desktop_send_key(
    connection_id: String,
    key_code: u32,
    down: bool,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<(), String> {
    let client = state
        .get_desktop_connection(&connection_id)
        .await
        .ok_or_else(|| format!("Desktop connection not found: {}", connection_id))?;
    let c = client.read().await;
    c.send_key(key_code, down).await.map_err(|e| e.to_string())
}

/// Send a mouse/pointer event to a remote desktop session
#[tauri::command]
pub async fn desktop_send_pointer(
    connection_id: String,
    x: u16,
    y: u16,
    button_mask: u8,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<(), String> {
    let client = state
        .get_desktop_connection(&connection_id)
        .await
        .ok_or_else(|| format!("Desktop connection not found: {}", connection_id))?;
    let c = client.read().await;
    c.send_pointer(x, y, button_mask)
        .await
        .map_err(|e| e.to_string())
}

/// Request a full framebuffer update from a remote desktop session
#[tauri::command]
pub async fn desktop_request_frame(
    connection_id: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<(), String> {
    let client = state
        .get_desktop_connection(&connection_id)
        .await
        .ok_or_else(|| format!("Desktop connection not found: {}", connection_id))?;
    let c = client.read().await;
    c.request_full_frame().await.map_err(|e| e.to_string())
}

/// Send clipboard text to a remote desktop session
#[tauri::command]
pub async fn desktop_set_clipboard(
    connection_id: String,
    text: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<(), String> {
    let client = state
        .get_desktop_connection(&connection_id)
        .await
        .ok_or_else(|| format!("Desktop connection not found: {}", connection_id))?;
    let c = client.read().await;
    c.set_clipboard(text).await.map_err(|e| e.to_string())
}

/// Request a remote desktop session to resize to the given dimensions.
/// For RDP: sends a display resize request to the remote server.
/// For VNC: no-op (client-side scaling is used instead).
#[tauri::command]
pub async fn desktop_resize(
    connection_id: String,
    width: u16,
    height: u16,
    scale_factor: Option<u32>,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<(), String> {
    let client = state
        .get_desktop_connection(&connection_id)
        .await
        .ok_or_else(|| format!("Desktop connection not found: {}", connection_id))?;
    let mut c = client.write().await;
    c.resize_with_scale(width, height, scale_factor)
        .await
        .map_err(|e| e.to_string())
}

// ========== Port forwarding ==========

#[tauri::command]
pub(crate) async fn start_forward(
    session_id: String,
    saved_connection_id: Option<String>,
    rule: crate::forwarding::ForwardRule,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<crate::forwarding::ForwardRun, String> {
    state
        .start_forward(&session_id, saved_connection_id, rule)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub(crate) async fn stop_forward(
    run_id: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<(), String> {
    state.stop_forward(&run_id).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn stop_forwards_for_session(
    session_id: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<(), String> {
    state
        .stop_forwards_for_session(&session_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn list_forwards(
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<Vec<crate::forwarding::ForwardRun>, String> {
    Ok(state.list_forwards().await)
}

#[tauri::command]
pub(crate) fn get_forward_details(
    run_id: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Option<crate::forwarding::ForwardDetails> {
    state.get_forward_details(&run_id)
}

// ========== SOCKS Proxy Commands ==========

#[derive(Debug, Serialize, Deserialize)]
pub struct StartSocksProxyRequest {
    pub proxy_id: String,
    pub connection_id: String,
    pub bind_address: Option<String>,
    pub bind_port: u16,
}

#[derive(Debug, Serialize)]
pub struct StartSocksProxyResponse {
    pub success: bool,
    pub actual_port: Option<u16>,
    pub error: Option<String>,
}

/// Start a SOCKS4/5 proxy through an existing SSH connection.
/// This is equivalent to Xshell's "Dynamic (SOCKS4/5)" port forwarding.
#[tauri::command]
pub async fn start_socks_proxy(
    request: StartSocksProxyRequest,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<StartSocksProxyResponse, String> {
    let bind_address = request
        .bind_address
        .unwrap_or_else(|| "127.0.0.1".to_string());

    match state
        .start_socks_proxy(
            request.proxy_id,
            &request.connection_id,
            bind_address,
            request.bind_port,
        )
        .await
    {
        Ok(port) => Ok(StartSocksProxyResponse {
            success: true,
            actual_port: Some(port),
            error: None,
        }),
        Err(e) => Ok(StartSocksProxyResponse {
            success: false,
            actual_port: None,
            error: Some(e.to_string()),
        }),
    }
}

/// Stop a running SOCKS proxy by ID.
#[tauri::command]
pub async fn stop_socks_proxy(
    proxy_id: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<CommandResponse, String> {
    match state.stop_socks_proxy(&proxy_id).await {
        Ok(_) => Ok(CommandResponse {
            success: true,
            // No output text: the frontend shows a translated toast.
            output: None,
            error: None,
        }),
        Err(e) => Ok(CommandResponse {
            success: false,
            output: None,
            error: Some(e.to_string()),
        }),
    }
}

/// List all active SOCKS proxies.
#[tauri::command]
pub async fn list_socks_proxies(
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<Vec<crate::connection_manager::SocksProxyInfo>, String> {
    Ok(state.list_socks_proxies().await)
}

/// Open a dedicated native window for an RDP session, switching the running
/// session from the WebSocket canvas to native softbuffer rendering.
///
/// Creates a **bare** Tauri window (no webview) and renders the RDP session
/// directly via softbuffer. Keyboard/mouse input is captured natively via
/// NSEvent local monitor (macOS) — no web layer in the rendering or input path.
/// If the window already exists it is focused instead of recreated.
#[tauri::command]
pub async fn rdp_open_native_window(
    connection_id: String,
    title: Option<String>,
    resolution: Option<String>,
    app: tauri::AppHandle,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<String, String> {
    // Native softbuffer rendering is currently exercised on macOS only
    // (Win32/wayland window threading and surface-lifecycle constraints are
    // unverified). Everywhere else the tab canvas keeps showing the session.
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (&connection_id, &title, &resolution, &app, &state);
        Err(
            "The standalone RDP window is currently supported on macOS; the in-tab canvas works on all platforms."
                .to_string(),
        )
    }

    #[cfg(target_os = "macos")]
    {
        open_rdp_native_window_macos(connection_id, title, resolution, app, state).await
    }
}

/// macOS implementation of [`rdp_open_native_window`].
#[cfg(target_os = "macos")]
async fn open_rdp_native_window_macos(
    connection_id: String,
    title: Option<String>,
    resolution: Option<String>,
    app: tauri::AppHandle,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<String, String> {
    use tauri::WindowBuilder;

    // Verify the desktop connection exists and get its size + input sender
    let client = state
        .get_desktop_connection(&connection_id)
        .await
        .ok_or_else(|| format!("Desktop connection not found: {}", connection_id))?;
    let (w, h, input_tx) = {
        let c = client.read().await;
        let (w, h) = c.desktop_size();
        let tx = c
            .input_sender()
            .ok_or_else(|| "Protocol does not support native input".to_string())?;
        (w, h, tx)
    };

    // Build a unique window label
    let label = rdp_window_label(&connection_id);

    // Focus an already-open native window instead of recreating it. Bare
    // windows (no webview) are only visible to `get_window`, not
    // `get_webview_window`.
    if let Some(existing) = app.get_window(&label) {
        let _ = existing.unminimize();
        let _ = existing.set_focus();
        return Ok(label);
    }

    // Create a BARE window (no webview) for native softbuffer rendering
    let window_title = title.unwrap_or_else(|| format!("RDP - {}", connection_id));
    let window = WindowBuilder::new(&app, &label)
        .title(window_title)
        .inner_size(w as f64, h as f64)
        .min_inner_size(640.0, 480.0)
        .build()
        .map_err(|e| format!("Failed to create RDP window: {}", e))?;

    // Extract raw window handles for softbuffer (in a helper to avoid
    // holding non-Send values across await points)
    let mut handles = extract_window_handles(&window)?;
    let window_id = get_macos_window_number(handles.window);

    // Size the softbuffer surface in PHYSICAL pixels — the pixel buffer must
    // match the window's backing store or blits only cover a fraction of a
    // Retina window.
    let (wp, hp) = {
        let s = window
            .inner_size()
            .map_err(|e| format!("Failed to read window size: {}", e))?;
        (s.width.max(1), s.height.max(1))
    };

    // macOS requires softbuffer's surface to be created on the app main
    // thread ("can only access Core Graphics handles from the main thread"),
    // so build the renderer there and ship it to the RDP session thread via
    // the handles. Unlike the tab canvas, there is no automatic fallback
    // here — a failed surface means we cannot paint the window at all, so
    // the window is destroyed again and the caller stays on the canvas.
    {
        // Wrap the raw handles in `SendableHandles` (unsafe impl Send) so
        // they can cross into the main-thread closure.
        let sendable = crate::desktop_protocol::SendableHandles {
            display: handles.display,
            window: handles.window,
            renderer: None,
        };
        let (tx, rx) = std::sync::mpsc::channel();
        app.run_on_main_thread(move || {
            let handles = sendable;
            let _ = tx.send(crate::rdp::native_render::NativeRenderer::new(
                handles.display,
                handles.window,
                wp,
                hp,
                w,
                h,
            ));
        })
        .map_err(|e| format!("Failed to schedule renderer creation: {}", e))?;
        match rx.recv() {
            Ok(Ok(renderer)) => handles.renderer = Some(renderer),
            Ok(Err(e)) => {
                let _ = window.destroy();
                return Err(format!("Native renderer unavailable: {}", e));
            }
            Err(_) => {
                let _ = window.destroy();
                return Err("Native renderer unavailable: creation thread dropped".to_string());
            }
        }
    }

    let cancel = tokio_util::sync::CancellationToken::new();
    state
        .start_desktop_native_render(&connection_id, handles, cancel.clone())
        .await
        .map_err(|e| format!("Failed to start native render: {}", e))?;

    crate::rdp::display::follow_native_display(
        &window,
        state.inner().clone(),
        connection_id.clone(),
        resolution.unwrap_or_else(|| "fit".to_string()),
    );

    // Set up native input monitoring (macOS: NSEvent local monitor). The
    // monitor handle is tracked under the connection id so the window
    // destroy cleanup in lib.rs can remove it from the OS event loop.
    {
        use std::sync::atomic::AtomicU8;
        use std::sync::Arc;

        let prev_mask = Arc::new(AtomicU8::new(0));

        // Keyboard capture must precede native menus, including Command+W/Q.
        let keyboard_label = label.clone();
        let (input_ready_tx, input_ready_rx) = tokio::sync::oneshot::channel();
        let scheduled = app.run_on_main_thread(move || {
            let capture = crate::rdp::keyboard_capture::acquire(
                &keyboard_label,
                &keyboard_label,
                &connection_id,
                window_id,
                input_tx.clone(),
            );
            if let Err(error) = capture {
                let _ = input_ready_tx.send(Err(error));
                return;
            }
            let monitor = crate::rdp::native_input::install_native_input_monitor(
                input_tx,
                window_id,
                prev_mask,
                &connection_id,
            );
            tracing::info!(
                "RDP native input monitor installed: window_id={}, monitor={:?}",
                window_id,
                monitor
            );
            // Tracked in the registry; removed on window destroy.
            let _ = monitor;
            let _ = input_ready_tx.send(Ok(()));
        });
        if let Err(error) = scheduled {
            let _ = window.destroy();
            return Err(error.to_string());
        }
        if let Err(error) = input_ready_rx
            .await
            .unwrap_or_else(|_| Err("Native input task was cancelled".into()))
        {
            let _ = window.destroy();
            return Err(error);
        }
    }

    tracing::info!(
        "RDP native window opened: label={}, size={}x{}",
        label,
        w,
        h
    );

    Ok(label)
}

/// Label of the native window hosting the RDP session for `connection_id`.
pub fn rdp_window_label(connection_id: &str) -> String {
    format!("rdp-{}", connection_id)
}

/// Close the native RDP window for a connection (if open) and drop its
/// renderer. Destroying the window fires the app-wide `Destroyed` handler in
/// `lib.rs`, which re-runs the renderer cleanup and emits
/// `rdp-native-window-closed` so the frontend can re-attach the tab canvas.
/// Both halves are idempotent, so racing teardown paths are harmless.
#[tauri::command]
pub async fn rdp_close_native_window(
    connection_id: String,
    app: tauri::AppHandle,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<(), String> {
    close_rdp_native_window(&app, &state, &connection_id).await;
    Ok(())
}

/// Shared teardown: drop the native renderer, then destroy the window.
async fn close_rdp_native_window(
    app: &tauri::AppHandle,
    state: &State<'_, Arc<ConnectionManager>>,
    connection_id: &str,
) {
    // Drop the renderer first so the session loop stops blitting into a
    // window that is about to go away. "Connection not found" is fine — the
    // session may already be torn down.
    if let Err(e) = state.stop_desktop_native_render(connection_id).await {
        tracing::debug!("stop_desktop_native_render for {}: {}", connection_id, e);
    }
    let label = rdp_window_label(connection_id);
    if let Some(window) = app.get_window(&label) {
        if let Err(e) = window.destroy() {
            tracing::warn!("Failed to destroy RDP window {}: {}", label, e);
        }
    }
}

/// Extract raw window handles from a Tauri Window.
/// Isolated in a helper so non-Send values don't cross await points.
#[cfg(target_os = "macos")]
fn extract_window_handles(
    window: &tauri::Window,
) -> Result<crate::desktop_protocol::SendableHandles, String> {
    use raw_window_handle::{HasDisplayHandle, HasWindowHandle};
    let display = window
        .display_handle()
        .map_err(|e| format!("Failed to get display handle: {}", e))?
        .as_raw();
    let win = window
        .window_handle()
        .map_err(|e| format!("Failed to get window handle: {}", e))?
        .as_raw();
    Ok(crate::desktop_protocol::SendableHandles {
        display,
        window: win,
        renderer: None,
    })
}

/// Extract the macOS window number from a raw window handle.
#[cfg(target_os = "macos")]
fn get_macos_window_number(handle: raw_window_handle::RawWindowHandle) -> u64 {
    use raw_window_handle::RawWindowHandle;
    match handle {
        RawWindowHandle::AppKit(app_kit) => unsafe {
            use objc2::msg_send;
            use objc2::runtime::AnyObject;
            let ns_view = app_kit.ns_view.as_ptr() as *mut AnyObject;
            let window: *mut AnyObject = msg_send![ns_view, window];
            if window.is_null() {
                0
            } else {
                let num: i64 = msg_send![window, windowNumber];
                num as u64
            }
        },
        _ => 0,
    }
}

// ========== Native Menu i18n ==========

/// Rebuild the native macOS menu bar with translated labels from the frontend.
/// On non-macOS platforms this is a no-op.
#[tauri::command]
pub async fn update_menu_language(
    app: tauri::AppHandle,
    translations: std::collections::HashMap<String, String>,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let menu = crate::build_app_menu(&app, move |key: &str| {
            translations
                .get(key)
                .cloned()
                .unwrap_or_else(|| crate::default_menu_text(key))
        })
        .map_err(|e| e.to_string())?;
        app.set_menu(menu).map_err(|e| e.to_string())?;
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, translations);
    }
    Ok(())
}

/// Return the OS-level locale string (e.g. "en-US", "zh-CN").
/// Used on first run to match the app language to the user's system preference.
#[tauri::command]
pub fn get_system_locale() -> Result<String, String> {
    sys_locale::get_locale().ok_or_else(|| "Failed to detect system locale".to_string())
}

// ========== App Quit Guard (dirty file-editor windows) ==========

/// Request an app quit through the quit guard (quit_guard module). With SSH
/// sessions still connected, the main window first receives a
/// `confirm-quit-sessions` event and must re-request via `confirm_app_quit`;
/// then quits immediately when no editor has unsaved changes — otherwise each
/// dirty editor window receives a `confirm-quit` event and shows its
/// unsaved-changes prompt before the quit may proceed.
#[tauri::command]
pub fn request_app_quit(app: tauri::AppHandle) {
    crate::quit_guard::request_quit(&app);
}

/// Proceed with an app quit after the user accepted the
/// sessions-still-connected prompt (App.tsx). The session gate is satisfied;
/// dirty editors are still consulted before the process exits.
#[tauri::command]
pub fn confirm_app_quit(app: tauri::AppHandle) {
    crate::quit_guard::request_quit_confirmed(&app);
}

/// Cancel an in-flight guarded quit (user chose Cancel in an editor's
/// unsaved-changes prompt).
#[tauri::command]
pub fn cancel_app_quit(app: tauri::AppHandle) {
    crate::quit_guard::cancel_quit(&app);
}

/// Report whether a file-editor window has unsaved changes. Called by
/// FileEditorView whenever its dirty flag flips.
#[tauri::command]
pub fn editor_dirty_changed(app: tauri::AppHandle, label: String, dirty: bool) {
    crate::quit_guard::set_dirty(&app, &label, dirty);
}

// ========== Credential Encryption (master key + AES-256-GCM) ==========

/// Keychain entry holding the app's data-protection master key. One entry for
/// the whole app — the OS keychain is touched once (on first use), never per
/// credential, keeping authorization prompts to a minimum.
const MASTER_KEY_SERVICE: &str = "com.aiden.r-shell.dataprotection";
const MASTER_KEY_USER: &str = "connection-secrets";

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine as _;
use std::sync::Mutex;

/// Cached master key so we hit the keychain (or the dev key file) once per
/// app run, not per call.
static MASTER_KEY_CACHE: Mutex<Option<Vec<u8>>> = Mutex::new(None);

/// True when the OS keychain must never be touched. Dev builds always bypass
/// it — every rebuild changes the ad-hoc code signature, so macOS re-prompts
/// for keychain access and blocks unattended AI-agent/e2e runs — and packaged
/// builds can opt in with `RSHELL_DISABLE_KEYCHAIN=1`.
fn keychain_disabled() -> bool {
    tauri::is_dev()
        || std::env::var("RSHELL_DISABLE_KEYCHAIN")
            .map(|v| v == "1")
            .unwrap_or(false)
}

/// Local stand-in for the keychain while it is bypassed. Lives in the
/// Tauri-resolved app-data dir (`app_data_dir()` — the same dir the app
/// already uses for localStorage), so the key persists across dev relaunches
/// and follows tauri.conf.json's identifier instead of a hardcoded copy.
pub(crate) fn dev_master_key_path(
    app: &tauri::AppHandle,
) -> Result<Option<std::path::PathBuf>, String> {
    if keychain_disabled() {
        app.path()
            .app_data_dir()
            .map(|dir| Some(dir.join("dev-master-key.dat")))
            .map_err(|e| format!("Cannot resolve the app data directory: {e}"))
    } else {
        Ok(None)
    }
}

/// Decode a previously persisted 32-byte file master key.
fn read_file_key(path: &std::path::Path) -> Result<Vec<u8>, String> {
    let stored = std::fs::read_to_string(path)
        .map_err(|e| format!("Failed to read dev master key file: {e}"))?;
    let key = BASE64
        .decode(stored.trim())
        .map_err(|e| format!("Stored dev master key is corrupt: {e}"))?;
    if key.len() != 32 {
        return Err("Stored dev master key has wrong length".to_string());
    }
    Ok(key)
}

/// Load (or first-use create) the 32-byte master key at `path`, base64 in a
/// 0600 file. A concurrent creator that loses the `create_new` race falls
/// back to reading the winner's key.
fn load_or_create_file_key(path: &std::path::Path) -> Result<Vec<u8>, String> {
    if path.exists() {
        return read_file_key(path);
    }

    use rand::Rng;
    let mut fresh = vec![0u8; 32];
    rand::rng().fill_bytes(&mut fresh);

    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create app data directory: {e}"))?;
    }

    use std::io::Write;
    let mut file = match std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
    {
        Ok(file) => file,
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
            return read_file_key(path);
        }
        Err(err) => return Err(format!("Failed to create dev master key file: {err}")),
    };

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.set_permissions(std::fs::Permissions::from_mode(0o600))
            .map_err(|e| format!("Failed to restrict dev master key file: {e}"))?;
    }

    writeln!(file, "{}", BASE64.encode(&fresh))
        .map_err(|e| format!("Failed to store dev master key: {e}"))?;
    Ok(fresh)
}

/// Load (or first-use create) the 32-byte master key. Stored in the OS
/// keychain normally; in a local file in dev/e2e runs so automation never
/// trips a keychain authorization prompt.
pub(crate) fn master_key(dev_key_path: Option<&std::path::Path>) -> Result<Vec<u8>, String> {
    let mut cache = MASTER_KEY_CACHE
        .lock()
        .map_err(|e| format!("Key cache lock poisoned: {e}"))?;
    if let Some(key) = cache.as_ref() {
        return Ok(key.clone());
    }

    let key = if let Some(path) = dev_key_path {
        tracing::info!(
            "Dev/e2e run: OS keychain bypassed, master key file at {}",
            path.display()
        );
        load_or_create_file_key(path)?
    } else {
        let entry = keyring::Entry::new(MASTER_KEY_SERVICE, MASTER_KEY_USER)
            .map_err(|e| format!("Failed to open keychain entry: {e}"))?;

        let key = match entry.get_password() {
            Ok(stored) => BASE64
                .decode(stored)
                .map_err(|e| format!("Stored master key is corrupt: {e}"))?,
            Err(keyring::Error::NoEntry) => {
                // First use: generate a random 32-byte key and persist it.
                use rand::Rng;
                let mut fresh = vec![0u8; 32];
                rand::rng().fill_bytes(&mut fresh);
                entry
                    .set_password(&BASE64.encode(&fresh))
                    .map_err(|e| format!("Failed to store master key: {e}"))?;
                fresh
            }
            Err(e) => return Err(format!("Failed to read master key: {e}")),
        };

        if key.len() != 32 {
            return Err("Stored master key has wrong length".to_string());
        }
        key
    };

    *cache = Some(key.clone());
    Ok(key)
}

/// Encrypt a secret with the given master key (AES-256-GCM).
/// Returns a base64 string: `v1:<nonce>:<ciphertext>` (both parts base64).
pub(crate) fn seal_with_key(key: &[u8], secret: &str, aad: &[u8]) -> Result<String, String> {
    let cipher =
        Aes256Gcm::new_from_slice(key).map_err(|e| format!("Failed to init cipher: {e}"))?;

    use rand::Rng;
    let mut nonce_bytes = [0u8; 12];
    rand::rng().fill_bytes(&mut nonce_bytes);

    let ciphertext = cipher
        .encrypt(
            &Nonce::from(nonce_bytes),
            Payload {
                msg: secret.as_bytes(),
                aad,
            },
        )
        .map_err(|e| format!("Failed to encrypt secret: {e}"))?;

    Ok(format!(
        "v1:{}:{}",
        BASE64.encode(nonce_bytes),
        BASE64.encode(ciphertext)
    ))
}

/// Decrypt a value produced by `seal_with_key`.
pub(crate) fn open_with_key(key: &[u8], sealed: &str, aad: &[u8]) -> Result<String, String> {
    let parts: Vec<&str> = sealed.splitn(3, ':').collect();
    if parts.len() != 3 || parts[0] != "v1" {
        return Err("Unrecognized sealed secret format".to_string());
    }
    let nonce_bytes: [u8; 12] = BASE64
        .decode(parts[1])
        .map_err(|e| format!("Corrupt nonce: {e}"))?
        .try_into()
        .map_err(|_| "Corrupt nonce: invalid length".to_string())?;
    let ciphertext = BASE64
        .decode(parts[2])
        .map_err(|e| format!("Corrupt ciphertext: {e}"))?;

    let cipher =
        Aes256Gcm::new_from_slice(key).map_err(|e| format!("Failed to init cipher: {e}"))?;
    let plaintext = cipher
        .decrypt(
            &Nonce::from(nonce_bytes),
            Payload {
                msg: &ciphertext,
                aad,
            },
        )
        .map_err(|e| format!("Failed to decrypt secret: {e}"))?;

    String::from_utf8(plaintext).map_err(|e| format!("Decrypted secret is not UTF-8: {e}"))
}

/// Argon2id cost for passphrase-protected backups: 64 MiB, 3 passes, 1 lane.
const BACKUP_KDF_MEMORY_KIB: u32 = 64 * 1024;
const BACKUP_KDF_PASSES: u32 = 3;
const BACKUP_SALT_LEN: usize = 16;

/// Derive the 32-byte backup key from the user's export passphrase.
pub(crate) fn backup_key(passphrase: &str, salt: &[u8]) -> Result<[u8; 32], String> {
    let params = argon2::Params::new(BACKUP_KDF_MEMORY_KIB, BACKUP_KDF_PASSES, 1, Some(32))
        .map_err(|e| format!("Invalid backup KDF parameters: {e}"))?;
    let argon = argon2::Argon2::new(argon2::Algorithm::Argon2id, argon2::Version::V0x13, params);
    let mut key = [0u8; 32];
    argon
        .hash_password_into(passphrase.as_bytes(), salt, &mut key)
        .map_err(|e| format!("Failed to derive the backup key: {e}"))?;
    Ok(key)
}

/// Encrypt text under a passphrase for a config export:
/// `b1:<salt>:<nonce>:<ciphertext>` (all base64). Unlike `v1:` values, which
/// need this machine's master key, the result opens on any machine that
/// knows the passphrase. `aad` names what the block is, so one kind of block
/// cannot be opened as another.
pub(crate) fn seal_for_backup(
    passphrase: &str,
    secret: &str,
    aad: &[u8],
) -> Result<String, String> {
    if passphrase.is_empty() {
        return Err("The backup passphrase is empty".to_string());
    }
    use rand::Rng;
    let mut salt = [0u8; BACKUP_SALT_LEN];
    rand::rng().fill_bytes(&mut salt);
    let sealed = seal_with_key(&backup_key(passphrase, &salt)?, secret, aad)?;
    Ok(format!(
        "b1:{}:{}",
        BASE64.encode(salt),
        &sealed["v1:".len()..]
    ))
}

/// Decrypt a value produced by `seal_for_backup`. A wrong passphrase fails
/// the AES-GCM tag check and surfaces as a decrypt error.
pub(crate) fn open_from_backup(
    passphrase: &str,
    sealed: &str,
    aad: &[u8],
) -> Result<String, String> {
    let parts: Vec<&str> = sealed.splitn(4, ':').collect();
    if parts.len() != 4 || parts[0] != "b1" {
        return Err("Unrecognized backup format".to_string());
    }
    let salt = BASE64
        .decode(parts[1])
        .map_err(|e| format!("Corrupt salt: {e}"))?;
    if salt.len() != BACKUP_SALT_LEN {
        return Err("Corrupt salt: invalid length".to_string());
    }
    let key = backup_key(passphrase, &salt)?;
    open_with_key(&key, &format!("v1:{}:{}", parts[2], parts[3]), aad)
}

/// Encrypt a config export's credentials block under the user's passphrase.
/// Argon2id is deliberately slow, so the work stays off the async runtime.
#[tauri::command]
pub async fn backup_seal(passphrase: String, secret: String) -> Result<String, String> {
    tokio::task::spawn_blocking(move || seal_for_backup(&passphrase, &secret, b""))
        .await
        .map_err(|e| format!("Backup sealing failed: {e}"))?
}

/// Decrypt a credentials block produced by `backup_seal`.
#[tauri::command]
pub async fn backup_open(passphrase: String, sealed: String) -> Result<String, String> {
    tokio::task::spawn_blocking(move || open_from_backup(&passphrase, &sealed, b""))
        .await
        .map_err(|e| format!("Backup opening failed: {e}"))?
}

/// Encrypt a secret with the app master key (AES-256-GCM).
/// Returns a base64 string: `v1:<nonce>:<ciphertext>` (both parts base64).
/// Async per Tauri guidance — the first call in a run does keychain/file
/// I/O, which must not block the main thread. The `AppHandle` is injected.
#[tauri::command]
pub async fn credential_seal(app: tauri::AppHandle, secret: String) -> Result<String, String> {
    let key = master_key(dev_master_key_path(&app)?.as_deref())?;
    seal_with_key(&key, &secret, b"")
}

/// Decrypt a value produced by `credential_seal`.
#[tauri::command]
pub async fn credential_open(app: tauri::AppHandle, sealed: String) -> Result<String, String> {
    let key = master_key(dev_master_key_path(&app)?.as_deref())?;
    open_with_key(&key, &sealed, b"")
}

#[tauri::command]
pub async fn list_ssh_key_passphrases(
    app: tauri::AppHandle,
) -> Result<Vec<SavedKeyPassphrase>, String> {
    PassphraseStore::for_app(&app)?.list()
}

#[tauri::command]
pub async fn forget_ssh_key_passphrase(
    app: tauri::AppHandle,
    digest: String,
) -> Result<(), String> {
    PassphraseStore::for_app(&app)?.forget(&digest)
}

#[cfg(test)]
mod credential_key_tests {
    use super::*;

    #[test]
    fn dev_builds_bypass_the_keychain() {
        // `tauri dev` and `cargo test` both build without the
        // `custom-protocol` feature, so is_dev() is true exactly when the
        // app runs in dev mode. If this ever fails, dev/e2e runs would hit
        // macOS keychain prompts again — the file-key contract broke.
        std::env::remove_var("RSHELL_DISABLE_KEYCHAIN");
        assert!(tauri::is_dev());
        assert!(keychain_disabled());
    }

    #[test]
    fn file_key_roundtrips_and_is_stable() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("dev-master-key.dat");
        let first = load_or_create_file_key(&path).expect("create key");
        assert_eq!(first.len(), 32);
        let second = load_or_create_file_key(&path).expect("reload key");
        assert_eq!(first, second, "file key must be stable across runs");
    }

    #[test]
    fn file_key_creation_race_converges_on_one_key() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("dev-master-key.dat");
        let a = load_or_create_file_key(&path).expect("first creator");
        let b = load_or_create_file_key(&path).expect("loser of the race reads winner");
        assert_eq!(a, b);
    }

    #[test]
    fn file_key_rejects_corrupt_or_short_keys() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("dev-master-key.dat");
        std::fs::write(&path, "not base64!!").expect("write corrupt key");
        assert!(read_file_key(&path).is_err());
        std::fs::write(&path, BASE64.encode([0u8; 16])).expect("write short key");
        assert!(read_file_key(&path).is_err());
    }

    #[test]
    fn sealed_secrets_roundtrip_through_the_file_key() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("dev-master-key.dat");
        let key = load_or_create_file_key(&path).expect("key");
        let sealed = seal_with_key(&key, "s3cret-パスワード", b"").expect("seal");
        assert!(sealed.starts_with("v1:"));
        assert_eq!(
            open_with_key(&key, &sealed, b"").expect("open"),
            "s3cret-パスワード"
        );
    }

    #[test]
    fn backup_block_roundtrips_under_its_passphrase_only() {
        let block = r#"{"connections":{"c1":{"password":"hunter2"}}}"#;
        let sealed = seal_for_backup("correct horse", block, b"").expect("seal");
        assert!(sealed.starts_with("b1:"));
        assert_eq!(sealed.split(':').count(), 4);
        assert!(!sealed.contains("hunter2"));
        assert_eq!(
            open_from_backup("correct horse", &sealed, b"").expect("open"),
            block
        );
        assert!(open_from_backup("wrong horse", &sealed, b"").is_err());
        // A fresh salt per call: the same input never yields the same block.
        assert_ne!(
            seal_for_backup("correct horse", block, b"").expect("seal"),
            sealed
        );
    }

    #[test]
    fn backup_block_rejects_malformed_input() {
        assert!(seal_for_backup("", "x", b"").is_err());
        assert!(open_from_backup("pw", "v1:QUJD:REVG", b"").is_err());
        assert!(open_from_backup("pw", "b1:QUJD:REVG:R0hJ", b"").is_err());
        assert!(open_from_backup("pw", "b1:not base64!:REVG:R0hJ", b"").is_err());
    }
}

// ========== In-App Updater (channel selection + Homebrew detection) ==========

/// Error marker returned by `updater_check` when this install is managed by
/// Homebrew. The frontend recognizes it and shows `brew upgrade` guidance
/// instead of an error — the in-app updater must never replace a
/// brew-managed .app (it would break the receipt/sha256 tracking).
pub const HOMEBREW_MANAGED_MARKER: &str = "HOMEBREW_MANAGED_INSTALL";

/// Cask tokens that install this app: the stable-line `r-shell` cask and the
/// evolution-line `r-shell@current` cask. A receipt for either marks the
/// install as brew-managed.
const HOMEBREW_CASK_TOKENS: [&str; 2] = ["r-shell", "r-shell@current"];

/// Environment facts the update settings UI gates on. `current` channel is
/// only offered for macOS ≥ 26 on Apple Silicon outside Homebrew.
/// `auto_check_disabled` suppresses the frontend's startup auto-check: dev
/// builds (same gate as the keychain bypass) and `RSHELL_DISABLE_AUTO_UPDATE=1`
/// must not fetch release manifests or pop an update dialog mid-run during
/// unattended automation. Manual checks are never suppressed.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateContext {
    pub homebrew_managed: bool,
    pub platform: String,
    pub arch: String,
    pub macos_major: Option<u32>,
    pub auto_check_disabled: bool,
}

/// Parse the macOS major version via `sw_vers -productVersion` (e.g. "26.1"
/// → 26). Cheap enough to call per settings-modal open; None off-macOS.
#[cfg(target_os = "macos")]
fn macos_major_version() -> Option<u32> {
    let output = std::process::Command::new("sw_vers")
        .arg("-productVersion")
        .output()
        .ok()?;
    let stdout = String::from_utf8(output.stdout).ok()?;
    stdout.trim().split('.').next()?.parse().ok()
}

#[cfg(not(target_os = "macos"))]
fn macos_major_version() -> Option<u32> {
    None
}

/// True when this install is managed by Homebrew. `brew install --cask`
/// moves the .app out to /Applications and leaves only a symlink plus a
/// receipt in the Caskroom, so the executable path normally contains no
/// "Caskroom" — the receipt (`<prefix>/Caskroom/<token>/.metadata/
/// INSTALL_RECEIPT.json`, present for every cask install) is the reliable
/// marker. Requiring the receipt file (not just the Caskroom dir) keeps a
/// stale uninstalled-cask directory from counting.
fn cask_receipt_exists(prefixes: &[std::path::PathBuf]) -> bool {
    prefixes.iter().any(|prefix| {
        HOMEBREW_CASK_TOKENS.iter().any(|token| {
            prefix
                .join("Caskroom")
                .join(token)
                .join(".metadata")
                .join("INSTALL_RECEIPT.json")
                .exists()
        })
    })
}

fn homebrew_prefixes() -> Vec<std::path::PathBuf> {
    // Both default prefixes (Apple Silicon / Intel) plus custom installs via
    // HOMEBREW_PREFIX (unset for GUI apps launched from Finder/Dock).
    let mut prefixes: Vec<std::path::PathBuf> = vec!["/opt/homebrew".into(), "/usr/local".into()];
    if let Ok(custom) = std::env::var("HOMEBREW_PREFIX") {
        if !custom.is_empty() {
            prefixes.push(custom.into());
        }
    }
    prefixes
}

/// The innermost `.app` bundle containing `exe`, if any (a dev build's
/// `target/debug/r-shell` binary has none).
fn app_bundle_dir(exe: &std::path::Path) -> Option<&std::path::Path> {
    exe.ancestors().skip(1).find(|p| {
        p.file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.ends_with(".app"))
    })
}

fn bundle_in_applications(bundle: &std::path::Path, home: Option<&std::path::Path>) -> bool {
    bundle.starts_with("/Applications")
        || home.is_some_and(|h| bundle.starts_with(h.join("Applications")))
}

fn homebrew_managed() -> bool {
    // Fast path: running straight out of a Caskroom (e.g. Homebrew staging
    // or a hand-copied bundle kept in place).
    if std::env::current_exe()
        .map(|exe| exe.to_string_lossy().contains("/Caskroom/"))
        .unwrap_or(false)
    {
        return true;
    }
    // Standard layout: app moved to /Applications, receipt in the Caskroom.
    // The /Applications qualifier keeps an unrelated copy on the same machine
    // (e.g. a `tauri dev` build) from being classified as managed.
    if !cask_receipt_exists(&homebrew_prefixes()) {
        return false;
    }
    let Ok(exe) = std::env::current_exe() else {
        return false;
    };
    let home = std::env::var("HOME").ok().map(std::path::PathBuf::from);
    app_bundle_dir(&exe).is_some_and(|bundle| bundle_in_applications(bundle, home.as_deref()))
}

/// True when the startup auto-check for updates must be skipped. Dev/e2e
/// builds never auto-check; `RSHELL_DISABLE_AUTO_UPDATE=1` extends the
/// suppression to packaged builds. Manual checks are never affected.
fn update_auto_check_disabled() -> bool {
    tauri::is_dev()
        || std::env::var("RSHELL_DISABLE_AUTO_UPDATE")
            .map(|v| v == "1")
            .unwrap_or(false)
}

/// Async per Tauri guidance — resolving the context spawns `sw_vers` on
/// macOS and stats Caskroom dirs, which must not block the main thread.
#[tauri::command]
pub async fn get_update_context() -> UpdateContext {
    UpdateContext {
        homebrew_managed: homebrew_managed(),
        platform: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        macos_major: macos_major_version(),
        auto_check_disabled: update_auto_check_disabled(),
    }
}

/// Projection of `tauri_plugin_updater::Update` for the frontend. The real
/// `Update` (not serializable) is cached in [`PendingUpdate`] for the
/// download-and-install step.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateMeta {
    pub version: String,
    pub current_version: String,
    pub body: Option<String>,
    /// True when this came from a read-only check of a Homebrew-managed
    /// install: the version facts are real, but nothing was cached for
    /// install and the frontend must not offer the in-app download button.
    pub managed: bool,
}

/// Serialize checks and installations so concurrent IPC calls cannot install twice.
#[derive(Default)]
pub struct PendingUpdate(tokio::sync::Mutex<Option<crate::update_sources::SelectedUpdate>>);

fn update_source_changed(app: &tauri::AppHandle, source: crate::update_sources::Source) {
    let _ = app.emit(
        "updater://progress",
        serde_json::json!({
            "downloaded": 0, "total": null, "fallbackSource": source.label()
        }),
    );
}

/// Turn a finished check into the command result. A managed install must never
/// answer `Ok(None)` — the frontend reads that as "you are already up to date",
/// which is not something this app can promise for a brew-owned bundle — so it
/// keeps the [`HOMEBREW_MANAGED_MARKER`] guidance instead. Reports that do carry
/// a newer release stay `Ok` so the user can see the advertised version.
fn managed_check_outcome(
    managed: bool,
    update: Option<UpdateMeta>,
) -> Result<Option<UpdateMeta>, String> {
    if managed && update.is_none() {
        return Err(HOMEBREW_MANAGED_MARKER.to_string());
    }
    Ok(update)
}

#[tauri::command]
pub async fn updater_check(
    app: tauri::AppHandle,
    channel: String,
    proxy: Option<String>,
    pending: State<'_, PendingUpdate>,
) -> Result<Option<UpdateMeta>, String> {
    use crate::update_sources::{Channel, Sources};
    let channel = Channel::parse(&channel)?;
    let proxy = proxy
        .map(|v| {
            v.parse::<tauri::Url>()
                .map_err(|_| "Invalid update proxy URL".to_owned())
        })
        .transpose()?;
    if proxy
        .as_ref()
        .is_some_and(|u| !matches!(u.scheme(), "http" | "https"))
    {
        return Err("Invalid update proxy URL".into());
    }
    let managed = homebrew_managed();
    let mut slot = pending.0.lock().await;
    // A managed install still fetches the manifest — the user needs to know
    // whether a newer release exists — but the result lands in a throwaway
    // slot. `PendingUpdate` must stay empty so `updater_download_and_install`
    // can never replace a bundle that brew owns.
    let mut scratch = None;
    let target = if managed { &mut scratch } else { &mut slot };
    let checked = Sources::official()
        .refresh(
            target,
            channel,
            || {
                let builder = app.updater_builder();
                match &proxy {
                    Some(url) => builder.proxy(url.clone()),
                    None => builder,
                }
            },
            |source| update_source_changed(&app, source),
        )
        .await;
    if let Err(error) = checked {
        // Never turn a manifest failure into raw updater errors for a managed
        // install: the actionable advice is still `brew upgrade --cask r-shell`,
        // which is exactly what this marker produces.
        return Err(if managed {
            HOMEBREW_MANAGED_MARKER.to_string()
        } else {
            error
        });
    }
    managed_check_outcome(
        managed,
        target.as_ref().map(|selected| UpdateMeta {
            version: selected.update.version.clone(),
            current_version: selected.update.current_version.clone(),
            body: selected.update.body.clone(),
            managed,
        }),
    )
}

#[tauri::command]
pub async fn updater_download_and_install(
    app: tauri::AppHandle,
    pending: State<'_, PendingUpdate>,
) -> Result<(), String> {
    if homebrew_managed() {
        return Err(HOMEBREW_MANAGED_MARKER.to_string());
    }
    let mut slot = pending.0.lock().await;
    let selected = slot
        .as_ref()
        .ok_or("No update available — run updater_check first")?;
    selected
        .apply(
            |downloaded, total| {
                let _ = app.emit(
                    "updater://progress",
                    serde_json::json!({ "downloaded": downloaded, "total": total }),
                );
            },
            |source| update_source_changed(&app, source),
            |update, bytes| update.install(bytes).map_err(|e| e.to_string()),
        )
        .await?;
    *slot = None;
    Ok(())
}

// ========== Updater Tests ==========

#[cfg(test)]
mod updater_tests {
    use super::*;

    #[test]
    fn dev_builds_disable_the_update_auto_check() {
        // `tauri dev` and `cargo test` both build without the
        // `custom-protocol` feature, so is_dev() is true here. If this ever
        // fails, dev/e2e runs would auto-fetch release manifests and could
        // pop an update dialog mid-automation again.
        std::env::remove_var("RSHELL_DISABLE_AUTO_UPDATE");
        assert!(update_auto_check_disabled());
    }

    fn meta(version: &str) -> UpdateMeta {
        UpdateMeta {
            version: version.to_string(),
            current_version: "3.7.2".to_string(),
            body: None,
            managed: true,
        }
    }

    #[test]
    fn managed_check_reports_a_newer_release_with_its_version() {
        let outcome = managed_check_outcome(true, Some(meta("3.8.0"))).unwrap();
        let reported = outcome.expect("a newer release must survive the managed mapping");
        assert_eq!(reported.version, "3.8.0");
        assert_eq!(reported.current_version, "3.7.2");
        assert!(
            reported.managed,
            "the frontend must know it cannot install this"
        );
    }

    #[test]
    fn managed_check_without_a_newer_release_keeps_the_brew_guidance() {
        // `Ok(None)` would render as "you are already up to date", which the
        // app cannot promise for a bundle brew owns.
        let error = managed_check_outcome(true, None).unwrap_err();
        assert_eq!(error, HOMEBREW_MANAGED_MARKER);
    }

    #[test]
    fn unmanaged_checks_are_unchanged_by_the_managed_mapping() {
        assert!(managed_check_outcome(false, None).unwrap().is_none());
        let reported = managed_check_outcome(false, Some(meta("3.8.0")))
            .unwrap()
            .expect("unmanaged checks keep reporting available updates");
        assert_eq!(reported.version, "3.8.0");
    }

    #[test]
    fn cask_receipt_marks_homebrew_managed() {
        let prefix = tempfile::tempdir().unwrap();
        for token in HOMEBREW_CASK_TOKENS {
            let receipt = prefix
                .path()
                .join("Caskroom")
                .join(token)
                .join(".metadata")
                .join("INSTALL_RECEIPT.json");
            std::fs::create_dir_all(receipt.parent().unwrap()).unwrap();
            std::fs::write(&receipt, "{}").unwrap();
            assert!(
                cask_receipt_exists(&[prefix.path().to_path_buf()]),
                "receipt for {token} should mark the install as managed"
            );
        }
    }

    #[test]
    fn no_receipt_means_unmanaged() {
        let prefix = tempfile::tempdir().unwrap();
        assert!(!cask_receipt_exists(&[prefix.path().to_path_buf()]));

        // A Caskroom dir without the receipt (e.g. stale leftovers after a
        // manual delete) must not count as a managed install.
        let stale = prefix.path().join("Caskroom").join("r-shell").join("2.9.2");
        std::fs::create_dir_all(&stale).unwrap();
        assert!(!cask_receipt_exists(&[prefix.path().to_path_buf()]));
    }

    #[test]
    fn other_casks_receipts_do_not_count() {
        let prefix = tempfile::tempdir().unwrap();
        let receipt = prefix
            .path()
            .join("Caskroom")
            .join("some-other-app")
            .join(".metadata")
            .join("INSTALL_RECEIPT.json");
        std::fs::create_dir_all(receipt.parent().unwrap()).unwrap();
        std::fs::write(&receipt, "{}").unwrap();
        assert!(!cask_receipt_exists(&[prefix.path().to_path_buf()]));
    }

    #[test]
    fn app_bundle_detection_distinguishes_installed_from_dev_builds() {
        let installed = std::path::Path::new("/Applications/r-shell.app/Contents/MacOS/r-shell");
        let bundle = app_bundle_dir(installed).unwrap();
        assert_eq!(bundle, std::path::Path::new("/Applications/r-shell.app"));
        assert!(bundle_in_applications(
            bundle,
            Some(std::path::Path::new("/Users/dev"))
        ));

        let user_apps =
            std::path::Path::new("/Users/dev/Applications/r-shell.app/Contents/MacOS/r-shell");
        assert!(bundle_in_applications(
            app_bundle_dir(user_apps).unwrap(),
            Some(std::path::Path::new("/Users/dev"))
        ));

        // A tauri-dev binary is not inside any .app bundle at all, so a
        // receipt on the machine must not classify it as managed.
        let dev_build = std::path::Path::new("/repo/src-tauri/target/debug/r-shell");
        assert!(app_bundle_dir(dev_build).is_none());

        // An .app bundle outside /Applications (e.g. run from a mounted dmg)
        // is not the brew-managed copy either.
        let from_dmg = std::path::Path::new("/Volumes/R-Shell/r-shell.app/Contents/MacOS/r-shell");
        assert!(!bundle_in_applications(
            app_bundle_dir(from_dmg).unwrap(),
            Some(std::path::Path::new("/Users/dev"))
        ));
    }
}

// ========== Local Filesystem Tests ==========

#[cfg(test)]
mod local_fs_tests {
    use super::*;
    use std::fs;
    use tempfile::TempDir;

    fn create_test_dir() -> TempDir {
        let dir = TempDir::new().unwrap();
        // Create some test files and directories
        fs::write(dir.path().join("file1.txt"), "hello").unwrap();
        fs::write(dir.path().join("file2.rs"), "fn main() {}").unwrap();
        fs::create_dir(dir.path().join("subdir")).unwrap();
        fs::write(dir.path().join("subdir").join("nested.txt"), "nested").unwrap();
        dir
    }

    #[tokio::test]
    async fn test_list_local_files() {
        let dir = create_test_dir();
        let path = dir.path().to_string_lossy().to_string();
        let result = list_local_files(path, None).await;
        assert!(result.is_ok());
        let entries = result.unwrap();
        // subdir should come first (directories first)
        assert_eq!(entries[0].name, "subdir");
        assert!(matches!(entries[0].file_type, FileEntryType::Directory));
        // Then files alphabetically
        let file_names: Vec<&str> = entries[1..].iter().map(|e| e.name.as_str()).collect();
        assert!(file_names.contains(&"file1.txt"));
        assert!(file_names.contains(&"file2.rs"));
    }

    #[tokio::test]
    async fn test_list_local_files_nonexistent() {
        let result = list_local_files("/nonexistent/path/xyz".to_string(), None).await;
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("does not exist"));
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn sync_requires_lossless_local_names_while_browsing_remains_best_effort() {
        use std::os::unix::ffi::OsStrExt;
        let dir = create_test_dir();
        let path = dir.path().to_string_lossy().into_owned();
        fs::write(
            dir.path().join(std::ffi::OsStr::from_bytes(b"bad-\xff")),
            b"",
        )
        .unwrap();

        let browser = list_local_files(path.clone(), None).await.unwrap();
        assert!(browser.iter().any(|entry| entry.name == "file1.txt"));
        assert!(list_local_files(path.clone(), Some(true)).await.is_err());
        assert!(list_local_files_recursive(path, vec![]).await.is_err());
    }

    #[tokio::test]
    async fn test_get_home_directory() {
        let result = get_home_directory().await;
        assert!(result.is_ok());
        let home = result.unwrap();
        assert!(!home.is_empty());
        assert!(std::path::Path::new(&home).exists());
    }

    #[tokio::test]
    async fn test_delete_local_file() {
        let dir = create_test_dir();
        let file_path = dir.path().join("file1.txt").to_string_lossy().to_string();
        assert!(std::path::Path::new(&file_path).exists());
        let result = delete_local_item(file_path.clone(), false).await;
        assert!(result.is_ok());
        assert!(!std::path::Path::new(&file_path).exists());
    }

    #[tokio::test]
    async fn test_delete_local_directory() {
        let dir = create_test_dir();
        let sub_path = dir.path().join("subdir").to_string_lossy().to_string();
        assert!(std::path::Path::new(&sub_path).exists());
        let result = delete_local_item(sub_path.clone(), true).await;
        assert!(result.is_ok());
        assert!(!std::path::Path::new(&sub_path).exists());
    }

    #[tokio::test]
    async fn test_rename_local_item() {
        let dir = create_test_dir();
        let old_path = dir.path().join("file1.txt").to_string_lossy().to_string();
        let new_path = dir.path().join("renamed.txt").to_string_lossy().to_string();
        let result = rename_local_item(old_path.clone(), new_path.clone()).await;
        assert!(result.is_ok());
        assert!(!std::path::Path::new(&old_path).exists());
        assert!(std::path::Path::new(&new_path).exists());
    }

    #[tokio::test]
    async fn test_create_local_directory() {
        let dir = create_test_dir();
        let new_dir = dir.path().join("new_subdir").to_string_lossy().to_string();
        let result = create_local_directory(new_dir.clone()).await;
        assert!(result.is_ok());
        assert!(std::path::Path::new(&new_dir).is_dir());
    }

    #[tokio::test]
    async fn confined_directory_creation_stays_under_destination_root() {
        let dir = TempDir::new().unwrap();
        let root = dir.path().to_string_lossy().to_string();

        create_local_directory_confined(root, "nested/子目录".to_string())
            .await
            .unwrap();

        assert!(dir.path().join("nested").join("子目录").is_dir());
    }

    #[tokio::test]
    async fn confined_directory_creation_rejects_windows_traversal() {
        let dir = TempDir::new().unwrap();
        let root = dir.path().join("destination");
        fs::create_dir(&root).unwrap();

        let result = create_local_directory_confined(
            root.to_string_lossy().to_string(),
            "nested\\..\\outside".to_string(),
        )
        .await;

        assert!(result.is_err());
        assert!(!dir.path().join("outside").exists());
    }

    #[test]
    fn sync_requires_one_portable_name_per_remote_entry() {
        for name in [
            "",
            ".",
            "..",
            "../outside",
            "nested/file",
            "bad\\name",
            "C:",
        ] {
            assert!(sync_child_path("/base", name).is_err(), "{name:?}");
        }
        assert_eq!(sync_child_path("/", ".env").unwrap(), "/.env");
        assert_eq!(sync_child_path("/base/", "子目录").unwrap(), "/base/子目录");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn confined_sync_rejects_existing_links_and_does_not_walk_them() {
        use std::os::unix::fs::symlink;
        let dir = TempDir::new().unwrap();
        let other = create_test_dir();
        let root = dir.path().to_string_lossy().into_owned();
        symlink(other.path(), dir.path().join("link")).unwrap();
        symlink(other.path().join("missing"), dir.path().join("dangling")).unwrap();

        let entries = list_local_files_recursive(root.clone(), vec![])
            .await
            .unwrap();
        assert_eq!(entries.len(), 2);
        assert!(entries
            .iter()
            .all(|e| e.file_type == FileEntryType::Symlink));
        assert!(resolve_confined_local_path(dir.path(), "link/file1.txt").is_err());
        assert!(resolve_confined_local_path(dir.path(), "dangling").is_err());
        assert!(create_local_directory_confined(root, "link/sub".into())
            .await
            .is_err());
        assert!(!other.path().join("sub").exists());
    }

    #[test]
    fn confined_local_path_accepts_portable_nested_paths() {
        let dir = TempDir::new().unwrap();

        let resolved = resolve_confined_local_path(dir.path(), "子目录/report 1.txt").unwrap();

        assert_eq!(resolved, dir.path().join("子目录").join("report 1.txt"));
    }

    #[test]
    fn confined_local_path_rejects_escaping_or_ambiguous_paths() {
        let dir = TempDir::new().unwrap();
        let unsafe_paths = [
            "",
            ".",
            "../escape.txt",
            "nested/../../escape.txt",
            "/absolute.txt",
            "\\absolute.txt",
            "nested//file.txt",
            "nested/./file.txt",
            "C:/escape.txt",
            "C:\\escape.txt",
            "\\\\server\\share\\escape.txt",
            "nested\\..\\escape.txt",
        ];

        for relative_path in unsafe_paths {
            assert!(
                resolve_confined_local_path(dir.path(), relative_path).is_err(),
                "unsafe path should be rejected: {relative_path:?}"
            );
        }
    }

    #[test]
    fn confined_local_path_allows_dots_within_normal_names() {
        let dir = TempDir::new().unwrap();

        for relative_path in ["report..txt", "..hidden", "nested/v1..2.txt"] {
            assert!(
                resolve_confined_local_path(dir.path(), relative_path).is_ok(),
                "normal name should be accepted: {relative_path:?}"
            );
        }
    }

    #[test]
    fn confined_local_path_requires_an_absolute_root() {
        assert!(resolve_confined_local_path(
            std::path::Path::new("relative-root"),
            "nested/file.txt"
        )
        .is_err());
    }

    #[tokio::test]
    async fn test_list_local_files_recursive_returns_portable_relative_paths() {
        let dir = create_test_dir();
        let path = dir.path().to_string_lossy().to_string();
        let entries = list_local_files_recursive(path, vec![]).await.unwrap();
        let relative_paths: Vec<&str> = entries
            .iter()
            .map(|entry| entry.relative_path.as_str())
            .collect();

        assert!(relative_paths.contains(&"subdir/nested.txt"));
        assert!(
            relative_paths
                .iter()
                .all(|relative_path| !relative_path.contains('\\')),
            "relative paths should use forward slashes: {:?}",
            relative_paths
        );
    }

    #[test]
    #[cfg(unix)]
    fn test_format_unix_permissions() {
        assert_eq!(format_unix_permissions(0o100644), "-rw-r--r--");
        assert_eq!(format_unix_permissions(0o040755), "drwxr-xr-x");
        assert_eq!(format_unix_permissions(0o100755), "-rwxr-xr-x");
        assert_eq!(format_unix_permissions(0o120777), "lrwxrwxrwx");
    }

    #[test]
    fn test_format_unix_timestamp() {
        // 2024-01-01 00:00:00 UTC = 1704067200
        let s = format_unix_timestamp(1704067200);
        assert_eq!(s, "2024-01-01 00:00:00");
    }
}

#[cfg(test)]
mod proxy_config_tests {
    use super::*;
    use crate::proxy::ProxyType;

    pub(super) fn request(proxy_type: Option<&str>) -> ConnectRequest {
        ConnectRequest {
            identity: IdentityRequest::default(),
            jump_hosts: None,
            x11: None,
            terminal_only: false,
            connection_id: "c1".to_string(),
            reuse_existing: false,
            allow_interaction: false,
            host: "example.com".to_string(),
            port: 22,
            username: "root".to_string(),
            auth_method: "password".to_string(),
            password: Some("pw".to_string()),
            key_path: None,
            passphrase: None,
            host_key_policy: None,
            require_known_host_key: false,
            accept_new_for: None,
            compression: None,
            keepalive_enabled: None,
            keepalive_interval: None,
            keepalive_max: None,
            connect_timeout: None,
            proxy: ProxyRequest {
                proxy_type: proxy_type.map(str::to_string),
                ..Default::default()
            },
            tunnel_enabled: None,
            tunnel_host: None,
            tunnel_port: None,
            tunnel_username: None,
            tunnel_auth_method: None,
            tunnel_password: None,
            tunnel_key_path: None,
            tunnel_passphrase: None,
        }
    }

    #[test]
    fn no_proxy_when_type_none_or_none_type() {
        for kind in [None, Some("none"), Some("")] {
            assert!(request(kind).proxy.to_config().unwrap().is_none());
        }
    }

    /// Request with a proxy host set, so type/host validation reaches the type.
    fn request_with_host(proxy_type: &str) -> ConnectRequest {
        let mut req = request(Some(proxy_type));
        req.proxy.proxy_host = Some("proxy.local".to_string());
        req
    }

    #[test]
    fn maps_supported_proxy_types() {
        for (kind, expected) in [
            ("http", ProxyType::Http),
            ("socks5", ProxyType::Socks5),
            ("socks4", ProxyType::Socks4),
        ] {
            let request = request_with_host(kind);
            let proxy = request.proxy.to_config().unwrap().unwrap();
            assert_eq!(proxy.proxy_type, expected);
        }
    }

    #[test]
    fn requires_proxy_host() {
        let err = request(Some("http")).proxy.to_config().unwrap_err();
        assert!(err.contains("Proxy host is required"));
    }

    #[test]
    fn rejects_unknown_proxy_type() {
        let err = request_with_host("ftp").proxy.to_config().unwrap_err();
        assert!(err.contains("Invalid proxy type"));
    }

    #[test]
    fn carries_proxy_credentials_and_port() {
        let mut req = request(Some("socks5"));
        req.proxy.proxy_host = Some("proxy.local".to_string());
        req.proxy.proxy_port = Some(1080);
        req.proxy.proxy_username = Some("user".to_string());
        req.proxy.proxy_password = Some("pass".to_string());
        let payload = serde_json::to_value(&req).unwrap();
        assert_eq!(payload["proxy_type"], "socks5");
        let req: ConnectRequest = serde_json::from_value(payload).unwrap();
        let cfg = req.proxy.to_config().unwrap().unwrap();
        assert_eq!(cfg.host, "proxy.local");
        assert_eq!(cfg.port, 1080);
        assert_eq!(cfg.username.as_deref(), Some("user"));
        assert_eq!(cfg.password.as_deref(), Some("pass"));
    }

    #[test]
    fn defaults_proxy_port_to_8080() {
        let mut req = request(Some("http"));
        req.proxy.proxy_host = Some("proxy.local".to_string());
        let cfg = req.proxy.to_config().unwrap().unwrap();
        assert_eq!(cfg.port, 8080);
    }
}

#[cfg(test)]
mod tunnel_config_tests {
    use super::*;
    use crate::ssh::AuthMethod;

    fn request() -> ConnectRequest {
        let mut req = proxy_config_tests::request(None);
        req.tunnel_enabled = Some(true);
        req.tunnel_host = Some("bastion.example.com".to_string());
        req.tunnel_port = Some(2222);
        req.tunnel_username = Some("jumpuser".to_string());
        req
    }

    #[test]
    fn no_tunnel_when_disabled_or_missing() {
        let req = proxy_config_tests::request(None);
        assert!(build_tunnel(&req).unwrap().is_none());

        let mut req = proxy_config_tests::request(None);
        req.tunnel_enabled = Some(false);
        assert!(build_tunnel(&req).unwrap().is_none());
    }

    #[test]
    fn rsa_agent_preferences_do_not_leak_between_the_target_and_gateways() {
        let identity: IdentityRequest = serde_json::from_value(serde_json::json!({
            "prefer_agent_rsa_sha512": true
        }))
        .unwrap();
        let target = build_auth("auto", None, None, None, &identity, "target".into()).unwrap();
        let hops = serde_json::from_value::<Vec<crate::ssh_config::SshEndpoint>>(serde_json::json!([
            {"host":"first", "port":22, "username":"ops", "authMethod":"auto"},
            {"host":"second", "port":22, "username":"ops", "authMethod":"auto", "preferAgentRsaSha512":true}
        ])).unwrap();
        let last = build_jump_chain(&hops, &identity).unwrap().unwrap();
        let prefer_sha512 = |method: &AuthMethod| {
            let AuthMethod::AutoKey { options } = method else {
                panic!("expected automatic key authentication")
            };
            options.prefer_agent_rsa_sha512
        };
        assert!(prefer_sha512(&target));
        assert!(prefer_sha512(&last.auth_method));
        assert!(!prefer_sha512(&last.via.unwrap().auth_method));
    }

    #[test]
    fn jump_address_family_is_preserved_only_on_the_locally_dialed_hop() {
        use crate::ssh_config::AddressFamily;
        let mut req = request();
        req.jump_hosts = Some(serde_json::from_value(serde_json::json!([
            {"host": "first", "port": 22, "username": "a", "authMethod": "auto", "addressFamily": "inet6"},
            {"host": "second", "port": 22, "username": "b", "authMethod": "auto"}
        ])).unwrap());
        let last = build_tunnel(&req).unwrap().unwrap();
        assert_eq!(last.options.unwrap().address_family, None);
        let first = last.via.unwrap();
        assert_eq!(first.host, "first");
        assert_eq!(
            first.options.unwrap().address_family,
            Some(AddressFamily::Inet6)
        );

        req.jump_hosts.as_mut().unwrap().reverse();
        assert!(build_tunnel(&req)
            .unwrap_err()
            .contains("first SSH jump host"));
    }

    #[test]
    fn maps_password_tunnel() {
        let mut req = request();
        req.tunnel_password = Some("jumppass".to_string());
        let tunnel = build_tunnel(&req).unwrap().unwrap();
        assert_eq!(tunnel.host, "bastion.example.com");
        assert_eq!(tunnel.port, 2222);
        assert_eq!(tunnel.username, "jumpuser");
        match tunnel.auth_method {
            AuthMethod::Password { password } => assert_eq!(password, "jumppass"),
            _ => panic!("expected password auth"),
        }
    }

    #[test]
    fn maps_publickey_tunnel() {
        let mut req = request();
        req.tunnel_auth_method = Some("publickey".to_string());
        req.tunnel_key_path = Some("~/.ssh/id_ed25519".to_string());
        req.tunnel_passphrase = Some("secret".to_string());
        let tunnel = build_tunnel(&req).unwrap().unwrap();
        match tunnel.auth_method {
            AuthMethod::PublicKey {
                key_path,
                passphrase,
            } => {
                assert_eq!(key_path, "~/.ssh/id_ed25519");
                assert_eq!(passphrase.as_deref(), Some("secret"));
            }
            _ => panic!("expected publickey auth"),
        }
    }

    #[test]
    fn target_identity_is_never_inherited_by_a_jump_or_replaced_by_a_default_file() {
        use crate::managed_keys::Vault;
        use russh::keys::{ssh_key::LineEnding, Algorithm, PrivateKey};
        let directory = tempfile::tempdir().unwrap();
        let vault = Vault::for_test(directory.path().join("vault.enc"), [25; 32]);
        let key = PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap();
        let source = key.to_openssh(LineEnding::LF).unwrap().to_string();
        let id = vault
            .import(source, "jump".into(), None, false, false, None)
            .unwrap()
            .id;
        let mut req = request();
        req.identity.vault = Some(Ok(vault));
        let absent = "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
        req.identity.managed_key_id = Some(absent.into());
        req.identity.tunnel_managed_key_id = Some(id.clone());
        req.tunnel_auth_method = Some("publickey".into());
        assert!(
            matches!(build_tunnel(&req).unwrap().unwrap().auth_method, AuthMethod::ManagedKey { id: selected, .. } if selected == id)
        );
        assert_eq!(
            build_auth(
                "publickey",
                None,
                Some("fallback".into()),
                None,
                &req.identity,
                "target".into()
            )
            .unwrap_err(),
            format!("MANAGED_KEY_MISSING: {absent}")
        );
        req.jump_hosts = Some(serde_json::from_value(serde_json::json!([{
            "host": "jump", "port": 22, "username": "user", "authMethod": "publickey", "managedKeyId": id
        }])).unwrap());
        assert!(
            matches!(build_tunnel(&req).unwrap().unwrap().auth_method, AuthMethod::ManagedKey { id: selected, .. } if selected == id)
        );
        req.jump_hosts.as_mut().unwrap()[0].auth_method = "password".into();
        assert_eq!(build_tunnel(&req).unwrap_err(), "MANAGED_KEY_AUTH_METHOD");
    }

    #[test]
    fn requires_tunnel_host_when_enabled() {
        let mut req = proxy_config_tests::request(None);
        req.tunnel_enabled = Some(true);
        let err = build_tunnel(&req).unwrap_err();
        assert!(err.contains("tunnel host is required"));
    }

    #[test]
    fn keyboard_interactive_never_offers_a_retained_password() {
        let mut req = request();
        for password in [None, Some(String::new()), Some("stale".into())] {
            let method = build_auth(
                "keyboard-interactive",
                password.clone(),
                None,
                None,
                &req.identity,
                "target".into(),
            )
            .unwrap();
            assert!(matches!(method, AuthMethod::KeyboardInteractive));
            req.tunnel_auth_method = Some("keyboard-interactive".into());
            req.tunnel_password = password;
            assert!(matches!(
                build_tunnel(&req).unwrap().unwrap().auth_method,
                AuthMethod::KeyboardInteractive
            ));
        }
    }

    #[test]
    fn defaults_tunnel_port_to_22() {
        let mut req = request();
        req.tunnel_port = None;
        req.tunnel_password = Some("jumppass".to_string());
        let tunnel = build_tunnel(&req).unwrap().unwrap();
        assert_eq!(tunnel.port, 22);
    }
}

#[cfg(test)]
mod deadline_tests {
    use super::{base64_transfer_deadline, LONG_COMMAND_TIMEOUT};
    use crate::ssh::DEFAULT_COMMAND_TIMEOUT_SECS;
    use std::time::Duration;

    #[test]
    fn base64_deadline_scales_with_the_transfer_size() {
        // Tiny/no-size files stay at the default.
        assert_eq!(
            base64_transfer_deadline(0),
            Duration::from_secs(DEFAULT_COMMAND_TIMEOUT_SECS)
        );
        // 20 MB → ~27 MB of base64 → a 160 s nominal budget at 2 Mbps with a
        // 1.5× margin (integer division lands it at 159, ≈1.5× the ~107 s the
        // transfer itself needs at that rate).
        let twenty_mb = 20 * 1024 * 1024;
        assert_eq!(
            base64_transfer_deadline(twenty_mb),
            Duration::from_secs(159)
        );
        // Slow enough transfers still clear the preview contract: at 2 Mbps a
        // 20 MB base64 payload needs ~107 s, the budget must exceed that.
        assert!(
            base64_transfer_deadline(twenty_mb).as_secs() > 107,
            "deadline must cover a 2 Mbps 20 MB transfer"
        );
    }

    #[test]
    fn long_deadline_is_a_minute_scale_budget_for_user_reads() {
        assert_eq!(LONG_COMMAND_TIMEOUT, Duration::from_secs(300));
    }
}

#[cfg(test)]
mod shell_escape_tests {
    use super::{copy_remote_path, exact_remote_file_command, validate_kill_args};
    use crate::ls_parser::parse_ls_long_line;
    use crate::ssh::remote_shell::sh_with_args;
    use crate::ssh::{AuthMethod, HostKeyPolicy, SshClient, SshConfig};

    /// sshd passes an exec request to the account's login shell as
    /// `$SHELL -c <command>`, so running the built commands the same way shows
    /// what each shell makes of a hostile name. Shells that are not installed
    /// are skipped, unless RSHELL_TEST_REQUIRE_LOGIN_SHELLS is set (CI sets it).
    #[cfg(target_os = "linux")]
    #[test]
    fn hostile_file_names_stay_literal_in_every_installed_login_shell() {
        use super::{
            exact_remote_path_command, log_sizes_command, read_log_command, remote_base64_command,
            remote_file_size_command, search_log_command,
        };
        use base64::{engine::general_purpose::STANDARD, Engine as _};
        use std::path::Path;
        use std::process::Command;

        // Under fish the old '\'' quoting closed early and ran `touch pwned`.
        let name = r"x\'; touch pwned; #!";
        let content = "alpha\nneedle one\nNEEDLE two\n";
        let mut covered = Vec::new();
        for shell in ["sh", "bash", "dash", "zsh", "fish", "tcsh"] {
            if Command::new(shell).args(["-c", "exit 0"]).output().is_err() {
                continue;
            }
            let scratch = tempfile::tempdir().unwrap();
            let run = |command: String| {
                let output = Command::new(shell)
                    .args(["-c", &command])
                    .current_dir(scratch.path())
                    .env("HOME", scratch.path())
                    .output()
                    .unwrap();
                assert!(output.status.success(), "{shell}: {command}: {output:?}");
                String::from_utf8(output.stdout).unwrap()
            };
            let directory = format!("{}/{name}", scratch.path().display());
            let file = format!("{directory}/{name}");

            run(exact_remote_path_command("mkdir -p", &directory));
            assert!(
                Path::new(&directory).is_dir(),
                "{shell} did not take the name literally"
            );
            std::fs::write(&file, content).unwrap();
            assert_eq!(run(exact_remote_path_command("cat", &file)), content);
            assert_eq!(
                run(exact_remote_path_command("tail -n 1", &file)),
                "NEEDLE two\n"
            );
            assert_eq!(
                run(remote_file_size_command(&file)).trim(),
                content.len().to_string()
            );
            assert_eq!(
                run(remote_base64_command(&file)).trim(),
                STANDARD.encode(content)
            );
            assert!(run(log_sizes_command(&[&file])).ends_with(&format!("\t{file}\n")));
            assert_eq!(
                run(read_log_command("file", &file, 2)),
                "needle one\nNEEDLE two\n"
            );
            assert_eq!(
                run(search_log_command("file", &file, "needle", false, 10)),
                "2:needle one\n3:NEEDLE two\n"
            );
            run(exact_remote_path_command("rm -f", &file));
            assert!(!Path::new(&file).exists());
            run(exact_remote_path_command("rm -rf", &directory));
            assert!(!Path::new(&directory).exists());
            assert!(
                !scratch.path().join("pwned").exists(),
                "{shell} ran part of the file name"
            );
            covered.push(shell);
        }
        eprintln!("login shells covered: {covered:?}");
        if std::env::var_os("RSHELL_TEST_REQUIRE_LOGIN_SHELLS").is_some() {
            assert!(
                covered.contains(&"fish") && covered.contains(&"tcsh"),
                "fish and tcsh must be installed, covered only {covered:?}"
            );
        }
    }

    #[tokio::test]
    #[ignore = "requires the Docker SSH fixture"]
    async fn docker_ssh_copies_listed_pdf_and_reports_server_errors() {
        let mut client = SshClient::new();
        client
            .connect(&SshConfig {
                host: std::env::var("RSHELL_TEST_SSH_HOST").unwrap_or_else(|_| "127.0.0.1".into()),
                port: std::env::var("RSHELL_TEST_SSH_PORT")
                    .ok()
                    .and_then(|value| value.parse().ok())
                    .unwrap_or(2225),
                username: "testuser".into(),
                auth_method: AuthMethod::Password {
                    password: "testpass".into(),
                },
                compression: false,
                keepalive_interval: None,
                keepalive_max: None,
                proxy: None,
                // The Docker fixture generates a throwaway host key.
                host_key_policy: HostKeyPolicy::Off,
                require_known_host_key: false,
                connect_timeout: 3,
                tunnel: None,
                x11: None,
                terminal_only: false,
            })
            .await
            .expect("connect to Docker SSH fixture");

        let scratch = client.execute_command("mktemp -d").await.unwrap();
        let scratch = scratch.trim();
        let directory = format!("{scratch}/report's folder!\\");
        let name = "  采购  O'Brien 2024-12-25 23:59!.pdf";
        let source = format!("{directory}/{name}");
        let dest = format!("{directory}/dist/{name}");
        let outcome = async {
            client
                .execute_command(&sh_with_args(
                    r#"mkdir -p "$1/dist" && printf "%s" "%PDF-1.7" > "$2""#,
                    &[&directory, &source],
                ))
                .await?;
            let info = crate::os_detect::detect_os(&client).await;
            let listing = client
                .execute_command(&info.list_files_cmd(&directory))
                .await?;
            let entry = listing
                .lines()
                .filter_map(parse_ls_long_line)
                .find(|entry| entry.name.ends_with(".pdf"))
                .ok_or_else(|| anyhow::anyhow!("PDF missing from parsed listing: {listing}"))?;
            assert_eq!(entry.name, name);

            copy_remote_path(&client, &format!("{directory}/{}", entry.name), &dest)
                .await
                .map_err(anyhow::Error::msg)?;
            client
                .execute_command(&sh_with_args(r#"cmp "$1" "$2""#, &[&source, &dest]))
                .await?;

            let error = copy_remote_path(&client, &source, &format!("{directory}/missing/{name}"))
                .await
                .expect_err("copy should fail when the destination parent is missing");
            assert!(error.contains("No such file or directory"), "{error}");

            let folder = format!("{directory}/release");
            let folder_dest = format!("{directory}/dist/release");
            client
                .execute_command(&sh_with_args(
                    r#"mkdir "$1" && cp -- "$2" "$1/""#,
                    &[&folder, &source],
                ))
                .await?;
            copy_remote_path(&client, &folder, &folder_dest)
                .await
                .map_err(anyhow::Error::msg)?;
            let error = copy_remote_path(&client, &folder, &folder_dest)
                .await
                .expect_err("pasting a folder twice should report a directory conflict");
            assert!(
                error.contains("Destination is an existing directory"),
                "{error}"
            );
            client
                .execute_command(&sh_with_args(
                    r#"if [ -e "$1/release" ]; then exit 1; fi"#,
                    &[&folder_dest],
                ))
                .await?;

            let literal_name = "quote' and backslash!\\\n";
            let old_path = format!("{directory}/{literal_name}");
            client
                .execute_command(&sh_with_args(r#"printf data > "$1""#, &[&old_path]))
                .await?;
            let new_path = format!("{directory}/moved");
            client
                .execute_command(&exact_remote_file_command("mv", &old_path, &new_path))
                .await?;
            let conflict = client
                .execute_command(&exact_remote_file_command("mv", &new_path, &folder_dest))
                .await
                .expect_err("moving to an existing directory must fail");
            assert!(conflict
                .to_string()
                .contains("Destination is an existing directory"));
            client
                .execute_command(&sh_with_args(r#"test -f "$1""#, &[&new_path]))
                .await?;
            assert_eq!(
                client
                    .execute_command("sh -c 'printf stdout; printf stderr >&2'")
                    .await?,
                "stdout"
            );
            Ok::<(), anyhow::Error>(())
        }
        .await;
        let _ = client
            .execute_command(&sh_with_args(r#"rm -rf -- "$1""#, &[scratch]))
            .await;
        outcome.unwrap();
    }

    #[test]
    fn kill_arguments_accept_only_numeric_pids_and_known_signals() {
        assert_eq!(validate_kill_args("42", None).unwrap(), (42, "15"));
        assert_eq!(validate_kill_args("42", Some("9")).unwrap(), (42, "9"));
        assert_eq!(validate_kill_args(" 42 ", Some("2")).unwrap(), (42, "2"));
        assert!(validate_kill_args("not-a-pid", None).is_err());
        assert!(validate_kill_args("42", Some("SIGTERM")).is_err());
        assert!(validate_kill_args("42; rm -rf /", None).is_err());
        assert!(validate_kill_args("42", Some("15; rm -rf /")).is_err());
    }
}

#[cfg(test)]
mod active_connection_parse_tests {
    use super::parse_active_connections;

    /// A non-root `ss -tunp` row is `Netid State Recv-Q Send-Q Local Peer` —
    /// six tokens, no Process column (the process column only appears for
    /// sockets the user owns). Both addresses must land in the right fields.
    #[test]
    fn ss_row_without_process_column() {
        // `ss -tunp` (no -a) lists established sockets only; TIME-WAIT is a
        // socket without a process, so neither row has a Process column.
        let output = "\
udp   ESTAB  0      0      10.0.0.5:51678        10.0.0.9:53
tcp   ESTAB  0      0      10.0.0.5:22          10.0.0.9:54321
tcp   TIME-WAIT 0    0     10.0.0.5:41234       10.0.0.9:443";
        let rows = parse_active_connections(output, true);
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0].state, "ESTAB");
        assert_eq!(rows[1].protocol, "tcp");
        assert_eq!(rows[1].state, "ESTAB");
        assert_eq!(rows[1].local_address, "10.0.0.5:22");
        assert_eq!(rows[1].remote_address, "10.0.0.9:54321");
        assert_eq!(rows[1].pid_program, "");
        assert_eq!(rows[2].state, "TIME-WAIT");
        assert_eq!(rows[2].remote_address, "10.0.0.9:443");
    }

    /// A row truncated before the peer address has five tokens. Reading
    /// `parts[5]` on it used to abort the process (`panic = "abort"`); the
    /// parser must skip it instead.
    #[test]
    fn truncated_five_token_ss_row_is_skipped() {
        let output = "tcp ESTAB 0 0 10.0.0.5:22";
        assert!(parse_active_connections(output, true).is_empty());
    }

    /// Root (or socket-owning) sessions get the trailing Process column. A
    /// socket shared by two processes prints two `users:((...))` groups, so
    /// everything after the peer must be joined, not truncated to one token.
    #[test]
    fn ss_process_column_is_kept_in_full() {
        let output = "tcp ESTAB 0 0 10.0.0.5:22 10.0.0.9:54321 users:((\"sshd\",pid=123,fd=4)) users:((\"sshd\",pid=124,fd=5))";
        let rows = parse_active_connections(output, true);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].state, "ESTAB");
        assert_eq!(
            rows[0].pid_program,
            "users:((\"sshd\",pid=123,fd=4)) users:((\"sshd\",pid=124,fd=5))"
        );
    }

    /// `netstat -tunp` puts State in column 5 and PID/program in columns 6+ —
    /// the opposite of `ss`. BusyBox prints a program name containing spaces
    /// (`19/sshd: pi [priv]`), which must be joined back together.
    #[test]
    fn netstat_tcp_row_with_multi_token_program() {
        let output = "tcp        0      0 172.17.0.2:22           192.168.65.1:40802      ESTABLISHED 19/sshd: pi [priv]";
        let rows = parse_active_connections(output, false);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].protocol, "tcp");
        assert_eq!(rows[0].local_address, "172.17.0.2:22");
        assert_eq!(rows[0].remote_address, "192.168.65.1:40802");
        assert_eq!(rows[0].state, "ESTABLISHED");
        assert_eq!(rows[0].pid_program, "19/sshd: pi [priv]");
    }

    /// Connected UDP rows on Linux still print a state.
    #[test]
    fn netstat_udp_row_with_established_state() {
        let output = "udp        0      0 172.17.0.2:54000        1.1.1.1:53              ESTABLISHED 19/sshd";
        let rows = parse_active_connections(output, false);
        assert_eq!(rows[0].state, "ESTABLISHED");
        assert_eq!(rows[0].pid_program, "19/sshd");
    }

    /// BSD/macOS UDP rows have five tokens and no state or PID column.
    #[test]
    fn netstat_bsd_udp_row_has_no_state_or_pid() {
        let output = "udp4       0      0 0.0.0.0.68            *.*";
        let rows = parse_active_connections(output, false);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].local_address, "0.0.0.0.68");
        assert_eq!(rows[0].state, "");
        assert_eq!(rows[0].pid_program, "");
    }

    /// BSD/macOS TCP rows carry a state but no PID column, and spell
    /// `FIN_WAIT_1` with an underscore. Missing the spelling would leave the
    /// state empty and fold the state token into `pid_program`.
    #[test]
    fn netstat_bsd_state_spelling_is_recognized() {
        let output = "tcp4       0      0 1.2.3.4.22            5.6.7.8.1234          FIN_WAIT_1";
        let rows = parse_active_connections(output, false);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].state, "FIN_WAIT_1");
        assert_eq!(rows[0].pid_program, "");
    }

    /// A netstat row truncated before the peer address is skipped.
    #[test]
    fn truncated_netstat_row_is_skipped() {
        let output = "tcp 0 0 10.0.0.5:22";
        assert!(parse_active_connections(output, false).is_empty());
    }

    /// The commands strip their own headers, so real input starts at a data
    /// row. Headers are tolerated defensively: a wrapper that echoes context
    /// (`-l`'s "Active Internet connections", macOS's `Proto/ID` line) must
    /// not produce a bogus connection.
    #[test]
    fn headers_blank_lines_and_short_rows_are_skipped() {
        let ss = "\
Netid State  Recv-Q Send-Q Local-Address:Port Peer-Address:Port

tcp ESTAB 0 0
tcp ESTAB 0 0 10.0.0.5:22 10.0.0.9:54321";
        assert_eq!(parse_active_connections(ss, true).len(), 1);

        let netstat = "\
Active Internet connections (only servers)
Proto Recv-Q Send-Q Local Address Foreign Address State PID/Program name
Proto/ID  Flags  Local Address  Foreign Address  (state)
tcp 0 0 0.0.0.0:22 0.0.0.0:* LISTEN 1/sshd
tcp 0";
        assert_eq!(parse_active_connections(netstat, false).len(), 1);
    }
}

// ── Custom font storage ────────────────────────────────────────────────
//
// Uploaded fonts live under `<app_data_dir>/custom-fonts/` instead of the
// webview's IndexedDB, so they survive webview data resets and stay inside the
// app's private data directory. `catalog.json` maps a content id to its display
// label; each font body is a raw file named by the hash of its id. Ids are produced
// by the frontend (SHA-256 of the bytes, or a legacy family name) and stored
// verbatim, so saved terminal/editor selections keep resolving after the
// migration off IndexedDB.

const CUSTOM_FONT_DIR: &str = "custom-fonts";
const CUSTOM_FONT_CATALOG: &str = "catalog.json";
const CUSTOM_FONT_MAX_UPLOAD_ID: usize = 128;
const CUSTOM_FONT_MAX_LABEL: usize = 512;

// Serialize threads before taking the per-directory OS lock. Separate app
// processes must also agree on the catalog and migration marker.
static CUSTOM_FONT_LOCK: Mutex<()> = Mutex::new(());

struct CustomFontStorageGuard {
    // Closing the file releases its lock. Keep the lockfile itself in place:
    // unlinking it would let another process lock a different inode.
    _file: std::fs::File,
    _thread: std::sync::MutexGuard<'static, ()>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct CustomFontEntry {
    pub id: String,
    pub label: String,
}

#[derive(Default, Serialize, Deserialize)]
struct CustomFontCatalog {
    #[serde(default)]
    fonts: Vec<CustomFontEntry>,
    // Committed with the catalog so a delayed migration from another webview
    // cannot overwrite a native change, even before localStorage catches up.
    #[serde(default)]
    legacy_migrated: bool,
    #[serde(default)]
    hashed_filenames: bool,
}

#[derive(Deserialize)]
pub struct LegacyCustomFont {
    id: String,
    label: String,
    data: String,
}

struct CustomFontStore {
    root: std::path::PathBuf,
}

// A body is only published once its catalog entry commits. Keep this guard
// inside the storage lock so a failed attempt cannot delete a later import.
#[derive(Default)]
struct PendingFontBodies(Vec<std::path::PathBuf>);

impl PendingFontBodies {
    fn write(&mut self, path: std::path::PathBuf, data: &[u8]) -> Result<(), String> {
        let exists = path
            .try_exists()
            .map_err(|e| format!("Failed to inspect the custom font file: {e}"))?;
        write_atomic(&path, data)?;
        if !exists {
            self.0.push(path);
        }
        Ok(())
    }

    fn commit(
        mut self,
        store: &CustomFontStore,
        catalog: &mut CustomFontCatalog,
    ) -> Result<(), String> {
        store.write_catalog(catalog)?;
        self.0.clear();
        Ok(())
    }
}

impl Drop for PendingFontBodies {
    fn drop(&mut self) {
        for path in &self.0 {
            let _ = std::fs::remove_file(path);
        }
    }
}

impl CustomFontStore {
    fn for_app(app: &tauri::AppHandle) -> Result<Self, String> {
        let dir = app
            .path()
            .app_data_dir()
            .map_err(|e| format!("Cannot resolve the app data directory: {e}"))?;
        let dev_url = if tauri::is_dev() {
            app.config().build.dev_url.as_ref()
        } else {
            None
        };
        Ok(Self::in_app_data(&dir, dev_url))
    }

    // Even a status query can wait for another process to finish a migration.
    // Keep the OS lock, file I/O and base64 conversion off the window thread.
    async fn run<T: Send + 'static>(
        self,
        operation: impl FnOnce(&Self) -> Result<T, String> + Send + 'static,
    ) -> Result<T, String> {
        tauri::async_runtime::spawn_blocking(move || operation(&self))
            .await
            .map_err(|e| format!("Custom font operation could not complete: {e}"))?
    }

    // A dev server and the packaged app share an identifier but have distinct
    // IndexedDB origins. An empty dev migration must never commit the packaged
    // origin's marker. Paths and queries (including popups) share one origin.
    fn in_app_data(dir: &std::path::Path, dev_url: Option<&tauri::Url>) -> Self {
        let root = match dev_url {
            Some(url) => dir
                .join("custom-fonts-dev")
                .join(Self::digest(&url.origin().ascii_serialization())),
            None => dir.join(CUSTOM_FONT_DIR),
        };
        Self { root }
    }

    fn digest(value: &str) -> String {
        openssl::sha::sha256(value.as_bytes())
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect()
    }

    fn files_dir(&self) -> std::path::PathBuf {
        self.root.join("fonts")
    }

    fn catalog_path(&self) -> std::path::PathBuf {
        self.root.join(CUSTOM_FONT_CATALOG)
    }

    fn lock(&self) -> Result<CustomFontStorageGuard, String> {
        let thread = CUSTOM_FONT_LOCK
            .lock()
            .map_err(|_| "Custom font storage lock is poisoned")?;
        std::fs::create_dir_all(&self.root)
            .map_err(|e| format!("Failed to create the custom font directory: {e}"))?;
        let file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(self.root.join("storage.lock"))
            .map_err(|e| format!("Failed to open the custom font storage lock: {e}"))?;
        file.lock()
            .map_err(|e| format!("Failed to lock custom font storage: {e}"))?;
        Ok(CustomFontStorageGuard {
            _file: file,
            _thread: thread,
        })
    }

    /// Hash the exact id, not the display label or the font bytes. Lowercase
    /// hex stays distinct on case-insensitive disks and fits even for long v1 ids.
    fn font_path(&self, id: &str) -> std::path::PathBuf {
        self.files_dir().join(format!("{}.bin", Self::digest(id)))
    }

    /// Ids come from the webview and are stored verbatim, but they must never
    /// contain a path separator or control character.
    fn valid_id(id: &str) -> bool {
        !id.is_empty()
            && id != "."
            && id != ".."
            && id.chars().all(|c| !c.is_control() && c != '/' && c != '\\')
    }

    fn read_catalog(&self) -> Result<CustomFontCatalog, String> {
        match std::fs::read_to_string(self.catalog_path()) {
            Ok(text) => {
                let mut catalog: CustomFontCatalog = serde_json::from_str(&text)
                    .map_err(|e| format!("Custom font catalog is corrupt: {e}"))?;
                if !catalog.hashed_filenames {
                    self.upgrade_filenames(&mut catalog)?;
                }
                Ok(catalog)
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(CustomFontCatalog::default()),
            Err(e) => Err(format!("Failed to read the custom font catalog: {e}")),
        }
    }

    // Early app-data builds used base64 names. Two of those names may alias
    // on disk, so copy every referenced body before removing any old name.
    fn upgrade_filenames(&self, catalog: &mut CustomFontCatalog) -> Result<(), String> {
        use base64::engine::general_purpose::URL_SAFE_NO_PAD;
        let mut old_paths = Vec::new();
        let mut pending = PendingFontBodies::default();
        for font in &catalog.fonts {
            if font.id.len() > CUSTOM_FONT_MAX_UPLOAD_ID {
                continue; // The previous app-data format rejected these ids.
            }
            let name = URL_SAFE_NO_PAD.encode(font.id.as_bytes());
            let old = self.files_dir().join(format!("font-{name}.bin"));
            let bytes = match std::fs::read(&old) {
                Ok(bytes) => bytes,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(e) => return Err(format!("Failed to read the previous custom font: {e}")),
            };
            let dest = self.font_path(&font.id);
            if !dest.is_file() {
                pending.write(dest, &bytes)?;
            }
            old_paths.push(old);
        }
        pending.commit(self, catalog)?;
        for old in old_paths {
            let _ = std::fs::remove_file(old);
        }
        Ok(())
    }

    fn write_catalog(&self, catalog: &mut CustomFontCatalog) -> Result<(), String> {
        catalog.hashed_filenames = true;
        catalog
            .fonts
            .sort_by(|a, b| a.label.cmp(&b.label).then(a.id.cmp(&b.id)));
        let text = serde_json::to_string_pretty(catalog)
            .map_err(|e| format!("Failed to encode the custom font catalog: {e}"))?;
        write_atomic(&self.catalog_path(), text.as_bytes())
    }

    fn migration_complete(&self) -> Result<bool, String> {
        let _guard = self.lock()?;
        Ok(self.read_catalog()?.legacy_migrated)
    }

    fn list(&self) -> Result<Vec<CustomFontEntry>, String> {
        let _guard = self.lock()?;
        let mut fonts = self.read_catalog()?.fonts;
        // Drop metadata whose file disappeared (manual cleanup, failed write).
        fonts.retain(|font| self.font_path(&font.id).is_file());
        fonts.sort_by(|a, b| a.label.cmp(&b.label).then(a.id.cmp(&b.id)));
        Ok(fonts)
    }

    fn write_font(
        &self,
        catalog: &mut CustomFontCatalog,
        pending: &mut PendingFontBodies,
        id: &str,
        label: &str,
        data: &[u8],
    ) -> Result<(), String> {
        if !Self::valid_id(id) {
            return Err("Invalid custom font id".into());
        }
        if label.trim().is_empty() {
            return Err("Invalid custom font label".into());
        }
        let path = self.font_path(id);
        // A retry may meet an already committed entry from an earlier build.
        // Never overwrite its body while a later catalog write can still fail.
        if catalog.fonts.iter().any(|font| font.id == id) && path.is_file() {
            return Ok(());
        }
        pending.write(path, data)?;
        match catalog.fonts.iter_mut().find(|font| font.id == id) {
            Some(font) => font.label = label.to_string(),
            None => catalog.fonts.push(CustomFontEntry {
                id: id.to_string(),
                label: label.to_string(),
            }),
        }
        Ok(())
    }

    fn store(&self, id: &str, label: &str, data: &[u8]) -> Result<String, String> {
        if id.len() > CUSTOM_FONT_MAX_UPLOAD_ID || !Self::valid_id(id) {
            return Err("Invalid custom font id".into());
        }
        let _guard = self.lock()?;
        let mut catalog = self.read_catalog()?;
        // A different webview may have imported or deleted this content since
        // the caller last loaded the catalog. The first live entry wins.
        if let Some(entry) = catalog.fonts.iter().find(|font| font.id == id) {
            if self.font_path(id).is_file() {
                return Ok(entry.label.clone());
            }
        }
        let label = label.trim();
        if label.len() > CUSTOM_FONT_MAX_LABEL {
            return Err("Invalid custom font label".into());
        }
        let mut pending = PendingFontBodies::default();
        self.write_font(&mut catalog, &mut pending, id, label, data)?;
        pending.commit(self, &mut catalog)?;
        Ok(label.to_owned())
    }

    fn migrate(&self, fonts: Vec<LegacyCustomFont>) -> Result<(), String> {
        let _guard = self.lock()?;
        let mut catalog = self.read_catalog()?;
        if catalog.legacy_migrated {
            return Ok(());
        }
        let mut pending = PendingFontBodies::default();
        for font in fonts {
            let bytes = BASE64
                .decode(font.data.as_bytes())
                .map_err(|e| format!("Custom font data is not valid base64: {e}"))?;
            self.write_font(&mut catalog, &mut pending, &font.id, &font.label, &bytes)?;
        }
        catalog.legacy_migrated = true;
        pending.commit(self, &mut catalog)
    }

    fn read(&self, id: &str) -> Result<Vec<u8>, String> {
        if !Self::valid_id(id) {
            return Err("Invalid custom font id".into());
        }
        let _guard = self.lock()?;
        if !self.read_catalog()?.fonts.iter().any(|font| font.id == id) {
            return Err(format!("Custom font {id} is unavailable"));
        }
        std::fs::read(self.font_path(id))
            .map_err(|e| format!("Custom font {id} is unavailable: {e}"))
    }

    fn delete(&self, ids: &[String]) -> Result<(), String> {
        let _guard = self.lock()?;
        let mut catalog = self.read_catalog()?;
        for id in ids {
            if !Self::valid_id(id) {
                return Err("Invalid custom font id".into());
            }
            match std::fs::remove_file(self.font_path(id)) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(format!("Failed to delete custom font {id}: {e}")),
            }
        }
        catalog
            .fonts
            .retain(|font| !ids.iter().any(|id| id == &font.id));
        self.write_catalog(&mut catalog)
    }
}

/// Write a file atomically: a sibling temp file is renamed over the target so a
/// crash never leaves a half-written font or catalog behind.
fn write_atomic(path: &std::path::Path, bytes: &[u8]) -> Result<(), String> {
    use std::io::Write;
    write_atomic_with(path, |file| file.write_all(bytes))
}

fn write_atomic_with(
    path: &std::path::Path,
    write: impl FnOnce(&mut std::fs::File) -> std::io::Result<()>,
) -> Result<(), String> {
    let parent = path.parent().ok_or("Invalid custom font storage path")?;
    std::fs::create_dir_all(parent)
        .map_err(|e| format!("Failed to create the custom font directory: {e}"))?;
    // The guard removes even partially written files on write, sync or persist errors.
    let mut tmp = tempfile::NamedTempFile::new_in(parent)
        .map_err(|e| format!("Failed to create the temporary custom font file: {e}"))?;
    write(tmp.as_file_mut())
        .and_then(|()| tmp.as_file().sync_all())
        .map_err(|e| format!("Failed to write the custom font file: {e}"))?;
    tmp.persist(path)
        .map_err(|e| format!("Failed to replace the custom font file: {e}"))?;
    Ok(())
}

/// Also available to read-only viewers, even when localStorage is full.
#[tauri::command]
pub async fn custom_font_migration_complete(app: tauri::AppHandle) -> Result<bool, String> {
    CustomFontStore::for_app(&app)?
        .run(CustomFontStore::migration_complete)
        .await
}

/// List the font catalog stored in the app data directory.
#[tauri::command]
pub async fn custom_font_list(app: tauri::AppHandle) -> Result<Vec<CustomFontEntry>, String> {
    CustomFontStore::for_app(&app)?
        .run(CustomFontStore::list)
        .await
}

/// Read one font body as base64 so the webview can register a `FontFace`.
#[tauri::command]
pub async fn custom_font_read(app: tauri::AppHandle, id: String) -> Result<String, String> {
    CustomFontStore::for_app(&app)?
        .run(move |store| Ok(BASE64.encode(store.read(&id)?)))
        .await
}

/// Import a font by content id and return the label committed on disk.
#[tauri::command]
pub async fn custom_font_store(
    app: tauri::AppHandle,
    id: String,
    label: String,
    data: String,
) -> Result<String, String> {
    CustomFontStore::for_app(&app)?
        .run(move |store| {
            let bytes = BASE64
                .decode(data.as_bytes())
                .map_err(|e| format!("Custom font data is not valid base64: {e}"))?;
            store.store(&id, &label, &bytes)
        })
        .await
}

/// Commit one legacy snapshot before any other webview can replay it.
#[tauri::command]
pub async fn custom_font_migrate(
    app: tauri::AppHandle,
    fonts: Vec<LegacyCustomFont>,
) -> Result<(), String> {
    CustomFontStore::for_app(&app)?
        .run(move |store| store.migrate(fonts))
        .await
}

/// Delete font bodies and their catalog entries.
#[tauri::command]
pub async fn custom_font_delete(app: tauri::AppHandle, ids: Vec<String>) -> Result<(), String> {
    CustomFontStore::for_app(&app)?
        .run(move |store| store.delete(&ids))
        .await
}

#[cfg(test)]
mod custom_font_storage_tests {
    use super::*;

    fn store_at(dir: &std::path::Path) -> CustomFontStore {
        CustomFontStore::in_app_data(dir, None)
    }

    #[tokio::test]
    async fn font_operations_wait_for_storage_on_a_blocking_worker() {
        let dir = tempfile::tempdir().unwrap();
        let caller = std::thread::current().id();
        let (worker, entries) = store_at(dir.path())
            .run(|store| Ok((std::thread::current().id(), store.list()?)))
            .await
            .unwrap();
        assert_ne!(worker, caller);
        assert!(entries.is_empty());
    }

    #[test]
    fn empty_dev_migration_cannot_consume_the_packaged_webviews_legacy_fonts() {
        let dir = tempfile::tempdir().unwrap();
        let dev_store = |url: &str| {
            CustomFontStore::in_app_data(dir.path(), Some(&tauri::Url::parse(url).unwrap()))
        };
        let dev = dev_store("http://localhost:1420/");
        let packaged = store_at(dir.path());
        dev.migrate(Vec::new()).unwrap();
        assert!(dev_store("http://localhost:1420/?mode=file-viewer")
            .migration_complete()
            .unwrap());
        assert!(!dev_store("http://localhost:1421/")
            .migration_complete()
            .unwrap());
        assert!(!packaged.migration_complete().unwrap());

        packaged.migrate(vec![legacy_font("shared", 1)]).unwrap();
        assert_eq!(packaged.read("shared").unwrap(), vec![1]);
        assert!(dev.list().unwrap().is_empty());
        dev.store("shared", "Dev", &[2]).unwrap();
        assert_eq!(dev.read("shared").unwrap(), vec![2]);
        packaged.delete(&["shared".into()]).unwrap();
        assert_eq!(dev.read("shared").unwrap(), vec![2]);
        assert_eq!(packaged.root, dir.path().join("custom-fonts"));
    }

    struct FontTestProcess(std::process::Child);

    impl Drop for FontTestProcess {
        fn drop(&mut self) {
            // A failed assertion must not leave a worker blocked on the lock.
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    #[test]
    #[ignore = "subprocess entry point for all_font_operations_share_an_interprocess_lock"]
    fn custom_font_process_worker() {
        let Ok(root) = std::env::var("RSHELL_CUSTOM_FONT_TEST_ROOT") else {
            return;
        };
        let action = std::env::var("RSHELL_CUSTOM_FONT_TEST_ACTION").unwrap();
        let dir = std::path::Path::new(&root);
        let store = store_at(dir);
        std::fs::write(dir.join(format!("ready-{action}")), b"").unwrap();
        match action.as_str() {
            "status" => {
                store.migration_complete().unwrap();
            }
            "list" => {
                store.list().unwrap();
            }
            "read" => {
                assert_eq!(store.read("readable").unwrap(), vec![1]);
            }
            "store" => {
                store.store("new", "New", &[2]).unwrap();
            }
            "migrate" => {
                store.migrate(vec![legacy_font("legacy", 3)]).unwrap();
            }
            "delete" => {
                store.delete(&["deleted".into()]).unwrap();
            }
            _ => panic!("Unknown font test action: {action}"),
        }
        std::fs::write(dir.join(format!("finished-{action}")), b"").unwrap();
    }

    #[test]
    fn all_font_operations_share_an_interprocess_lock() {
        use std::time::{Duration, Instant};

        let dir = tempfile::tempdir().unwrap();
        let store = store_at(dir.path());
        store.store("readable", "Readable", &[1]).unwrap();
        store.store("deleted", "Deleted", &[9]).unwrap();
        let guard = store.lock().unwrap();
        let module = module_path!().split_once("::").unwrap().1;
        let worker = format!("{module}::custom_font_process_worker");
        let actions = ["status", "list", "read", "store", "migrate", "delete"];
        let mut children: Vec<_> = actions
            .iter()
            .map(|action| {
                FontTestProcess(
                    std::process::Command::new(std::env::current_exe().unwrap())
                        .args(["--exact", &worker, "--ignored", "--nocapture"])
                        .env("RSHELL_CUSTOM_FONT_TEST_ROOT", dir.path())
                        .env("RSHELL_CUSTOM_FONT_TEST_ACTION", action)
                        .stdout(std::process::Stdio::null())
                        .spawn()
                        .unwrap(),
                )
            })
            .collect();
        let deadline = Instant::now() + Duration::from_secs(15);
        for (action, child) in actions.iter().zip(&mut children) {
            while !dir.path().join(format!("ready-{action}")).exists() {
                assert!(
                    child.0.try_wait().unwrap().is_none(),
                    "{action} exited early"
                );
                assert!(Instant::now() < deadline, "{action} did not become ready");
                std::thread::sleep(Duration::from_millis(10));
            }
        }
        // Each worker has reached its actual storage operation in a separate
        // process. None may return while this process owns the storage lock.
        std::thread::sleep(Duration::from_millis(250));
        let returned_while_locked: Vec<_> = actions
            .iter()
            .filter(|action| dir.path().join(format!("finished-{action}")).exists())
            .copied()
            .collect();
        drop(guard);
        let deadline = Instant::now() + Duration::from_secs(15);
        for (action, child) in actions.iter().zip(&mut children) {
            loop {
                if let Some(status) = child.0.try_wait().unwrap() {
                    assert!(status.success(), "{action} worker failed: {status}");
                    break;
                }
                assert!(Instant::now() < deadline, "{action} worker did not finish");
                std::thread::sleep(Duration::from_millis(10));
            }
        }
        assert!(
            returned_while_locked.is_empty(),
            "operations bypassed the interprocess lock: {returned_while_locked:?}"
        );
        assert_eq!(store.read("readable").unwrap(), vec![1]);
        assert_eq!(store.read("new").unwrap(), vec![2]);
        assert_eq!(store.read("legacy").unwrap(), vec![3]);
        assert!(store.read("deleted").is_err());
        assert_eq!(store.list().unwrap().len(), 3);
        assert!(store.read_catalog().unwrap().legacy_migrated);
    }

    #[test]
    fn rejects_ids_that_could_escape_the_font_directory() {
        for id in ["", ".", "..", "../escape", "a/b", "a\\b", "a\u{0}b"] {
            assert!(!CustomFontStore::valid_id(id), "id {id:?} must be rejected");
        }
        // Legacy v1 ids are sanitized family names, spaces and all.
        for id in ["rshell-font-0123abcd", "Legacy Mono", "等宽字体"] {
            assert!(CustomFontStore::valid_id(id), "id {id:?} must be accepted");
        }
    }

    #[test]
    fn stores_lists_and_reads_font_bytes_with_the_same_id() {
        let dir = tempfile::tempdir().unwrap();
        let store = store_at(dir.path());
        store
            .store("rshell-font-aa", "My Font", &[1, 2, 3])
            .unwrap();
        assert_eq!(
            store.list().unwrap(),
            vec![CustomFontEntry {
                id: "rshell-font-aa".into(),
                label: "My Font".into()
            }]
        );
        assert_eq!(store.read("rshell-font-aa").unwrap(), vec![1, 2, 3]);
    }

    #[test]
    fn duplicate_import_returns_the_first_label_until_the_font_is_deleted() {
        let dir = tempfile::tempdir().unwrap();
        let store = store_at(dir.path());
        let other = store_at(dir.path());
        assert_eq!(store.store("id-1", "First", &[1]).unwrap(), "First");
        assert_eq!(other.store("id-1", "Renamed", &[1]).unwrap(), "First");
        assert_eq!(
            store.list().unwrap(),
            vec![CustomFontEntry {
                id: "id-1".into(),
                label: "First".into()
            }]
        );
        other.delete(&["id-1".into()]).unwrap();
        assert_eq!(store.store("id-1", "Restored", &[1]).unwrap(), "Restored");
        assert_eq!(other.read("id-1").unwrap(), vec![1]);
        assert_eq!(other.list().unwrap()[0].label, "Restored");
    }

    #[test]
    fn catalog_survives_a_new_store_instance() {
        let dir = tempfile::tempdir().unwrap();
        store_at(dir.path()).store("id-2", "On Disk", &[9]).unwrap();
        assert_eq!(store_at(dir.path()).list().unwrap()[0].label, "On Disk");
    }

    #[test]
    fn delete_removes_the_file_and_catalog_entry_and_tolerates_missing_ids() {
        let dir = tempfile::tempdir().unwrap();
        let store = store_at(dir.path());
        store.store("id-a", "A", &[1]).unwrap();
        store.store("id-b", "B", &[2]).unwrap();
        store.delete(&["id-a".into(), "missing".into()]).unwrap();
        assert_eq!(
            store.list().unwrap(),
            vec![CustomFontEntry {
                id: "id-b".into(),
                label: "B".into()
            }]
        );
        assert!(!store.font_path("id-a").exists());
    }

    fn legacy_font(id: &str, byte: u8) -> LegacyCustomFont {
        LegacyCustomFont {
            id: id.into(),
            label: id.into(),
            data: BASE64.encode([byte]),
        }
    }

    #[test]
    fn late_migration_cannot_restore_a_native_deletion_or_replace_a_native_import() {
        let dir = tempfile::tempdir().unwrap();
        let store = store_at(dir.path());
        store
            .migrate(vec![legacy_font("deleted", 1), legacy_font("replaced", 2)])
            .unwrap();
        store
            .delete(&["deleted".into(), "replaced".into()])
            .unwrap();
        store.store("replaced", "New import", &[3]).unwrap();

        let reopened = store_at(dir.path());
        reopened
            .migrate(vec![legacy_font("deleted", 1), legacy_font("replaced", 2)])
            .unwrap();

        assert!(!reopened.font_path("deleted").exists());
        assert_eq!(reopened.list().unwrap()[0].label, "New import");
        assert_eq!(reopened.read("replaced").unwrap(), vec![3]);
    }

    #[test]
    fn unsuccessful_migration_does_not_commit_the_cutover() {
        let dir = tempfile::tempdir().unwrap();
        let store = store_at(dir.path());
        let mut malformed = legacy_font("second", 2);
        malformed.data = "! not base64".into();

        assert!(store
            .migrate(vec![legacy_font("first", 1), malformed])
            .is_err());
        assert!(!store.read_catalog().unwrap().legacy_migrated);
        assert!(store.list().unwrap().is_empty());
        assert!(!store.font_path("first").exists());

        store
            .migrate(vec![legacy_font("first", 1), legacy_font("second", 2)])
            .unwrap();
        assert!(store.read_catalog().unwrap().legacy_migrated);
        assert_eq!(store.read("second").unwrap(), vec![2]);
    }

    #[test]
    fn failed_catalog_publish_rolls_back_new_bodies_and_preserves_existing_bytes() {
        let dir = tempfile::tempdir().unwrap();
        let store = store_at(dir.path());
        store.store("existing", "Existing", &[1]).unwrap();
        {
            let _guard = store.lock().unwrap();
            let mut catalog = store.read_catalog().unwrap();
            let mut pending = PendingFontBodies::default();
            for (id, byte) in [("existing", 9), ("new", 2), ("another", 3)] {
                store
                    .write_font(&mut catalog, &mut pending, id, id, &[byte])
                    .unwrap();
            }
            // Fault the actual catalog rename after all body writes succeeded.
            let saved = store.root.join("saved-catalog");
            std::fs::rename(store.catalog_path(), &saved).unwrap();
            std::fs::create_dir(store.catalog_path()).unwrap();
            assert!(store.font_path("new").is_file());
            assert!(pending.commit(&store, &mut catalog).is_err());
            assert!(!store.font_path("new").exists());
            assert!(!store.font_path("another").exists());
            std::fs::remove_dir(store.catalog_path()).unwrap();
            std::fs::rename(saved, store.catalog_path()).unwrap();
        }
        assert_eq!(store.read("existing").unwrap(), [1]);
        assert_eq!(store.list().unwrap().len(), 1);
        store.store("new", "Retry", &[2]).unwrap();
        assert_eq!(store.read("new").unwrap(), [2]);
    }

    #[test]
    fn partial_write_failures_leave_no_temporary_files_and_can_retry() {
        use std::io::Write;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(CUSTOM_FONT_CATALOG);
        write_atomic(&path, b"previous").unwrap();
        for _ in 0..2 {
            let result = write_atomic_with(&path, |file| {
                file.write_all(b"partial")?;
                Err(std::io::Error::other("simulated quota exhaustion"))
            });
            assert!(result.unwrap_err().contains("simulated quota exhaustion"));
            assert_eq!(std::fs::read(&path).unwrap(), b"previous");
            assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
        }
        write_atomic(&path, b"updated").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"updated");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn failed_font_write_keeps_the_published_catalog_and_can_retry() {
        let dir = tempfile::tempdir().unwrap();
        let store = store_at(dir.path());
        store.store("existing", "Existing", &[9]).unwrap();
        let published = std::fs::read(store.catalog_path()).unwrap();
        // A directory at the second destination fails the actual rename after
        // the first file was copied, without depending on OS permission rules.
        std::fs::create_dir(store.font_path("second")).unwrap();

        assert!(store
            .migrate(vec![legacy_font("first", 1), legacy_font("second", 2)])
            .is_err());
        assert_eq!(std::fs::read(store.catalog_path()).unwrap(), published);
        assert!(!store.font_path("first").exists());
        assert!(!store.read_catalog().unwrap().legacy_migrated);
        assert_eq!(store.list().unwrap()[0].id, "existing");
        assert_eq!(store.list().unwrap().len(), 1);

        std::fs::remove_dir(store.font_path("second")).unwrap();
        let reopened = store_at(dir.path());
        reopened
            .migrate(vec![legacy_font("first", 1), legacy_font("second", 2)])
            .unwrap();
        assert!(reopened.read_catalog().unwrap().legacy_migrated);
        assert_eq!(reopened.list().unwrap().len(), 3);
        assert_eq!(reopened.read("first").unwrap(), vec![1]);
        assert_eq!(reopened.read("second").unwrap(), vec![2]);
        assert_eq!(reopened.read("existing").unwrap(), vec![9]);
    }

    #[test]
    fn migration_preserves_legacy_uuid_and_exact_bytes_with_a_localized_label() {
        let dir = tempfile::tempdir().unwrap();
        let store = store_at(dir.path());
        let id = "rshell-font-12345678-1234-4abc-8def-123456789abc";
        let bytes = [0, 1, 127, 128, 254, 255];
        // The frontend supplies its existing localized default for a legacy
        // whitespace-only label; the original key and body must stay intact.
        store
            .migrate(vec![LegacyCustomFont {
                id: id.into(),
                label: "自定义字体".into(),
                data: BASE64.encode(bytes),
            }])
            .unwrap();

        let reopened = store_at(dir.path());
        assert_eq!(
            reopened.list().unwrap(),
            vec![CustomFontEntry {
                id: id.into(),
                label: "自定义字体".into(),
            }]
        );
        assert_eq!(reopened.read(id).unwrap(), bytes);
        assert!(reopened.read_catalog().unwrap().legacy_migrated);
    }

    #[test]
    fn migration_preserves_nonblank_legacy_labels_but_new_imports_still_trim() {
        let dir = tempfile::tempdir().unwrap();
        let store = store_at(dir.path());
        store
            .migrate(vec![LegacyCustomFont {
                id: "legacy".into(),
                label: "  Ordinary  ".into(),
                data: BASE64.encode([1]),
            }])
            .unwrap();
        assert_eq!(store.list().unwrap()[0].label, "  Ordinary  ");

        store.store("new", "  New import  ", &[2]).unwrap();
        assert_eq!(
            store
                .list()
                .unwrap()
                .into_iter()
                .find(|font| font.id == "new")
                .unwrap()
                .label,
            "New import"
        );
    }

    #[test]
    fn another_windows_delayed_snapshot_is_ignored_after_cutover_and_delete() {
        let dir = tempfile::tempdir().unwrap();
        let window_a = store_at(dir.path());
        let window_b = store_at(dir.path());
        let (snapshot_taken, snapshot_ready) = std::sync::mpsc::channel();
        let (resume, proceed) = std::sync::mpsc::channel();
        let delayed = std::thread::spawn(move || {
            let snapshot = vec![legacy_font("old", 1)];
            snapshot_taken.send(()).unwrap();
            proceed.recv().unwrap();
            window_b.migrate(snapshot)
        });
        snapshot_ready.recv().unwrap();

        window_a.migrate(vec![legacy_font("old", 1)]).unwrap();
        window_a.delete(&["old".into()]).unwrap();
        window_a.store("new", "New import", &[2]).unwrap();
        resume.send(()).unwrap();
        delayed.join().unwrap().unwrap();

        let reopened = store_at(dir.path());
        assert!(reopened.read("old").is_err());
        assert_eq!(reopened.list().unwrap().len(), 1);
        assert_eq!(reopened.list().unwrap()[0].id, "new");
        assert_eq!(reopened.read("new").unwrap(), vec![2]);
        assert!(reopened.read_catalog().unwrap().legacy_migrated);
    }

    #[test]
    fn migration_keeps_case_fold_collisions_and_long_legacy_ids_distinct() {
        let dir = tempfile::tempdir().unwrap();
        let store = store_at(dir.path());
        // "AAG" and "AAa" previously used QUFH and QUFh on disk. Even on a
        // case-sensitive test machine the two paths must differ after folding.
        assert!(!store
            .font_path("AAG")
            .to_string_lossy()
            .eq_ignore_ascii_case(&store.font_path("AAa").to_string_lossy()));
        let long = "A".repeat(240);
        store
            .migrate(vec![
                legacy_font("AAG", 1),
                legacy_font("AAa", 2),
                legacy_font(&long, 3),
            ])
            .unwrap();
        let reopened = store_at(dir.path());
        assert_eq!(reopened.read("AAG").unwrap(), [1]);
        assert_eq!(reopened.read("AAa").unwrap(), [2]);
        assert_eq!(reopened.read(&long).unwrap(), [3]);
        assert!(reopened
            .list()
            .unwrap()
            .iter()
            .any(|f| f.id == long && f.label == long));
        reopened.delete(&["AAG".into(), long.clone()]).unwrap();
        assert_eq!(reopened.read("AAa").unwrap(), [2]);
        assert!(reopened.read(&long).is_err());
        assert_eq!(reopened.list().unwrap().len(), 1);
    }

    #[test]
    fn reads_catalogs_written_before_the_native_migration_marker() {
        let dir = tempfile::tempdir().unwrap();
        let store = store_at(dir.path());
        // The first app-data implementation used base64url("existing").
        let old = store.files_dir().join("font-ZXhpc3Rpbmc.bin");
        write_atomic(&old, &[1]).unwrap();
        write_atomic(
            &store.catalog_path(),
            br#"{"fonts":[{"id":"existing","label":"Existing"}]}"#,
        )
        .unwrap();

        assert_eq!(store.read("existing").unwrap(), vec![1]);
        assert!(!old.exists());
        assert!(!store.read_catalog().unwrap().legacy_migrated);
        store.migrate(Vec::new()).unwrap();

        let catalog = store.read_catalog().unwrap();
        assert!(catalog.legacy_migrated);
        assert!(catalog.hashed_filenames);
        assert_eq!(catalog.fonts[0].id, "existing");
        assert_eq!(store.read("existing").unwrap(), vec![1]);
    }

    #[test]
    fn list_hides_metadata_whose_file_is_gone() {
        let dir = tempfile::tempdir().unwrap();
        let store = store_at(dir.path());
        store.store("id-c", "C", &[3]).unwrap();
        std::fs::remove_file(store.font_path("id-c")).unwrap();
        assert!(store.list().unwrap().is_empty());
    }
}

#[cfg(test)]
mod login_request_tests {
    use super::{manual_route, proxy_config_tests::request, Policy};
    use serde_json::json;

    #[test]
    fn resolve_active_fields_once_before_building_a_route() {
        let mut req = request(None);
        req.password = None;
        req.jump_hosts = Some(serde_json::from_value(json!([
            {"host":"gateway","username":"ops","port":22,"authMethod":"password","loginPolicy":"manual"},
            {"host":"proxy","username":"ops","port":22,"authMethod":"publickey"}
        ])).unwrap());
        req.identity.sealed_secrets = [
            ("password".into(), "target".into()),
            ("password.0".into(), "hop".into()),
            ("passphrase.1".into(), "key".into()),
        ]
        .into();
        assert!(manual_route(
            &req.identity,
            false,
            req.jump_hosts.as_deref(),
            None
        ));
        req.open_saved(|v| Ok(format!("opened-{v}"))).unwrap();
        assert_eq!(req.password.as_deref(), Some("opened-target"));
        let hops = req.jump_hosts.unwrap();
        assert_eq!(hops[0].password.as_deref(), Some("opened-hop"));
        assert_eq!(hops[1].passphrase.as_deref(), Some("opened-key"));
        assert!(req.identity.sealed_secrets.is_empty());
    }

    #[test]
    fn unreadable_secrets_stop_preflight_and_do_not_report_the_secret() {
        for field in ["password", "proxyPassword", "tunnelPassword", "passphrase"] {
            let mut req = request(Some("http"));
            req.password = None;
            req.tunnel_enabled = Some(field == "tunnelPassword");
            if field == "passphrase" {
                req.auth_method = "publickey".into();
            }
            req.identity
                .sealed_secrets
                .insert(field.into(), "sensitive".into());
            let error = req
                .open_saved(|_| Err("keychain details".into()))
                .unwrap_err();
            assert_eq!(error, field);
        }
    }

    #[test]
    fn never_infer_storage_origin_from_a_typed_secret_or_replace_it_silently() {
        let mut req = request(None);
        for secret in ["", "v1:looks:sealed"] {
            req.password = Some(secret.into());
            req.open_saved(|_| panic!("typed input reached the vault"))
                .unwrap();
            assert_eq!(req.password.as_deref(), Some(secret));
        }
        req.identity
            .sealed_secrets
            .insert("password".into(), "conflict".into());
        assert!(req
            .open_saved(|_| panic!("ambiguous input reached the vault"))
            .is_err());
    }

    #[test]
    fn ordered_hops_override_legacy_policy_and_menu_default_is_overridable() {
        let mut req = request(None);
        req.identity.tunnel_login_policy = Some(Policy::Manual);
        assert!(manual_route(&req.identity, false, None, Some(true)));
        assert!(!manual_route(&req.identity, false, Some(&[]), Some(true)));
        assert!(manual_route(&req.identity, true, None, None));
        req.identity.login_policy = Some(Policy::Auto);
        assert!(!manual_route(&req.identity, true, None, None));
    }
}
