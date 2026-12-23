pub mod auto_auth;
#[cfg(all(test, unix))]
mod bitwarden_e2e;
pub(crate) mod forwarding;
pub(crate) mod monitor;
pub(crate) mod passphrase_store;
#[cfg(test)]
mod ssh_import_e2e;

use crate::proxy::ProxyConfig;
use crate::ssh_config::AddressFamily;
use anyhow::Result;
use forwarding::RemoteForwards;
use russh::client::{ChannelOpenHandle, Msg, Session};
use russh::keys::*;
use russh::*;
use russh_sftp::client::SftpSession;
use serde::{Deserialize, Serialize};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

mod pty;
pub use pty::{PtyEnd, PtyRead, PtySession};
pub(crate) mod auth_prompt;
mod auth_transport;
pub(crate) mod login;
#[cfg(test)]
mod login_tests;
pub(crate) mod remote_shell;

/// Preferred host-key algorithms advertised to the server, ordered from most to
/// least preferred.  The legacy `ssh-rsa` (SHA-1) entry is kept so that older
/// servers that only offer bare-RSA host keys are still reachable. In russh
/// 0.63 these are `ssh_key::Algorithm` values; all of them are implemented
/// natively (the old `openssl` feature is gone).
pub static PREFERRED_HOST_KEY_ALGOS: &[Algorithm] = &[
    Algorithm::Ed25519,
    Algorithm::Ecdsa {
        curve: EcdsaCurve::NistP256,
    },
    Algorithm::Ecdsa {
        curve: EcdsaCurve::NistP521,
    },
    Algorithm::Rsa {
        hash: Some(HashAlg::Sha256),
    },
    Algorithm::Rsa {
        hash: Some(HashAlg::Sha512),
    },
    Algorithm::Rsa { hash: None },
];

/// SSH channel flow-control receive window for every connection we open and
/// every channel we open on it. russh's default (2 MiB) caps download
/// throughput at window/RTT — roughly 21 MB/s on a 100 ms path no matter how
/// many SFTP reads are pipelined. 32 MiB covers a 100 MB/s × 0.1 s
/// bandwidth-delay product with ~3.2× headroom and is what the SFTP read
/// pipeline in `sftp_transfer` sizes itself against (`READ_WINDOW_BYTES`).
/// This is receive credit per RFC 4254 §5.2 — not preallocated memory — and
/// it only affects the download direction, so raising it unilaterally is
/// protocol-safe. Applied to all three `client::Config` sites: the direct
/// connection ([`SshClient::connect`]), the jump-host outer channel
/// ([`connect_via_ssh_tunnel`]) and the standalone SFTP connection
/// (`sftp_client::StandaloneSftpClient::connect`).
pub(crate) const CHANNEL_WINDOW_SIZE: u32 = 32 * 1024 * 1024;

const SHELL_VERSION_PROBE: &str = r#"printf '__RSHELL_BASH_VERSION__%s' "${BASH_VERSION-}"; printf '__RSHELL_ZSH_VERSION__%s' "${ZSH_VERSION-}""#;
const TMUX_PROBE: &str =
    r#"sh -c 'test -z "$TMUX" && command -v tmux >/dev/null && echo __RSHELL_TMUX__'"#;
const TMUX_MARKER: &str = "__RSHELL_TMUX__";

/// Accept only an opaque, device-generated token. Connection names, hosts,
/// usernames and arbitrary shell commands must never reach the exec request.
fn tmux_command(token: &str) -> Option<String> {
    if token.len() != 32 || !token.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    // -A atomically attaches or creates without detaching other clients.
    // Recover a login shell even if tmux failed after the availability probe.
    Some(format!(
        r#"sh -c 'tmux new-session -A -s rshell-{token} || exec "${{SHELL:-/bin/sh}}" -l'"#
    ))
}

const BASH_VERSION_MARKER: &str = "__RSHELL_BASH_VERSION__";
const ZSH_VERSION_MARKER: &str = "__RSHELL_ZSH_VERSION__";
// In zsh substitution patterns, an unescaped leading % or # anchors the match.
const SHELL_INTEGRATION_PREFIX: &str = r#" stty echo; __rshell_report_cwd(){ local p=${PWD//\%/%25}; p=${p// /%20}; p=${p//\#/%23}; p=${p//\?/%3F}; printf '\033]7;file://%s%s\033\\' "${HOSTNAME:-localhost}" "$p"; }; "#;
const SHELL_INTEGRATION_SUFFIX: &str = "printf '\\r\\033[2K'\n";

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct BashVersion {
    pub(crate) major: u32,
    pub(crate) minor: u32,
}

/// Login shell family that supports the OSC 7 cwd integration.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RemoteShell {
    Bash(BashVersion),
    Zsh,
}

pub(crate) fn bash_version_from_probe(output: &str) -> Option<BashVersion> {
    let version = output.rsplit_once(BASH_VERSION_MARKER)?.1.trim();
    let mut parts = version.split('.');
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next()?.parse().ok()?;
    Some(BashVersion { major, minor })
}

pub(crate) fn zsh_version_from_probe(output: &str) -> Option<&str> {
    let version = output.rsplit_once(ZSH_VERSION_MARKER)?.1.trim();
    let version = version.split_whitespace().next()?;
    (!version.is_empty()).then_some(version)
}

/// Detect Bash or zsh from the combined version probe. Bash is checked first
/// so a shell that exports both variables (unusual, but possible) keeps the
/// Bash integration.
pub(crate) fn remote_shell_from_probe(output: &str) -> Option<RemoteShell> {
    if let Some(version) = bash_version_from_probe(output) {
        return Some(RemoteShell::Bash(version));
    }
    zsh_version_from_probe(output).map(|_| RemoteShell::Zsh)
}

pub(crate) fn bash_shell_integration_command(version: BashVersion) -> Vec<u8> {
    let prompt_command = if version >= (BashVersion { major: 5, minor: 1 }) {
        r#"if declare -p PROMPT_COMMAND &>/dev/null; then PROMPT_COMMAND=("${PROMPT_COMMAND[@]}" __rshell_report_cwd); else PROMPT_COMMAND=(__rshell_report_cwd); fi; "#
    } else {
        r#"if [[ -n ${PROMPT_COMMAND-} ]]; then PROMPT_COMMAND+=$'\n__rshell_report_cwd'; else PROMPT_COMMAND=__rshell_report_cwd; fi; "#
    };

    format!(
        "{}{}{}",
        SHELL_INTEGRATION_PREFIX, prompt_command, SHELL_INTEGRATION_SUFFIX
    )
    .into_bytes()
}

/// zsh has no `PROMPT_COMMAND`; the standard hook array is `precmd_functions`,
/// which zsh runs before every prompt regardless of the prompt theme.
pub(crate) fn zsh_shell_integration_command() -> Vec<u8> {
    format!(
        "{}precmd_functions+=(__rshell_report_cwd); {}",
        SHELL_INTEGRATION_PREFIX, SHELL_INTEGRATION_SUFFIX
    )
    .into_bytes()
}

pub(crate) fn shell_integration_command(shell: RemoteShell) -> Vec<u8> {
    match shell {
        RemoteShell::Bash(version) => bash_shell_integration_command(version),
        RemoteShell::Zsh => zsh_shell_integration_command(),
    }
}

/// Compression algorithms to advertise, ordered so zlib is preferred over none.
///
/// Order matters: russh negotiates the first algorithm that the server also
/// lists, so zlib must come before none for compression to actually take
/// effect. `zlib@openssh.com` covers servers using OpenSSH's "delayed"
/// compression. Requires russh's `flate2` feature, which is enabled by default.
pub fn compression_preferences(enabled: bool) -> &'static [russh::compression::Name] {
    if enabled {
        &[
            russh::compression::ZLIB,
            russh::compression::ZLIB_LEGACY,
            russh::compression::NONE,
        ]
    } else {
        &[russh::compression::NONE]
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SshConfig {
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth_method: AuthMethod,
    /// A menu gateway accepts only a PTY, independently of the login method.
    #[serde(default)]
    pub terminal_only: bool,
    /// Enable zlib compression negotiation (default: false, matching the UI/OpenSSH).
    pub compression: bool,
    /// Keepalive interval in seconds. `None` disables keepalive.
    pub keepalive_interval: Option<u64>,
    /// Max missed keepalive replies before the connection is closed.
    pub keepalive_max: Option<u32>,
    /// Optional HTTP/SOCKS proxy tunnel. `None` connects directly.
    pub proxy: Option<ProxyConfig>,
    /// Optional SSH jump host (bastion) to route the connection through.
    /// `None` connects directly (or via the proxy when one is set).
    pub tunnel: Option<TunnelConfig>,
    /// Host-key policy for this connection and its jump host (`AcceptNew`
    /// names the one hop it applies to).
    #[serde(default)]
    pub host_key_policy: HostKeyPolicy,
    /// Require an already trusted key for the target, independently of Settings.
    #[serde(default)]
    pub require_known_host_key: bool,
    /// TCP/SSH handshake timeout in seconds. `None` in the request keeps the
    /// historical hard-coded default; the Settings "Connection Timeout"
    /// slider overrides it per launch.
    #[serde(default = "default_connect_timeout")]
    pub connect_timeout: u64,
    /// Optional X11 forwarding configuration. `None`/absent = X11 disabled
    /// (backwards compatible via serde default).
    #[serde(default)]
    pub x11: Option<crate::x11::X11Config>,
}

impl SshConfig {
    /// Compare the complete route, credentials and transport settings. Only the
    /// UI attempt nonce is irrelevant to an already authenticated transport.
    /// Keep this value transient: it contains credentials and must not be logged.
    pub(crate) fn reuse_key(&self) -> Result<serde_json::Value> {
        fn clear_attempt(auth: &mut AuthMethod) {
            if let AuthMethod::AutoKey { options } = auth {
                options.attempt_id.clear();
            }
        }
        let mut config = self.clone();
        clear_attempt(&mut config.auth_method);
        let mut hop = config.tunnel.as_mut();
        while let Some(tunnel) = hop {
            clear_attempt(&mut tunnel.auth_method);
            hop = tunnel.via.as_deref_mut();
        }
        Ok(serde_json::to_value(config)?)
    }
}

fn default_connect_timeout() -> u64 {
    3
}

/// Minimum budget for the authentication phase. The connect timeout covers
/// DNS + TCP + key exchange, which the client controls end to end;
/// authentication additionally pays for server-side work r-shell cannot see
/// (PAM modules, reverse-DNS when sshd has `UseDNS yes`, OpenSSH's constant
/// rejection delays), so it gets at least this many seconds even when the
/// connect timeout is left at its 3 s default.
pub(crate) const MIN_AUTH_TIMEOUT_SECS: u64 = 10;

/// The authentication deadline for a connection: the user's connect-timeout
/// setting, never below [`MIN_AUTH_TIMEOUT_SECS`].
pub(crate) fn auth_timeout_for(connect_timeout_secs: u64) -> Duration {
    Duration::from_secs(connect_timeout_secs.max(MIN_AUTH_TIMEOUT_SECS))
}

/// Upper bound on keyboard-interactive prompt rounds. Bastions with a password
/// plus a one-time code use one or two; more than that is a server loop.
const MAX_KEYBOARD_INTERACTIVE_ROUNDS: usize = 4;

/// Agent-backed logins may wait on the user approving the request in a
/// password manager (Bitwarden, 1Password), so they get a longer deadline.
pub(crate) fn auth_timeout_for_method(timeout: Duration, method: &AuthMethod) -> Duration {
    match method {
        AuthMethod::AutoKey { options } if auto_auth::uses_agent(options) => {
            timeout.max(auto_auth::AGENT_APPROVAL_TIMEOUT)
        }
        _ => timeout,
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum AuthMethod {
    ManagedKey {
        id: String,
        revision: u64,
        #[serde(skip)]
        runtime: Option<crate::managed_keys::ManagedAuth>,
    },
    AutoKey {
        options: auto_auth::AutoKeyOptions,
    },
    Password {
        password: String,
    },
    /// Ask the server for challenges directly. Answers are scoped to one round.
    KeyboardInteractive,
    PublicKey {
        key_path: String,
        passphrase: Option<String>,
    },
}

/// The connection and endpoint that the authentication challenge belongs to.
#[derive(Clone)]
pub(crate) struct AuthPromptContext {
    pub(super) sink: auth_prompt::PromptSink,
    watch: Option<auth_transport::Watch>,
    pub(super) host: String,
    pub(super) port: u16,
}

/// An intermediate SSH server (jump host / bastion) used to tunnel the SSH
/// connection to its final target.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TunnelConfig {
    #[serde(default)]
    pub via: Option<Box<TunnelConfig>>,
    #[serde(default)]
    pub options: Option<JumpConnectionOptions>,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth_method: AuthMethod,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct JumpConnectionOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub address_family: Option<AddressFamily>,
    #[serde(default)]
    pub require_known_host_key: bool,
    pub connect_timeout: Option<u64>,
    pub compression: bool,
    pub keepalive_interval: Option<u64>,
    pub keepalive_max: Option<u32>,
}

/// Default hard ceiling for a single non-interactive command. Monitoring
/// polls and other short probes share this path via
/// [`SshClient::execute_command`]; a command that never exits must not block
/// the caller (and, through the read guard, every later disconnect) forever.
///
/// Long-running, user-initiated reads (large file previews, log searches)
/// call [`SshClient::execute_command_with_timeout`] with their own budget —
/// a fixed 60 s cap turned a supported 20 MB preview into a timeout error on
/// slow links.
pub(crate) const DEFAULT_COMMAND_TIMEOUT_SECS: u64 = 60;
const COMMAND_TIMEOUT: Duration = Duration::from_secs(DEFAULT_COMMAND_TIMEOUT_SECS);

/// Grace period for sending SSH_MSG_CHANNEL_CLOSE on teardown paths.
const CHANNEL_CLOSE_GRACE: Duration = Duration::from_secs(5);

/// Close a channel with a bounded wait.
///
/// `Channel::close()` delivers the close message through the session's send
/// channel; a session task wedged on a stalled transport can block that send
/// forever — the very hang the surrounding deadlines exist to prevent. Every
/// teardown-path close goes through this so a dying session cannot take the
/// calling task with it.
///
/// The stall branch (session task wedged, mpsc buffer full) needs a hung
/// transport to reproduce and has no unit test; the test suite covers the
/// normal-return path only through Docker-gated live-server tests.
pub(crate) async fn bounded_channel_close(channel: &Channel<Msg>) {
    if tokio::time::timeout(CHANNEL_CLOSE_GRACE, channel.close())
        .await
        .is_err()
    {
        tracing::debug!("channel close timed out; dropping the handle instead");
    }
}

/// Hard ceiling on collected stdout for a single command. A `cat` of a huge
/// file used to grow this buffer without limit.
///
/// This sits above the 20 MB image-preview contract in
/// `read_remote_file_base64`: a 20 MB file is transferred as base64
/// (~26.7 MiB), and a smaller cap would turn a supported preview into a
/// "command output exceeded" error.
const MAX_COMMAND_OUTPUT_BYTES: usize = 32 * 1024 * 1024;

/// Would appending `incoming_len` bytes to `current_len` exceed the cap?
/// Saturating arithmetic keeps the check safe for absurd lengths.
fn output_exceeds_cap(current_len: usize, incoming_len: usize) -> bool {
    current_len.saturating_add(incoming_len) > MAX_COMMAND_OUTPUT_BYTES
}

/// Keep error messages readable without echoing a whole command line.
fn summarize_command(command: &str) -> String {
    const MAX_CHARS: usize = 120;
    let mut summary: String = command.chars().take(MAX_CHARS).collect();
    if command.chars().count() > MAX_CHARS {
        summary.push('…');
    }
    summary
}

pub struct SshClient {
    session: Option<Arc<client::Handle<Client>>>,
    remote_forwards: RemoteForwards,
    /// The configuration this client connected with, kept so bulk transfers
    /// can dial additional independent SSH connections (parallel segmented
    /// upload — bbcp/Globus style). `None` until `connect` succeeds.
    config: Option<SshConfig>,
    extra_connections: login::Expansion,
    /// X11 dispatcher registry shared with the russh Handler. Populated in
    /// new(); read by create_pty_session to register per-session senders.
    x11_registry: Arc<crate::x11::X11DispatcherRegistry>,
    /// The stored X11 config, captured at connect time so create_pty_session
    /// can read it without the caller re-passing it.
    x11_config: Option<crate::x11::X11Config>,
}

/// How the server's host key is checked. Set per connection from the
/// "Host Key Verification" switch in Settings, plus a one-shot escalation.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum HostKeyPolicy {
    /// Verify against known_hosts; record unknown hosts; refuse a changed key.
    #[default]
    Strict,
    /// OpenSSH StrictHostKeyChecking yes. Verify without modifying known_hosts.
    KnownHostsOnly,
    /// Like `Strict`, but a changed key of exactly this `host:port` replaces
    /// the recorded one. Sent only after the user confirmed that key in the
    /// "host key changed" dialog; every other hop stays `Strict`.
    AcceptNew { host: String, port: u16 },
    /// Do not verify at all (the settings switch is off).
    Off,
}

impl HostKeyPolicy {
    /// Whether a changed key for `host:port` may replace the recorded one.
    fn accepts_new_key_for(&self, host: &str, port: u16) -> bool {
        matches!(self, Self::AcceptNew { host: h, port: p } if h == host && *p == port)
    }

    /// The policy kept for later dials of the same connection: `AcceptNew`
    /// is a one-shot and must not outlive the connect it was confirmed for.
    pub(crate) fn after_connect(&self) -> Self {
        match self {
            Self::AcceptNew { .. } => Self::Strict,
            other => other.clone(),
        }
    }
}

/// A refused connection because the recorded key for the host differs.
/// Carried inside the `anyhow` error so `ssh_connect` can hand the details
/// to the UI, which offers to trust the new key.
#[derive(Debug, Clone, Serialize, thiserror::Error)]
#[error("HOST KEY CHANGED for {host}:{port}. The server presented key {fingerprint} which does not match the one recorded at line {line} of {file}. This can mean a man-in-the-middle attack; the connection was refused.")]
pub struct HostKeyChanged {
    pub host: String,
    pub port: u16,
    pub fingerprint: String,
    pub algorithm: String,
    pub line: usize,
    pub file: String,
}

/// Why the handler refused a key.
#[derive(Debug, Clone)]
enum HostKeyRejection {
    Changed(HostKeyChanged),
    Other(String),
}

/// Slot the handler fills when it rejects a server key, so the connect path
/// can report *why* instead of russh's generic "unknown key" error.
#[derive(Clone, Default)]
pub struct HostKeyReport(Arc<std::sync::Mutex<Option<HostKeyRejection>>>);

impl HostKeyReport {
    fn set(&self, rejection: HostKeyRejection) {
        *self.0.lock().unwrap_or_else(|e| e.into_inner()) = Some(rejection);
    }

    /// The stored rejection if the handler set one (a `HostKeyChanged` stays
    /// downcastable through the `anyhow` chain), else `fallback`.
    pub fn explain_or(&self, fallback: anyhow::Error) -> anyhow::Error {
        match self.0.lock().unwrap_or_else(|e| e.into_inner()).take() {
            Some(HostKeyRejection::Changed(changed)) => anyhow::Error::new(changed),
            Some(HostKeyRejection::Other(message)) => anyhow::anyhow!(message),
            None => fallback,
        }
    }
}

// Where OpenSSH keeps the user's known hosts on every platform, including
// Windows (`%USERPROFILE%\.ssh\known_hosts`). Sharing the file means a host
// already trusted from the command line needs no new decision here.
//
// Not `russh_keys::check_known_hosts`: on Windows that looks in `~/ssh/`
// (no dot), which OpenSSH for Windows does not use.
#[cfg(test)]
tokio::task_local! { static TEST_KNOWN_HOSTS: PathBuf; }

pub fn default_known_hosts_path() -> Option<PathBuf> {
    #[cfg(test)]
    if let Ok(path) = TEST_KNOWN_HOSTS.try_with(Clone::clone) {
        return Some(path);
    }
    dirs::home_dir().map(|home| home.join(".ssh").join("known_hosts"))
}

/// Remove the given lines from the known_hosts file at `path`, numbered the
/// way russh reports them: 1-based, `#` comment lines not counted (see
/// `known_host_keys_path` in russh's known_hosts.rs).
pub(crate) fn forget_known_host_lines(path: &Path, lines: &[usize]) -> std::io::Result<()> {
    let content = match std::fs::read_to_string(path) {
        Ok(content) => content,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e),
    };
    let mut number = 0;
    let kept: Vec<&str> = content
        .lines()
        .filter(|line| {
            if line.starts_with('#') {
                return true;
            }
            number += 1;
            !lines.contains(&number)
        })
        .collect();
    let mut rewritten = kept.join("\n");
    if !rewritten.is_empty() {
        rewritten.push('\n');
    }
    std::fs::write(path, rewritten)
}

/// Result of checking a server key against a known_hosts file.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum HostKeyVerdict {
    /// The recorded key for this host:port matches.
    Known,
    /// A matching key was required but no key was recorded.
    Unknown,
    /// No key was recorded for this host:port; it has now been recorded
    /// (trust on first use).
    Learned,
    /// The recorded key differed and, because the user confirmed it, was
    /// replaced with the presented one.
    Replaced,
}

/// Check the recorded key without adding or replacing an entry.
fn check_recorded_host_key(
    host: &str,
    port: u16,
    key: &PublicKey,
    path: &Path,
) -> std::result::Result<bool, russh::keys::Error> {
    match check_known_hosts_path(host, port, key, path) {
        // russh only compares keys of the presented algorithm, so a host
        // recorded with another key type looks unknown. Treat that as a
        // changed key: otherwise an impostor could offer just a key type the
        // user never recorded and be trusted on first use.
        Ok(false) => {
            let recorded = russh::keys::known_hosts::known_host_keys_path(host, port, path)?;
            match recorded.first() {
                Some((line, _)) => Err(russh::keys::Error::KeyChanged { line: *line }),
                None => Ok(false),
            }
        }
        other => other,
    }
}

fn reject_revoked_host_key(host: &str, port: u16, key: &PublicKey, path: &Path) -> Result<()> {
    use anyhow::Context;
    use openssl::{hash::MessageDigest, pkey::PKey, sign::Signer};
    use ssh_key::known_hosts::HostPatterns;
    use std::io::{BufRead, BufReader};

    // Russh's known_hosts lookup skips marker lines. Check revocations before
    // accepting an otherwise matching key under StrictHostKeyChecking yes.
    let file =
        std::fs::File::open(path).with_context(|| format!("Could not read {}", path.display()))?;
    let hostname = host.to_ascii_lowercase();
    let endpoint = if port == 22 {
        hostname
    } else {
        format!("[{hostname}]:{port}")
    };
    for (index, line) in BufReader::new(file).lines().enumerate() {
        let line = line.with_context(|| format!("Could not read {}", path.display()))?;
        let mut fields = line.split_ascii_whitespace();
        if fields.next() != Some("@revoked") {
            continue;
        }
        let (Some(patterns), Some(encoded_key)) = (fields.next(), fields.nth(1)) else {
            continue;
        };
        let Ok(revoked) = parse_public_key_base64(encoded_key) else {
            continue;
        };
        if revoked.key_data() != key.key_data() {
            continue;
        }

        let matches = match patterns.parse::<HostPatterns>() {
            Ok(HostPatterns::Patterns(patterns)) => {
                crate::ssh_config::host_matches(&patterns, &endpoint)
            }
            Ok(HostPatterns::HashedName { salt, hash }) => {
                let hmac = PKey::hmac(&salt)?;
                let mut signer = Signer::new(MessageDigest::sha1(), &hmac)?;
                signer.sign_oneshot_to_vec(endpoint.as_bytes())? == hash
            }
            Err(_) => continue,
        };
        anyhow::ensure!(
            !matches,
            "HOST KEY REVOKED for {host}:{port}. The key is marked revoked at line {} of {}.",
            index + 1,
            path.display()
        );
    }
    Ok(())
}

/// Verify a host key, learning it on first use or replacing it after confirmation.
pub(crate) fn verify_host_key(
    host: &str,
    port: u16,
    key: &PublicKey,
    path: &Path,
    accept_new: bool,
) -> std::result::Result<HostKeyVerdict, russh::keys::Error> {
    match check_recorded_host_key(host, port, key, path) {
        Ok(true) => Ok(HostKeyVerdict::Known),
        Ok(false) => {
            russh::keys::known_hosts::learn_known_hosts_path(host, port, key, path)?;
            Ok(HostKeyVerdict::Learned)
        }
        Err(russh::keys::Error::KeyChanged { .. }) if accept_new => {
            // Drop every record russh matched for the host — hashed `|1|…`
            // lines included — so the replacement is the only one left and
            // the next strict check recognises it.
            let stale = russh::keys::known_hosts::known_host_keys_path(host, port, path)?;
            let stale: Vec<usize> = stale.into_iter().map(|(line, _)| line).collect();
            forget_known_host_lines(path, &stale)?;
            russh::keys::known_hosts::learn_known_hosts_path(host, port, key, path)?;
            Ok(HostKeyVerdict::Replaced)
        }
        Err(e) => Err(e),
    }
}

/// russh client handler: verifies the server's host key against the user's
/// known_hosts before authentication proceeds.
pub struct Client {
    host: String,
    port: u16,
    remote_forwards: RemoteForwards,
    /// `None` when the home directory cannot be located; every key is then
    /// refused rather than silently trusted.
    known_hosts: Option<PathBuf>,
    policy: HostKeyPolicy,
    report: HostKeyReport,
    host_key_check: Option<auth_transport::HostKeyCheck>,
    /// Registry this handler routes inbound X11 channels into. Exactly ONE
    /// handler per connection owns the live registry (the main connection's
    /// handler, which shares `SshClient`'s registry); every other handler
    /// (jump-host outer session, bulk-transfer dials, standalone SFTP) gets a
    /// fresh empty one so stray inbound X11 channels can never be routed
    /// across sessions.
    x11_registry: Arc<crate::x11::X11DispatcherRegistry>,
}

impl Client {
    /// Handler for `host:port` using the OpenSSH known_hosts file.
    ///
    /// `x11_registry` decides where inbound X11 channels go: pass the shared
    /// registry of the owning [`SshClient`] only for the main terminal
    /// connection; pass a fresh [`X11DispatcherRegistry::new`] everywhere
    /// else (jump host, bulk dials, standalone SFTP).
    pub fn new(
        host: &str,
        port: u16,
        policy: HostKeyPolicy,
        x11_registry: Arc<crate::x11::X11DispatcherRegistry>,
    ) -> (Self, HostKeyReport) {
        Self::with_known_hosts(host, port, default_known_hosts_path(), policy, x11_registry)
    }

    /// Handler with an explicit known_hosts location (tests).
    pub fn with_known_hosts(
        host: &str,
        port: u16,
        known_hosts: Option<PathBuf>,
        policy: HostKeyPolicy,
        x11_registry: Arc<crate::x11::X11DispatcherRegistry>,
    ) -> (Self, HostKeyReport) {
        let report = HostKeyReport::default();
        (
            Self {
                host: host.to_string(),
                port,
                known_hosts,
                policy,
                report: report.clone(),
                host_key_check: None,
                x11_registry,
                remote_forwards: RemoteForwards::default(),
            },
            report,
        )
    }
}

/// A fresh, empty X11 dispatcher registry for handlers that must never
/// receive inbound X11 channels (jump hop, bulk dials, standalone SFTP).
/// Inbound X11 channels arriving on such a handler are rejected with
/// `AdministrativelyProhibited` — never routed into another session.
pub(crate) fn fresh_x11_registry() -> Arc<crate::x11::X11DispatcherRegistry> {
    Arc::new(crate::x11::X11DispatcherRegistry::new())
}

impl client::Handler for Client {
    type Error = russh::Error;

    fn check_server_key(
        &mut self,
        server_public_key: &russh::keys::PublicKeyOrCertificate,
    ) -> impl Future<Output = Result<bool, Self::Error>> + Send {
        // russh 0.63 hands us either a bare host key or a certificate. r-shell
        // never advertises certificate algorithms, so a server should always
        // present a bare key; a certificate is refused rather than silently
        // trusted against known_hosts semantics it doesn't match.
        let presented = match server_public_key {
            russh::keys::PublicKeyOrCertificate::PublicKey { key, .. } => Some(key.clone()),
            russh::keys::PublicKeyOrCertificate::Certificate(_) => None,
        };
        async move {
            let check = self.host_key_check.take();
            let Some(presented) = presented else {
                tracing::error!(
                    "Server for {}:{} presented a certificate instead of a host key; refusing",
                    self.host,
                    self.port
                );
                self.report.set(HostKeyRejection::Other(format!(
                    "Server {}:{} presented a host certificate, which r-shell does not verify against known_hosts. The connection was refused.",
                    self.host, self.port
                )));
                return Ok(false);
            };
            if self.policy == HostKeyPolicy::Off {
                tracing::warn!(
                    "Host key verification is disabled in Settings; accepting {}:{} unverified",
                    self.host,
                    self.port
                );
                return Ok(true);
            }
            let Some(path) = &self.known_hosts else {
                self.report.set(HostKeyRejection::Other(format!(
                    "Refusing to connect to {}:{}: cannot locate the home directory to read ~/.ssh/known_hosts.",
                    self.host, self.port
                )));
                return Ok(false);
            };
            let fingerprint = presented.fingerprint(HashAlg::Sha256).to_string();
            let verdict = if self.policy == HostKeyPolicy::KnownHostsOnly {
                check_recorded_host_key(&self.host, self.port, &presented, path).map(|known| {
                    if known {
                        HostKeyVerdict::Known
                    } else {
                        HostKeyVerdict::Unknown
                    }
                })
            } else {
                let accept_new = self.policy.accepts_new_key_for(&self.host, self.port);
                verify_host_key(&self.host, self.port, &presented, path, accept_new)
            };
            match verdict {
                Ok(HostKeyVerdict::Known) if self.policy == HostKeyPolicy::KnownHostsOnly => {
                    match reject_revoked_host_key(&self.host, self.port, &presented, path) {
                        Ok(()) => Ok(true),
                        Err(error) => {
                            self.report.set(HostKeyRejection::Other(error.to_string()));
                            Ok(false)
                        }
                    }
                }
                Ok(HostKeyVerdict::Known) => Ok(true),
                Ok(HostKeyVerdict::Unknown) => {
                    self.report.set(HostKeyRejection::Other(format!(
                        "Refusing to connect to {}:{}: StrictHostKeyChecking yes requires an existing matching host key in {}.",
                        self.host, self.port, path.display()
                    )));
                    Ok(false)
                }
                Ok(HostKeyVerdict::Learned) => {
                    tracing::info!(
                        "Host key for {}:{} was not in {}; recorded it (trust on first use). Fingerprint: {}",
                        self.host,
                        self.port,
                        path.display(),
                        fingerprint
                    );
                    Ok(true)
                }
                Ok(HostKeyVerdict::Replaced) => {
                    tracing::warn!(
                        "Host key for {}:{} replaced in {} on the user's confirmation. New fingerprint: {}",
                        self.host,
                        self.port,
                        path.display(),
                        fingerprint
                    );
                    Ok(true)
                }
                Err(russh::keys::Error::KeyChanged { line }) => {
                    let changed = HostKeyChanged {
                        host: self.host.clone(),
                        port: self.port,
                        fingerprint,
                        algorithm: presented.algorithm().to_string(),
                        line,
                        file: path.display().to_string(),
                    };
                    if self.policy != HostKeyPolicy::KnownHostsOnly {
                        if let Some(check) = check {
                            let (approve, approved) = tokio::sync::oneshot::channel();
                            if check.send((changed, approve)).is_err() || approved.await.is_err() {
                                return Ok(false);
                            }
                            // This approval is bound to this exact key and handshake.
                            // No accept-new policy is retained or forwarded to other hops.
                            if let Err(error) =
                                verify_host_key(&self.host, self.port, &presented, path, true)
                            {
                                self.report.set(HostKeyRejection::Other(error.to_string()));
                                return Ok(false);
                            }
                            return Ok(true);
                        }
                    }
                    self.report
                        .set(if self.policy == HostKeyPolicy::KnownHostsOnly {
                            HostKeyRejection::Other(changed.to_string())
                        } else {
                            HostKeyRejection::Changed(changed)
                        });
                    Ok(false)
                }
                Err(e) => {
                    // Fail closed: an unreadable or malformed known_hosts must not
                    // turn into silent trust.
                    self.report.set(HostKeyRejection::Other(format!(
                        "Could not verify the host key for {}:{} against {}: {}. The connection was refused.",
                        self.host,
                        self.port,
                        path.display(),
                        e
                    )));
                    Ok(false)
                }
            }
        }
    }

    async fn server_channel_open_forwarded_tcpip(
        &mut self,
        channel: Channel<Msg>,
        connected_address: &str,
        connected_port: u32,
        _originator_address: &str,
        _originator_port: u32,
        reply: ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        self.remote_forwards
            .dispatch(connected_address, connected_port, channel, reply)
            .await;
        Ok(())
    }

    /// Inbound X11 channel (server → client, opened when a remote X client
    /// connects to sshd's forwarded DISPLAY listener). russh 0.63 hands us a
    /// `reply` handle: the request stays pending until we accept it, reject
    /// it, or drop it (drop ⇒ automatic `AdministrativelyProhibited`).
    ///
    /// One SSH session == one R-Shell connection == one active dispatcher
    /// sender. `values().next()` is used because the Handler has no
    /// connection_id context; exactly one sender is live per registry
    /// (session swaps briefly overlap, but the old sender is dropped on
    /// insert, closing the old receiver). Handlers that must NOT receive X11
    /// channels (jump host, bulk dials, standalone SFTP) hold an empty
    /// registry, so this always rejects for them.
    async fn server_channel_open_x11(
        &mut self,
        channel: Channel<Msg>,
        originator_address: &str,
        originator_port: u32,
        reply: ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        // Take the sender out under the read lock, then drop the lock before
        // any await — the registry may be swapped concurrently (reconnect)
        // and no lock may be held across `.await` (PTY deadlock history).
        let sender = {
            let senders = self.x11_registry.senders.read().await;
            senders.values().next().map(|e| e.tx.clone())
        };
        let Some(tx) = sender else {
            tracing::warn!("[X11] inbound X11 channel but no dispatcher registered; rejecting");
            reply
                .reject(russh::ChannelOpenFailure::AdministrativelyProhibited)
                .await;
            return Ok(());
        };
        // Accept FIRST, then hand the channel to the dispatcher. accept() and
        // all later channel traffic go through the same queue (FIFO), so the
        // server sees our confirmation before any channel data we send — and
        // before the dispatcher task starts bridging.
        reply.accept().await;
        let _ = tx.send(crate::x11::InboundX11Channel {
            channel,
            originator_address: originator_address.to_string(),
            originator_port,
        });
        Ok(())
    }
}

/// Bound the network exchange separately from any wait for a user's answer.
async fn auth_exchange<T, E>(
    timeout: Duration,
    exchange: impl Future<Output = std::result::Result<T, E>>,
) -> Result<T>
where
    E: Into<anyhow::Error>,
{
    tokio::time::timeout(timeout, exchange)
        .await
        .map_err(|_| anyhow::anyhow!(
            "Authentication timed out after {} seconds. The server accepted the connection but never answered the login request. If this host is slow to log in (reverse-DNS or PAM delays), raise the Connection Timeout in Settings.",
            timeout.as_secs()
        ))?
        .map_err(Into::into)
}

/// A partial success consumes the first factor. Trying a fallback password,
/// signature or identity now would restart the wrong method.
fn factor_accepted(result: &client::AuthResult) -> bool {
    matches!(
        result,
        client::AuthResult::Success
            | client::AuthResult::Failure {
                partial_success: true,
                ..
            }
    )
}

/// Public-key login shared by the terminal and SFTP paths.
///
/// An empty `key_path` means no key file is configured: like OpenSSH, every
/// default key in `~/.ssh` is offered in turn until the server accepts one.
/// Keys that cannot be loaded (e.g. encrypted with another passphrase) are
/// skipped; the final error lists what was tried and why it failed.
pub(crate) async fn authenticate_with_key_files(
    session: &mut client::Handle<Client>,
    username: &str,
    key_path: &str,
    passphrase: Option<&str>,
) -> Result<client::AuthResult> {
    if !key_path.trim().is_empty() {
        let path = crate::os_keypath::expand_tilde(key_path);
        let key = load_private_key(&path, key_path, passphrase)?;
        let result = offer_key(session, username, key, &path).await?;
        if factor_accepted(&result) {
            return Ok(result);
        }
        return Err(anyhow::anyhow!(
            "Public key authentication failed with key {}. The key may not be authorized on the server.",
            path
        ));
    }

    let candidates = crate::os_keypath::default_key_candidates();
    if candidates.is_empty() {
        return Err(anyhow::anyhow!(
            "No default SSH private key found in ~/.ssh. Checked {}.",
            crate::os_keypath::DEFAULT_KEY_FILES.join(", ")
        ));
    }
    let mut tried = Vec::new();
    let mut offers = SignaturePreferences::default();
    let mut legacy = Vec::new();
    for path in &candidates {
        match load_private_key(path, path, passphrase) {
            Ok(key) => {
                let hashes = offers.for_key(session, key.algorithm()).await?;
                let key = Arc::new(key);
                let (first, retry) = defer_legacy(hashes);
                let result = offer_file(session, username, &key, path, first).await?;
                if factor_accepted(&result) {
                    return Ok(result);
                }
                if retry {
                    legacy.push((key, path));
                }
                tried.push(format!("{path} (not accepted by the server)"));
            }
            Err(e) => tried.push(format!("{path} (skipped: {e})")),
        }
    }
    for (key, path) in legacy {
        let result = offer_file(session, username, &key, path, &[None]).await?;
        if factor_accepted(&result) {
            return Ok(result);
        }
    }
    Err(anyhow::anyhow!(
        "Public key authentication failed: none of the default keys was accepted. Tried: {}.",
        tried.join("; ")
    ))
}

/// Read and decode a private key file. `shown` is the path as the user wrote it.
fn load_private_key(path: &str, shown: &str, passphrase: Option<&str>) -> Result<PrivateKey> {
    if !Path::new(path).exists() {
        return Err(anyhow::anyhow!(
            "SSH key file not found: {}. Please check the file path and try again.",
            shown
        ));
    }
    let content = std::fs::read_to_string(path)
        .map_err(|e| anyhow::anyhow!("Failed to read SSH key file {}: {}", shown, e))?;
    // Keys created or edited on Windows use \r\n; the PEM / OpenSSH decoder wants \n.
    decode_secret_key(&content.replace("\r\n", "\n"), passphrase).map_err(|e| {
        if e.to_string().contains("encrypted") || e.to_string().contains("passphrase") {
            anyhow::anyhow!(
                "Failed to decrypt SSH key {}. The key may be encrypted. Please provide the correct passphrase.",
                shown
            )
        } else {
            anyhow::anyhow!(
                "Failed to load SSH key from {}: {}. Ensure the file is a valid SSH private key (RSA, Ed25519, or ECDSA).",
                shown,
                e
            )
        }
    })
}

/// A single configured or managed identity has no other candidates to try.
async fn offer_key(
    session: &mut client::Handle<Client>,
    username: &str,
    key: PrivateKey,
    path: &str,
) -> Result<client::AuthResult> {
    let hashes = SignaturePreferences::default()
        .for_key(session, key.algorithm())
        .await?;
    offer_file(session, username, &Arc::new(key), path, hashes).await
}

async fn offer_file(
    session: &mut client::Handle<Client>,
    username: &str,
    key: &Arc<PrivateKey>,
    path: &str,
    hashes: &[Option<HashAlg>],
) -> Result<client::AuthResult> {
    let mut last = None;
    for hash in hashes {
        let result = session
            .authenticate_publickey(username, PrivateKeyWithHashAlg::new(key.clone(), *hash))
            .await
            .map_err(|e| {
                anyhow::anyhow!("Public key authentication failed with key {path}: {e}.")
            })?;
        if factor_accepted(&result) {
            return Ok(result);
        }
        last = Some(result);
    }
    last.ok_or_else(|| anyhow::anyhow!("No signature algorithm available for key {path}"))
}

type SignatureHashes = &'static [Option<HashAlg>];

/// Per login. russh can wait up to a second for server-sig-algs, so query
/// only on the first RSA identity and cache missing advertisements too.
#[derive(Default)]
struct SignaturePreferences {
    rsa: Option<SignatureHashes>,
}

impl SignaturePreferences {
    async fn for_pass(
        &mut self,
        session: &client::Handle<Client>,
        algorithm: Algorithm,
        legacy: bool,
    ) -> Result<(SignatureHashes, bool)> {
        if legacy {
            return Ok((&[None], false));
        }
        Ok(defer_legacy(self.for_key(session, algorithm).await?))
    }

    async fn for_key(
        &mut self,
        session: &client::Handle<Client>,
        algorithm: Algorithm,
    ) -> Result<SignatureHashes> {
        if !matches!(algorithm, Algorithm::Rsa { .. }) {
            return Ok(&[Some(HashAlg::Sha256)]);
        }
        if let Some(hashes) = self.rsa {
            return Ok(hashes);
        }
        let hashes = rsa_signature_hashes(session.best_supported_rsa_hash().await?);
        self.rsa = Some(hashes);
        Ok(hashes)
    }
}

// server-sig-algs describes the server, not each user's authorized keys.
// A per-user policy can still require a fallback after rejecting SHA-512.
fn rsa_signature_hashes(advertised: Option<Option<HashAlg>>) -> SignatureHashes {
    match advertised {
        Some(Some(HashAlg::Sha256)) => &[Some(HashAlg::Sha256), None],
        Some(None) => &[None],
        _ => &[Some(HashAlg::Sha512), Some(HashAlg::Sha256), None],
    }
}

/// On OpenSSH, even a rejected unsigned key query can consume MaxAuthTries.
/// Give other available identities a turn before retrying legacy ssh-rsa.
fn defer_legacy(hashes: SignatureHashes) -> (SignatureHashes, bool) {
    match hashes {
        [modern @ .., None] if !modern.is_empty() => (modern, true),
        _ => (hashes, false),
    }
}

pub(crate) async fn authenticate_session(
    session: &mut client::Handle<Client>,
    username: &str,
    method: &AuthMethod,
    timeout: Duration,
    prompt: Option<&AuthPromptContext>,
) -> Result<()> {
    login::starting_authentication()?;
    let authenticated = match method {
        AuthMethod::KeyboardInteractive => {
            return keyboard_interactive_login(session, username, timeout, prompt).await;
        }
        AuthMethod::Password { password } => {
            auth_exchange(timeout, async {
                let result = session
                    .authenticate_password(username, password)
                    .await
                    .map_err(|e| anyhow::anyhow!("Password authentication failed: {e}"))?;
                // Preserve the blank-password / "none" fallback, but never
                // restart auth after the server has accepted the first factor.
                if password.is_empty() && !factor_accepted(&result) {
                    return session
                        .authenticate_none(username)
                        .await
                        .map_err(|e| anyhow::anyhow!("Password authentication failed: {e}"));
                }
                Ok(result)
            })
            .await?
        }
        AuthMethod::PublicKey {
            key_path,
            passphrase,
        } => {
            auth_exchange(
                timeout,
                authenticate_with_key_files(session, username, key_path, passphrase.as_deref()),
            )
            .await?
        }
        AuthMethod::ManagedKey { id, runtime, .. } => {
            let mut runtime = runtime
                .clone()
                .ok_or_else(|| anyhow::anyhow!("MANAGED_KEY_STORAGE"))?;
            let mut round = None;
            let (key, remember) = loop {
                match auth_exchange(timeout, runtime.unlock(id)).await {
                    Ok(unlocked) => break unlocked,
                    Err(error) => {
                        let required = error.downcast::<auto_auth::AuthRequired>()?;
                        drop(round);
                        let (reply, verifying) =
                            auth_prompt::unlock(prompt, username, session, required).await?;
                        runtime.set_reply(reply);
                        round = Some(verifying);
                    }
                }
            };
            let result = auth_exchange(timeout, offer_key(session, username, key, id)).await?;
            anyhow::ensure!(
                factor_accepted(&result),
                "Public key authentication rejected for managed key {id}"
            );
            if let Some(passphrase) = remember {
                runtime.stage(id, passphrase);
            }
            result
        }
        AuthMethod::AutoKey { options } => {
            auto_auth::authenticate(
                session,
                username,
                options,
                auth_timeout_for_method(timeout, method),
                prompt,
            )
            .await?
        }
    };

    match authenticated {
        client::AuthResult::Success => Ok(()),
        client::AuthResult::Failure {
            partial_success: true,
            remaining_methods,
        } => {
            require_interactive_method(&remaining_methods)?;
            keyboard_interactive_login(session, username, timeout, prompt).await
        }
        client::AuthResult::Failure { .. } => {
            anyhow::bail!("Authentication failed. Please check your credentials and try again.")
        }
    }
}

// Only proceed with a method the server advertised. Never fall back to
// passwords or keys that the user did not select for this connection.
fn require_interactive_method(remaining: &MethodSet) -> Result<()> {
    if !remaining.contains(&MethodKind::KeyboardInteractive) {
        let methods: Vec<&str> = remaining.iter().map(Into::into).collect();
        anyhow::bail!(
            "The server requires additional authentication. Remaining methods: {}",
            methods.join(", ")
        );
    }
    Ok(())
}

/// Each challenge has a bounded reply wait in the UI. Only the start/respond
/// exchanges use the network timeout, including the final success or rejection.
async fn keyboard_interactive_login(
    session: &mut client::Handle<Client>,
    username: &str,
    timeout: Duration,
    prompt: Option<&AuthPromptContext>,
) -> Result<()> {
    let context = prompt.ok_or(auth_prompt::NeedsInput(
        "The server requires interactive authentication. Start this connection manually to answer its prompts.",
    ))?;
    const MAX_USER_RETRIES: usize = 2;
    (context.sink)(auth_prompt::PromptEvent::Interactive)?;
    let mut retries = 0;
    let mut rounds = 0;
    let mut starts = 0;
    let limit = || {
        anyhow::anyhow!(
            "Keyboard-interactive authentication did not finish after {MAX_KEYBOARD_INTERACTIVE_ROUNDS} rounds."
        )
    };

    let mut retry = None;
    loop {
        starts += 1;
        let mut reply = auth_exchange(
            timeout,
            session.authenticate_keyboard_interactive_start(username, None),
        )
        .await?;
        drop(retry.take());
        // A rejection before the first question of this method is terminal,
        // even if a previous method received an answer.
        let mut submitted = false;
        loop {
            match reply {
                client::KeyboardInteractiveAuthResponse::Success => return Ok(()),
                client::KeyboardInteractiveAuthResponse::Failure {
                    partial_success,
                    remaining_methods,
                } => {
                    if partial_success {
                        require_interactive_method(&remaining_methods)?;
                    } else if !submitted
                        || retries >= MAX_USER_RETRIES
                        || !remaining_methods.contains(&MethodKind::KeyboardInteractive)
                    {
                        anyhow::bail!("Keyboard-interactive authentication failed. Please check your credentials and try again.");
                    }
                    // Bounds apply collectively across partial successes, explicit
                    // retries and prompt-free exchanges. Never offer a dead button.
                    if starts >= MAX_KEYBOARD_INTERACTIVE_ROUNDS
                        || rounds >= MAX_KEYBOARD_INTERACTIVE_ROUNDS
                    {
                        return Err(limit());
                    }
                    if !partial_success {
                        retry = Some(auth_prompt::retry(context, username, session).await?);
                        retries += 1;
                    }
                    break;
                }
                client::KeyboardInteractiveAuthResponse::InfoRequest {
                    name,
                    instructions,
                    prompts,
                } => {
                    if rounds >= MAX_KEYBOARD_INTERACTIVE_ROUNDS {
                        return Err(limit());
                    }
                    rounds += 1;
                    let (answers, _round) = if prompts.is_empty()
                        && name.is_empty()
                        && instructions.is_empty()
                    {
                        (Vec::new(), None)
                    } else {
                        submitted |= !prompts.is_empty();
                        let fields = prompts
                            .into_iter()
                            .map(|field| auth_prompt::AuthPromptField {
                                prompt: field.prompt,
                                echo: field.echo,
                            })
                            .collect();
                        let (answers, guard) =
                            auth_prompt::challenge(context, username, name, instructions, fields)
                                .await?;
                        (answers, Some(guard))
                    };
                    reply = auth_exchange(
                        timeout,
                        session.authenticate_keyboard_interactive_respond(answers),
                    )
                    .await?;
                }
            }
        }
    }
}

/// A byte stream that relays to the final target through an SSH jump host.
///
/// Owns both the jump-host SSH session and the direct-tcpip channel opened to
/// the final target, so the relay stays alive for the lifetime of the tunneled
/// connection. Implements `AsyncRead`/`AsyncWrite` by delegating to the channel
/// so russh's `connect_stream` can run the target SSH handshake over it.
pub struct SshTunnelStream {
    _session: Arc<client::Handle<Client>>,
    stream: ChannelStream<client::Msg>,
}

impl AsyncRead for SshTunnelStream {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.stream).poll_read(cx, buf)
    }
}

impl AsyncWrite for SshTunnelStream {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        Pin::new(&mut self.stream).poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.stream).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.stream).poll_shutdown(cx)
    }
}

/// Establish an SSH session to the jump host, authenticate, and open a
/// direct-tcpip channel to the final target. Returns a stream the target SSH
/// handshake runs over.
async fn connect_via_ssh_tunnel(
    tunnel: &TunnelConfig,
    host: &str,
    port: u16,
    timeout: Duration,
    policy: HostKeyPolicy,
    prompt: Option<&AuthPromptContext>,
) -> Result<(SshTunnelStream, String)> {
    let options = tunnel.options.clone().unwrap_or_default();
    let timeout = options
        .connect_timeout
        .map(Duration::from_secs)
        .unwrap_or(timeout);
    let index = route_depth(tunnel.via.as_deref());
    let session = if let Some(session) = login::retained(index)? {
        session
    } else {
        let ssh_config = client::Config {
            preferred: russh::Preferred {
                key: std::borrow::Cow::Borrowed(PREFERRED_HOST_KEY_ALGOS),
                compression: std::borrow::Cow::Borrowed(compression_preferences(
                    options.compression,
                )),
                ..russh::Preferred::DEFAULT
            },
            keepalive_interval: options.keepalive_interval.map(Duration::from_secs),
            keepalive_max: options.keepalive_max.unwrap_or(3) as usize,
            window_size: CHANNEL_WINDOW_SIZE,
            ..client::Config::default()
        };
        // A prompt from this hop is about the hop, not the target: label the
        // dialog with the endpoint that is actually asking, while the answer
        // stays addressed to the original connection attempt.
        let mut hop_prompt = prompt.map(|prompt| AuthPromptContext {
            watch: None,
            host: tunnel.host.clone(),
            port: tunnel.port,
            sink: prompt.sink.clone(),
        });
        let (mut session, _) = Box::pin(dial_ssh(
            ssh_config,
            &tunnel.host,
            tunnel.port,
            options.address_family,
            policy,
            options.require_known_host_key,
            tunnel.via.as_deref(),
            None,
            fresh_x11_registry(),
            timeout,
            hop_prompt.as_mut(),
        ))
        .await?;

        authenticate_session(
            &mut session,
            &tunnel.username,
            &tunnel.auth_method,
            auth_timeout_for(timeout.as_secs()),
            hop_prompt.as_ref(),
        )
        .await
        .map_err(|error| {
            error.context(format!(
                "Jump host {}@{}:{} authentication failed",
                tunnel.username, tunnel.host, tunnel.port
            ))
        })?;

        let session = Arc::new(session);
        login::authenticated(Some(session.clone()))?;
        session
    };

    let username = login::enter(index + 1)?;
    // Open a direct-tcpip channel through the jump host to the final target.
    // The originator is our local end and only reported to the server; the
    // loopback address is the conventional placeholder (as OpenSSH does).
    let channel = tokio::time::timeout(
        timeout,
        session.channel_open_direct_tcpip(host, port as u32, "127.0.0.1", 0),
    )
    .await
    .map_err(|_| {
        anyhow::anyhow!(
            "Tunnel channel through {}:{} timed out",
            tunnel.host,
            tunnel.port
        )
    })?
    .map_err(|e| {
        anyhow::anyhow!(
            "Failed to open tunnel to {}:{} through {}:{}: {}",
            host,
            port,
            tunnel.host,
            tunnel.port,
            e
        )
    })?;

    Ok((
        SshTunnelStream {
            _session: session,
            stream: channel.into_stream(),
        },
        username,
    ))
}

fn route_depth(mut tunnel: Option<&TunnelConfig>) -> usize {
    let mut depth = 0;
    while let Some(hop) = tunnel {
        depth += 1;
        tunnel = hop.via.as_deref();
    }
    depth
}

/// Resolve once within the dial deadline and pass only matching addresses to
/// TCP. The SSH handler keeps the original hostname for host-key checks.
async fn connect_ssh_tcp(
    endpoint: impl tokio::net::ToSocketAddrs,
    family: Option<AddressFamily>,
) -> std::io::Result<tokio::net::TcpStream> {
    use tokio::net::{lookup_host, TcpStream};

    let Some(family) = family else {
        return TcpStream::connect(endpoint).await;
    };
    let addresses: Vec<_> = lookup_host(endpoint)
        .await?
        .filter(|addr| family.matches(addr.ip()))
        .collect();
    if addresses.is_empty() {
        let version = match family {
            AddressFamily::Inet => "IPv4",
            AddressFamily::Inet6 => "IPv6",
        };
        return Err(std::io::Error::new(
            std::io::ErrorKind::AddrNotAvailable,
            format!("No {version} address available for the SSH jump host"),
        ));
    }
    TcpStream::connect(addresses.as_slice()).await
}

/// Common transport for terminals, SFTP and additional transfer sessions.
/// Each handler owns a fresh reverse-forward registry. Only the main SSH
/// connection retains it, so a jump or transfer session cannot reach a rule
/// registered on the terminal transport.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn dial_ssh(
    config: client::Config,
    host: &str,
    port: u16,
    address_family: Option<AddressFamily>,
    policy: HostKeyPolicy,
    require_known_host_key: bool,
    tunnel: Option<&TunnelConfig>,
    proxy: Option<&ProxyConfig>,
    registry: Arc<crate::x11::X11DispatcherRegistry>,
    timeout: Duration,
    prompt: Option<&mut AuthPromptContext>,
) -> Result<(client::Handle<Client>, RemoteForwards)> {
    anyhow::ensure!(
        address_family.is_none() || (tunnel.is_none() && proxy.is_none()),
        "An SSH address family requires a direct TCP connection"
    );
    let endpoint_policy = if require_known_host_key {
        HostKeyPolicy::KnownHostsOnly
    } else {
        policy.clone()
    };
    let (handler, report) = Client::new(host, port, endpoint_policy, registry);
    let remote_forwards = handler.remote_forwards.clone();
    let config = Arc::new(config);
    let result = if let Some(tunnel) = tunnel {
        let (stream, username) =
            connect_via_ssh_tunnel(tunnel, host, port, timeout, policy, prompt.as_deref()).await?;
        auth_transport::connect(config, stream, handler, prompt, &username, timeout).await
    } else if let Some(proxy) = proxy {
        let username = login::enter(0)?;
        let stream = crate::proxy::connect_via_proxy(proxy, host, port, timeout).await?;
        auth_transport::connect(config, stream, handler, prompt, &username, timeout).await
    } else {
        let username = login::enter(0)?;
        let start = tokio::time::Instant::now();
        let stream = tokio::time::timeout(timeout, connect_ssh_tcp((host, port), address_family))
            .await
            .map_err(|_| {
                anyhow::anyhow!(
                    "Connection to {host}:{port} timed out after {} seconds",
                    timeout.as_secs()
                )
            })??;
        if config.nodelay {
            if let Err(error) = stream.set_nodelay(true) {
                tracing::warn!("Failed to set TCP_NODELAY: {error}");
            }
        }
        auth_transport::connect(
            config,
            stream,
            handler,
            prompt,
            &username,
            timeout.saturating_sub(start.elapsed()),
        )
        .await
    };
    result
        .map(|handle| (handle, remote_forwards))
        .map_err(|e| report.explain_or(e.context(format!("Failed to connect to {host}:{port}"))))
}

impl SshClient {
    pub fn new() -> Self {
        Self {
            session: None,
            remote_forwards: RemoteForwards::default(),
            config: None,
            extra_connections: Default::default(),
            x11_registry: Arc::new(crate::x11::X11DispatcherRegistry::new()),
            x11_config: None,
        }
    }

    /// The russh-level client configuration shared by every connection this
    /// client dials (the main one in `connect` and the extra bulk-transfer
    /// connections), so windows/keepalive/limits behave identically.
    pub(crate) fn build_russh_client_config(config: &SshConfig) -> client::Config {
        let keepalive_interval = config.keepalive_interval.map(Duration::from_secs);
        client::Config {
            preferred: russh::Preferred {
                key: std::borrow::Cow::Borrowed(PREFERRED_HOST_KEY_ALGOS),
                compression: std::borrow::Cow::Borrowed(compression_preferences(
                    config.compression,
                )),
                ..russh::Preferred::DEFAULT
            },
            // Large receive window so SFTP downloads aren't capped at
            // window/RTT — see CHANNEL_WINDOW_SIZE.
            window_size: CHANNEL_WINDOW_SIZE,
            // Send a keepalive on the user-configured interval. After the
            // configured number of missed replies russh closes the connection,
            // preventing the server from silently dropping idle sessions.
            keepalive_interval,
            keepalive_max: config.keepalive_max.unwrap_or(3) as usize,
            // russh's default time-based rekey (Limits::default rekeys every
            // 3600s) reliably kills long-idle connections in russh 0.44.x:
            // in the multi-hour soak test every idle terminal died at the
            // ~1-hour mark, right at the rekey exchange, while active
            // sessions rekeyed fine. Keep the spec's 1 GiB data limits but
            // lift the time limit so idle terminals never enter the broken
            // path. OpenSSH servers don't time-rekey by default, so no
            // server-initiated rekey replaces it.
            limits: Limits::new(1 << 30, 1 << 30, Duration::from_secs(7 * 24 * 60 * 60)),
            ..client::Config::default()
        }
    }

    #[cfg(test)]
    pub async fn connect(&mut self, config: &SshConfig) -> Result<()> {
        self.connect_with_prompt(config, None).await
    }

    pub(crate) async fn connect_with_prompt(
        &mut self,
        config: &SshConfig,
        sink: Option<auth_prompt::PromptSink>,
    ) -> Result<()> {
        // X11 semantics (from PR): capture the config for create_pty_session.
        self.x11_config = config.x11.clone();
        let ssh_config = Self::build_russh_client_config(config);
        // Connection timeout: configurable via the Settings "Connection
        // Timeout" slider (SshConfig::connect_timeout); floor at 1 s so a
        // zero/garbage value can't time out instantly.
        let connection_timeout = Duration::from_secs(config.connect_timeout.max(1));

        let mut prompt = sink.map(|sink| AuthPromptContext {
            watch: None,
            sink,
            host: config.host.clone(),
            port: config.port,
        });
        let (mut ssh_session, remote_forwards) = dial_ssh(
            ssh_config,
            &config.host,
            config.port,
            None,
            config.host_key_policy.clone(),
            config.require_known_host_key,
            config.tunnel.as_ref(),
            config.proxy.as_ref(),
            self.x11_registry.clone(),
            connection_timeout,
            prompt.as_mut(),
        )
        .await?;

        if let Err(error) = authenticate_session(
            &mut ssh_session,
            &config.username,
            &config.auth_method,
            auth_timeout_for(config.connect_timeout),
            prompt.as_ref(),
        )
        .await
        {
            let _ = tokio::time::timeout(
                Duration::from_secs(2),
                ssh_session.disconnect(Disconnect::ByApplication, "", "en"),
            )
            .await;
            return Err(error);
        }
        login::authenticated(None)?;
        self.extra_connections = login::expansion();
        self.session = Some(Arc::new(ssh_session));
        self.remote_forwards = remote_forwards;
        self.config = Some(SshConfig {
            host_key_policy: config.host_key_policy.after_connect(),
            ..config.clone()
        });
        Ok(())
    }

    pub(crate) fn remote_forwards(&self) -> RemoteForwards {
        self.remote_forwards.clone()
    }

    /// Dial `count` additional, fully independent SSH connections to the
    /// same server (own TCP socket, own handshake, own authentication) for
    /// parallel segmented upload — the bbcp/Globus multi-connection trick.
    /// All channels of one connection share the server's per-connection TCP
    /// receive window, so high-RTT links need separate connections, not just
    /// separate channels, to saturate the link.
    ///
    /// Each connection recreates the configured proxy and complete jump chain,
    /// retaining session-scoped key unlock replies for authentication.
    /// Failures are tolerated per connection — whatever dials and
    /// authenticates in time is returned (possibly fewer than `count`,
    /// possibly none); the transfer falls back to the main session.
    ///
    /// `window_size` is the channel window the dialed connections advertise:
    /// uploads keep the full [`CHANNEL_WINDOW_SIZE`], parallel downloads use
    /// the smaller [`sftp_transfer::DOWNLOAD_CONN_WINDOW_SIZE`] so the
    /// aggregate in-flight budget stays 32 MiB while per-connection burst
    /// grants shrink.
    pub(crate) async fn open_extra_transfer_sessions(
        &self,
        count: usize,
        window_size: u32,
        cancel: &CancellationToken,
    ) -> Vec<Arc<client::Handle<Client>>> {
        let Some(config) = &self.config else {
            return Vec::new();
        };
        if count == 0 {
            return Vec::new();
        }
        let timeout = Duration::from_secs(config.connect_timeout.max(1));
        let dials = (0..count).map(|_| {
            let mut ssh_config = Self::build_russh_client_config(config);
            ssh_config.window_size = window_size;
            async move {
                let (mut session, _) = dial_ssh(
                    ssh_config,
                    &config.host,
                    config.port,
                    None,
                    config.host_key_policy.clone(),
                    config.require_known_host_key,
                    config.tunnel.as_ref(),
                    config.proxy.as_ref(),
                    fresh_x11_registry(),
                    timeout,
                    None,
                )
                .await?;
                authenticate_session(
                    &mut session,
                    &config.username,
                    &config.auth_method,
                    auth_timeout_for(timeout.as_secs()),
                    None,
                )
                .await?;
                Ok::<_, anyhow::Error>(Arc::new(session))
            }
        });
        let raced = self.extra_connections.collect(cancel, dials).await;
        let ok: Vec<_> = raced
            .into_iter()
            .filter_map(|r| match r {
                Ok(h) => Some(h),
                Err(e) => {
                    tracing::warn!(error = %e, "extra upload session unavailable");
                    None
                }
            })
            .collect();
        tracing::info!(
            requested = count,
            opened = ok.len(),
            "extra upload connections"
        );
        ok
    }

    /// Politely close extra upload connections (best effort, bounded — they
    /// carry nothing after the transfer).
    pub(crate) async fn close_extra_sessions(sessions: Vec<Arc<client::Handle<Client>>>) {
        for session in sessions {
            let _ = tokio::time::timeout(
                Duration::from_millis(500),
                session.disconnect(russh::Disconnect::ByApplication, "", "english"),
            )
            .await;
        }
    }

    // Changed to &self instead of &mut self to allow concurrent access
    pub async fn execute_command(&self, command: &str) -> Result<String> {
        self.execute_command_with_timeout(command, COMMAND_TIMEOUT)
            .await
    }

    /// [`SshClient::execute_command`] with a caller-chosen deadline.
    ///
    /// The default deadline exists to protect the monitoring polls; long but
    /// legitimate reads (a 20 MB image preview on a slow link, a grep over a
    /// big log tree) size their own budget instead of failing at 60 s.
    pub async fn execute_command_with_timeout(
        &self,
        command: &str,
        deadline: Duration,
    ) -> Result<String> {
        let session = self.command_session()?;
        let mut channel = session.channel_open_session().await?;
        channel.exec(true, command).await?;

        let mut output = String::new();
        let mut stderr = Vec::new();
        const MAX_ERROR_BYTES: usize = 4 * 1024;
        let mut code = None;
        let mut eof_received = false;
        let mut server_closed = false;
        let mut output_overflow = false;

        // A command whose channel never reaches EOF (a non-POSIX `top`, a
        // blocking script, an idle shell wrapper) must not park this call
        // forever: monitoring polls run on this path while holding the
        // connection's read guard, and `disconnect` needs the write lock,
        // so an unbounded wait also makes the connection impossible to
        // close. The same applies to the output buffer: an unbounded
        // `cat` of a huge file used to grow it without limit.
        let exchange = async {
            loop {
                let msg = channel.wait().await;
                match msg {
                    Some(ChannelMsg::Data { ref data }) => {
                        if output_exceeds_cap(output.len(), data.len()) {
                            output_overflow = true;
                            break;
                        }
                        output.push_str(&String::from_utf8_lossy(data));
                    }
                    Some(ChannelMsg::ExtendedData { data, ext: 1 }) => {
                        // Keep a bounded diagnostic separate from successful stdout.
                        let remaining = MAX_ERROR_BYTES - stderr.len();
                        stderr.extend_from_slice(&data[..remaining.min(data.len())]);
                    }
                    Some(ChannelMsg::ExitStatus { exit_status }) => {
                        code = Some(exit_status);
                        if eof_received {
                            break;
                        }
                    }
                    Some(ChannelMsg::Eof) => {
                        eof_received = true;
                        if code.is_some() {
                            break;
                        }
                    }
                    Some(ChannelMsg::Close) => {
                        server_closed = true;
                        break;
                    }
                    None => {
                        server_closed = true;
                        break;
                    }
                    _ => {}
                }
            }
        };

        if tokio::time::timeout(deadline, exchange).await.is_err() {
            bounded_channel_close(&channel).await;
            return Err(anyhow::anyhow!(
                "Command timed out after {}s: {}",
                deadline.as_secs(),
                summarize_command(command)
            ));
        }

        if output_overflow {
            bounded_channel_close(&channel).await;
            return Err(anyhow::anyhow!(
                "Command output exceeded {} MiB; refusing to buffer more: {}",
                MAX_COMMAND_OUTPUT_BYTES / (1024 * 1024),
                summarize_command(command)
            ));
        }

        // Send SSH_MSG_CHANNEL_CLOSE if the server hasn't already closed the channel.
        // Without this, russh's session keeps the channel in its internal map until
        // the session is torn down, causing per-poll memory growth.
        if !server_closed {
            bounded_channel_close(&channel).await;
        }

        // Consider success if we got output and no explicit error code, or code 0
        match code {
            Some(0) => Ok(output),
            None if !output.is_empty() => Ok(output), // No exit code but got output = success
            _ => {
                let diagnostic = String::from_utf8_lossy(&stderr);
                let diagnostic = diagnostic.trim();
                if diagnostic.is_empty() {
                    Err(anyhow::anyhow!("Command failed with code: {:?}", code))
                } else {
                    Err(anyhow::anyhow!("{diagnostic}"))
                }
            }
        }
    }

    /// Release the closing logical owner's dispatcher even when another owner
    /// retains this transport. Exclusive client access also orders this cleanup
    /// after any in-progress PTY/X11 registration.
    pub(crate) async fn close_x11_forwarding(&mut self, connection_id: &str) {
        self.x11_registry
            .senders
            .write()
            .await
            .remove(connection_id);
    }

    #[cfg(test)]
    pub(crate) fn x11_registry_for_test(&self) -> Arc<crate::x11::X11DispatcherRegistry> {
        self.x11_registry.clone()
    }

    pub async fn disconnect(&mut self) -> Result<()> {
        // Discard session-scoped unlock replies even if disconnecting fails.
        self.config.take();
        // End this client's X11 dispatchers FIRST: each registry entry holds
        // the only sender its dispatcher's recv() waits on, so dropping the
        // entries lets those tasks observe the disconnect, exit, and release
        // their registry Arc. Without this the dispatcher task is pinned
        // forever by its own registration and leaks per X11-enabled PTY
        // session (PR #64 final review, medium). The tasks' own cleanup is
        // token-checked (`remove_if_current`), so a stale task can never
        // unregister a successor's entry even if it lingers briefly.
        self.x11_registry.shutdown().await;
        self.remote_forwards.shutdown().await;

        if let Some(session) = self.session.take() {
            // Try to unwrap Arc, if we're the only owner
            match Arc::try_unwrap(session) {
                Ok(session) => {
                    // Abrupt loss closes russh's control queue first. There
                    // is no peer left to notify, but the manager still needs
                    // to finish local PTY and forwarding cleanup.
                    match session
                        .disconnect(Disconnect::ByApplication, "", "English")
                        .await
                    {
                        Ok(()) | Err(russh::Error::SendError) => {}
                        Err(error) => return Err(error.into()),
                    }
                }
                Err(arc_session) => {
                    // Other references exist, just drop our reference
                    drop(arc_session);
                }
            }
        }
        Ok(())
    }

    pub fn is_connected(&self) -> bool {
        self.session.is_some()
    }

    fn terminal_only(&self) -> bool {
        self.config
            .as_ref()
            .is_some_and(|config| config.terminal_only)
    }

    /// A menu gateway must get a fresh login for each terminal.
    pub(crate) fn can_share_transport(&self) -> bool {
        !self.terminal_only()
    }

    /// Non-PTY consumers must never open channels against a menu-only gateway.
    pub(super) fn command_session(&self) -> Result<&Arc<client::Handle<Client>>> {
        anyhow::ensure!(
            !self.terminal_only(),
            "This SSH connection is configured for terminal access only"
        );
        self.session
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("Not connected"))
    }

    pub(crate) fn can_reuse(&self, key: &serde_json::Value) -> bool {
        // The policy runs first: a gateway transport is refused before any
        // session/config inspection.
        self.can_share_transport()
            && self
                .session
                .as_ref()
                .is_some_and(|session| !session.is_closed())
            && self
                .config
                .as_ref()
                .is_some_and(|config| config.reuse_key().is_ok_and(|existing| existing == *key))
    }

    /// A refused exec need not be followed by EOF. Keep the channel outside
    /// the timeout so even a silent probe releases its server session slot
    /// before the next probe or the interactive PTY opens.
    async fn pty_probe(&self, command: &str, deadline: tokio::time::Instant) -> Option<String> {
        if tokio::time::Instant::now() >= deadline {
            return None;
        }
        let session = self.command_session().ok()?;
        let mut channel = tokio::time::timeout_at(deadline, session.channel_open_session())
            .await
            .ok()?
            .ok()?;
        let result = tokio::time::timeout_at(deadline, async {
            channel.exec(true, command).await.ok()?;
            let mut output = Vec::new();
            let (mut success, mut eof) = (false, false);
            while let Some(message) = channel.wait().await {
                match message {
                    ChannelMsg::Data { data } => {
                        // Only a short marker or shell version is expected.
                        if output.len().saturating_add(data.len()) > 8192 {
                            return None;
                        }
                        output.extend_from_slice(&data);
                    }
                    ChannelMsg::ExitStatus { exit_status: 0 } => success = true,
                    ChannelMsg::Failure
                    | ChannelMsg::ExitStatus { .. }
                    | ChannelMsg::ExitSignal { .. } => return None,
                    ChannelMsg::Eof => eof = true,
                    ChannelMsg::Close => break,
                    _ => {}
                }
                if success && eof {
                    break;
                }
            }
            Some(String::from_utf8_lossy(&output).into_owned())
        })
        .await;
        bounded_channel_close(&channel).await;
        result.ok().flatten()
    }

    /// Create a persistent PTY shell session (like ttyd)
    /// This enables interactive commands like vim, less, more, top, etc.
    pub async fn create_pty_session(
        &self,
        cols: u32,
        rows: u32,
        connection_id: &str,
        tmux_session: Option<&str>,
    ) -> Result<PtySession> {
        if let Some(session) = &self.session {
            // A bastion menu answers `exec` by dropping the connection, so the
            // shell-version probe only runs for ordinary shell logins.
            let (shell, tmux) = if self.terminal_only() {
                (None, None)
            } else {
                // Keep the sh probe independent of the login shell's syntax
                // (fish and tcsh reject Bash expansions). Both probes share
                // the original deadline. Never send OSC 7 to a running pane.
                let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
                let mut tmux = tmux_session.and_then(tmux_command);
                if tmux.is_some()
                    && !self
                        .pty_probe(TMUX_PROBE, deadline)
                        .await
                        .is_some_and(|output| output.lines().any(|line| line == TMUX_MARKER))
                {
                    tmux = None;
                }
                let shell = if tmux.is_none() {
                    self.pty_probe(SHELL_VERSION_PROBE, deadline)
                        .await
                        .and_then(|output| remote_shell_from_probe(&output))
                } else {
                    None
                };
                (shell, tmux)
            };

            // Open a new SSH channel
            let mut channel = session.channel_open_session().await?;
            let shell_terminal_modes = [(Pty::ECHO, 0), (Pty::ECHONL, 0)];
            let terminal_modes = if shell.is_some() {
                shell_terminal_modes.as_slice()
            } else {
                &[]
            };

            // Request PTY with terminal type and dimensions
            // Similar to ttyd's approach: xterm-256color terminal
            channel
                .request_pty(
                    true,             // want_reply
                    "xterm-256color", // terminal type (like ttyd)
                    cols,             // columns
                    rows,             // rows
                    0,                // pixel_width (not used)
                    0,                // pixel_height (not used)
                    terminal_modes,
                )
                .await?;

            // SSH replies to want_reply requests arrive in order. Before
            // exec we expect the PTY reply and possibly the X11 reply.
            let mut setup_replies = 1;
            // --- X11 forwarding ---
            if let Some(cfg) = self.x11_config.as_ref().filter(|c| c.enabled) {
                let display_str = cfg
                    .display
                    .clone()
                    .or_else(|| std::env::var("DISPLAY").ok())
                    .unwrap_or_else(|| ":0".to_string());

                match crate::x11::parse_display(&display_str) {
                    Ok(parsed) => {
                        // Forwarding is always trusted (-Y) with OpenSSH -Y
                        // cookie semantics: the x11-req carries a per-session
                        // FAKE cookie and the real xauth cookie never crosses
                        // the wire — the local bridge swaps it back in when
                        // the remote client connects (X11CookieSwap). With no
                        // xauth entry for the display, `real` stays None and
                        // the local X server rejects the fake, failing closed
                        // exactly like `ssh -Y` without xauth. (Untrusted mode
                        // was removed because the X11 SECURITY extension it
                        // requires is rejected by standard local X servers.)
                        let real_cookie = crate::x11::read_local_cookie(&parsed)
                            .ok()
                            .and_then(|hex| crate::x11::cookie_hex_to_bytes(&hex));
                        if real_cookie.is_none() {
                            tracing::warn!(
                                "[X11] no local xauth cookie for this display; \
                                 forwarded X clients will be rejected by the local X server"
                            );
                        }
                        let cookie_swap = crate::x11::X11CookieSwap {
                            fake: crate::x11::generate_fake_cookie_bytes(),
                            real: real_cookie,
                        };
                        let cookie = crate::x11::cookie_bytes_to_hex(&cookie_swap.fake);

                        // C1: do NOT set DISPLAY ourselves. sshd sets the remote
                        // DISPLAY itself (per its X11DisplayOffset) when it handles
                        // request_x11; the client overriding it with an assumed
                        // `localhost:10.0` can break forwarding on servers that use
                        // a different offset.

                        // Capture the screen number now: it's a Copy u32 needed by
                        // request_x11, but `parsed` itself will be moved into the
                        // dispatcher task below (it is not Clone).
                        let screen = parsed.screen();

                        // C2: register the dispatcher sender BEFORE request_x11.
                        // request_x11 (want_reply=true) only enqueues the request
                        // and returns; it does NOT await the server reply. The
                        // server can therefore open the inbound X11 channel before
                        // we would otherwise have inserted the sender, and the
                        // Handler would drop it. We insert first, then deregister
                        // on request_x11 failure.
                        let (x11_tx, mut x11_rx) =
                            mpsc::unbounded_channel::<crate::x11::InboundX11Channel>();
                        let dispatcher_token = crate::x11::next_dispatcher_token();
                        {
                            let mut senders = self.x11_registry.senders.write().await;
                            senders.insert(
                                connection_id.to_string(),
                                crate::x11::X11DispatcherEntry {
                                    tx: x11_tx,
                                    token: dispatcher_token,
                                },
                            );
                        }

                        match channel
                            .request_x11(
                                true,  // want_reply
                                false, // single_connection
                                "MIT-MAGIC-COOKIE-1",
                                &cookie,
                                screen,
                            )
                            .await
                        {
                            Ok(()) => {
                                setup_replies += 1;
                                tracing::info!("[X11] forwarding requested (trusted)");

                                // I2 / Lifetime note: this dispatcher lives until
                                // the SSH connection's receiver is dropped (on
                                // disconnect) or the task itself deregisters.
                                // Replacing the PTY session (start_pty_connection)
                                // inserts a new sender under the same key, dropping
                                // the old one and ending this task.

                                // N1: parse DISPLAY once and move ParsedDisplay
                                // into the dispatcher task. The original `parsed`
                                // is reused here for every inbound channel rather
                                // than re-parsing per channel inside the loop.
                                let registry = self.x11_registry.clone();
                                let cid = connection_id.to_string();
                                tokio::spawn(async move {
                                    // Emit the macOS XQuartz hint at most once per
                                    // session: a flapping remote X app must not
                                    // spam toasts on every inbound channel.
                                    #[cfg(target_os = "macos")]
                                    let mut hinted = false;
                                    while let Some(inbound) = x11_rx.recv().await {
                                        let crate::x11::InboundX11Channel {
                                            channel,
                                            originator_address,
                                            originator_port,
                                        } = inbound;
                                        let _ = (originator_address, originator_port);
                                        // Connect to the local X server and bridge.
                                        // A fresh per-bridge cancel token; session
                                        // teardown (disconnect) clears this
                                        // dispatcher's registry entry, whose
                                        // channel closes and ends both bridge tasks.
                                        match crate::x11::connect_local_x_server(&parsed).await {
                                            Ok(socket) => {
                                                let cancel = CancellationToken::new();
                                                crate::x11::bridge_x11_channel(
                                                    channel,
                                                    socket,
                                                    cancel,
                                                    Some(cookie_swap),
                                                );
                                            }
                                            Err(e) => {
                                                tracing::warn!("[X11] could not connect to local X server: {}. Remote app will fail to display.", e);
                                                // macOS UX (spec §4.5): the most
                                                // common cause is a missing XQuartz.
                                                // Surface a single toast guiding
                                                // the user to install it. Other
                                                // platforms keep the warn-only log
                                                // (the terminal still works). The
                                                // handle is None in unit tests.
                                                #[cfg(target_os = "macos")]
                                                if !hinted {
                                                    hinted = true;
                                                    crate::connection_manager::emit_x11_unreachable(
                                                        &cid,
                                                    );
                                                }
                                                bounded_channel_close(&channel).await;
                                            }
                                        }
                                    }
                                    // Dispatcher shut down (session closing) — deregister,
                                    // but only if no successor replaced us meanwhile.
                                    registry.remove_if_current(&cid, dispatcher_token).await;
                                });
                            }
                            Err(e) => {
                                // C2: deregister the sender we optimistically
                                // inserted above so the Handler stops routing
                                // inbound channels to a session whose X11 setup
                                // failed.
                                self.x11_registry
                                    .remove_if_current(connection_id, dispatcher_token)
                                    .await;
                                tracing::warn!("[X11] request_x11 rejected by server: {}. Terminal will work without X11.", e);
                            }
                        }
                    }
                    Err(e) => {
                        tracing::warn!(
                            "[X11] could not parse DISPLAY '{}': {}. Skipping X11.",
                            display_str,
                            e
                        );
                    }
                }
            }

            // Launch tmux as the PTY program, never by typing into a shell.
            enum Startup {
                Tmux,
                FallbackShell,
                Done,
            }
            let mut startup = Startup::Done;
            let tmux_session = tmux_session.filter(|_| tmux.is_some()).map(str::to_owned);
            let launch = if let Some(command) = tmux {
                startup = Startup::Tmux;
                channel.exec(true, command).await
            } else {
                channel.request_shell(true).await
            };
            if let Err(error) = launch {
                bounded_channel_close(&channel).await;
                return Err(error.into());
            }

            // Create channels for bidirectional communication (like ttyd's pty_buf)
            // Increased capacity for better buffering during fast input
            let (input_tx, mut input_rx) = mpsc::channel::<Vec<u8>>(1000); // Increased from 100
            let (output_tx, output_rx) = mpsc::channel::<Vec<u8>>(128); // Bounded: back-pressure to SSH window

            // Clone channel for input task
            let mut input_channel = channel.make_writer();
            if let Some(shell) = shell {
                let integration_command = shell_integration_command(shell);
                input_channel.write_all(&integration_command).await?;
                input_channel.flush().await?;
            }

            // Create a channel for resize requests
            let (resize_tx, mut resize_rx) = mpsc::channel::<(u32, u32)>(16);

            // One token shared by both tasks: cancelling the session must stop
            // the SSH reader/writer immediately instead of waiting for the
            // remote shell to produce output. Without this the remote shell,
            // the SSH channel and the tokio tasks survived a tab close until
            // the whole SSH connection dropped.
            let cancel = CancellationToken::new();

            // Spawn task to handle input (frontend → SSH)
            // This is similar to ttyd's pty_write and INPUT command handling
            // Key: immediate write + flush for responsiveness
            let writer_cancel = cancel.child_token();
            let input_cancel = writer_cancel.clone();
            tokio::spawn(async move {
                let mut writer = input_channel;
                loop {
                    tokio::select! {
                        _ = input_cancel.cancelled() => break,
                        data = input_rx.recv() => {
                            let Some(data) = data else { break };
                            // Write data immediately
                            if let Err(e) = writer.write_all(&data).await {
                                eprintln!("[PTY] Failed to send data to SSH: {}", e);
                                break;
                            }
                            // Critical: flush immediately after write (like ttyd)
                            // This ensures data is sent to PTY without buffering delay
                            if let Err(e) = writer.flush().await {
                                eprintln!("[PTY] Failed to flush data to SSH: {}", e);
                                break;
                            }
                        }
                    }
                }
            });

            // Spawn task to handle output (SSH → frontend) AND resize requests.
            // The channel must stay in this task because `wait()` requires `&mut self`,
            // but we also need `window_change()` which only requires `&self`.
            // We use `tokio::select!` to multiplex between output reading, resize,
            // and session cancellation.
            let session_log = crate::session_logs::Output::for_ssh_pty();
            let output_cancel = cancel.clone();
            let end = Arc::new(std::sync::OnceLock::new());
            let output_end = end.clone();
            tokio::spawn(async move {
                let mut exit = pty::PtyExitTracker::default();
                loop {
                    tokio::select! {
                        _ = output_cancel.cancelled() => {
                            eprintln!("[PTY] Session cancelled");
                            break;
                        }
                        msg = channel.wait() => {
                            match msg {
                                // Only remote terminal output reaches the log. Input, authentication
                                // and background commands use separate channels.
                                Some(ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. }) => {
                                    if let Some(log) = &session_log {
                                        log.record(&data);
                                    }
                                    tokio::select! {
                                        _ = output_cancel.cancelled() => break,
                                        sent = output_tx.send(data.to_vec()) => if sent.is_err() { break; },
                                    }
                                }
                                Some(reply @ (ChannelMsg::Success | ChannelMsg::Failure)) if !matches!(startup, Startup::Done) => {
                                    if setup_replies > 0 {
                                        setup_replies -= 1;
                                        continue;
                                    }
                                    // Fall back exactly once if a server refuses exec on a
                                    // PTY. A refused shell may leave the channel open too.
                                    if matches!(reply, ChannelMsg::Success) {
                                        startup = Startup::Done;
                                    } else if matches!(startup, Startup::Tmux) {
                                        startup = Startup::FallbackShell;
                                        if channel.request_shell(true).await.is_err() {
                                            break;
                                        }
                                    } else {
                                        let _ = output_end.set(pty::PtyEnd::Exited { exit_code: None });
                                        break;
                                    }
                                }
                                message => {
                                    if let Some(reason) = exit.observe(message) {
                                        let _ = output_end.set(reason);
                                        break;
                                    }
                                }
                            }
                        }
                        resize = resize_rx.recv() => {
                            match resize {
                                Some((cols, rows)) => {
                                    if let Err(e) = channel.window_change(cols, rows, 0, 0).await {
                                        eprintln!("[PTY] Failed to send window change: {}", e);
                                    } else {
                                        eprintln!("[PTY] Window changed to {}x{}", cols, rows);
                                    }
                                }
                                None => {
                                    // resize channel closed, session is being torn down
                                    break;
                                }
                            }
                        }
                    }
                }

                // Wake the reader as soon as the final bytes and outcome are ready.
                drop(output_tx);
                writer_cancel.cancel();
                // Close the SSH channel on every exit path. Dropping the
                // handle does not close a russh channel, so without this the
                // remote shell kept running after the tab was closed.
                bounded_channel_close(&channel).await;
                if let Some(log) = session_log {
                    log.finish().await;
                }
            });

            Ok(PtySession {
                tmux_session,
                input_tx,
                output_rx: Arc::new(tokio::sync::Mutex::new(output_rx)),
                resize_tx,
                cancel,
                end,
            })
        } else {
            Err(anyhow::anyhow!("Not connected"))
        }
    }

    pub(crate) async fn open_sftp_session(&self) -> Result<SftpSession> {
        let session = self.command_session()?;
        let channel = session.channel_open_session().await?;
        channel.request_subsystem(true, "sftp").await?;
        Ok(SftpSession::new(channel.into_stream()).await?)
    }

    pub async fn download_file(&self, remote_path: &str, local_path: &str) -> Result<u64> {
        self.download_file_with_progress(
            remote_path,
            local_path,
            None,
            &tokio_util::sync::CancellationToken::new(),
        )
        .await
    }

    /// Clone the russh session handle out so a caller can drop the client
    /// read guard before starting a long transfer (the guard would otherwise
    /// block `disconnect()` for the whole transfer).
    pub fn transfer_session(&self) -> Result<Arc<client::Handle<Client>>> {
        self.command_session().cloned()
    }

    /// Download via the pipelined streaming engine (`sftp_transfer`), with
    /// optional progress callbacks. Keeps whole files out of memory.
    /// Cancelling `cancel` aborts the transfer promptly.
    /// Sessions a bulk download should run over: the main session plus
    /// extra independently-dialed connections when the remote size warrants
    /// parallel segments. The caller holds its client lock only for this
    /// preparation and runs the engine afterwards without it (a long
    /// transfer must not block disconnect()). Returns the sessions and the
    /// remote size the decision was based on (0 when unknown).
    pub(crate) async fn prepare_download_transfer_sessions(
        &self,
        remote_path: &str,
        cancel: &tokio_util::sync::CancellationToken,
    ) -> Result<(Vec<Arc<client::Handle<Client>>>, u64)> {
        let session = self.transfer_session()?;
        // Remote size decides whether to dial extra connections for a
        // parallel segmented download (loss smoothing on saturated links).
        let total = crate::sftp_transfer::remote_file_size(&session, remote_path)
            .await
            .unwrap_or(0);
        let wants = crate::sftp_transfer::download_stream_target(total);
        let mut sessions = vec![session];
        if wants > 1 {
            sessions.extend(
                self.open_extra_transfer_sessions(
                    wants - 1,
                    crate::sftp_transfer::DOWNLOAD_CONN_WINDOW_SIZE,
                    cancel,
                )
                .await,
            );
        }
        Ok((sessions, total))
    }

    /// Sessions a bulk upload should run over (see
    /// [`Self::prepare_download_transfer_sessions`]).
    pub(crate) async fn prepare_upload_transfer_sessions(
        &self,
        local_path: &str,
        cancel: &tokio_util::sync::CancellationToken,
    ) -> Result<Vec<Arc<client::Handle<Client>>>> {
        let session = self.transfer_session()?;
        let wants = crate::sftp_transfer::upload_stream_target(local_path);
        let mut sessions = vec![session];
        if wants > 1 {
            sessions.extend(
                self.open_extra_transfer_sessions(wants - 1, CHANNEL_WINDOW_SIZE, cancel)
                    .await,
            );
        }
        Ok(sessions)
    }

    pub async fn download_file_with_progress(
        &self,
        remote_path: &str,
        local_path: &str,
        progress: crate::sftp_transfer::ProgressCallback<'_>,
        cancel: &tokio_util::sync::CancellationToken,
    ) -> Result<u64> {
        let (mut sessions, _total) = self
            .prepare_download_transfer_sessions(remote_path, cancel)
            .await?;
        let result = crate::sftp_transfer::download_file(
            &sessions,
            remote_path,
            local_path,
            progress,
            cancel,
        )
        .await;
        if sessions.len() > 1 {
            let extras = sessions.split_off(1);
            Self::close_extra_sessions(extras).await;
        }
        result
    }

    pub async fn download_file_to_memory(&self, remote_path: &str) -> Result<Vec<u8>> {
        let sftp = self.open_sftp_session_with_transfer_timeout().await?;

        // Open remote file for reading
        let mut remote_file = sftp
            .open(remote_path)
            .await
            .map_err(|e| anyhow::anyhow!("Failed to open remote file '{}': {}", remote_path, e))?;

        let mut buffer = Vec::new();
        let mut temp_buf = vec![0u8; 32768];

        loop {
            let n = remote_file.read(&mut temp_buf).await?;
            if n == 0 {
                break;
            }
            buffer.extend_from_slice(&temp_buf[..n]);
        }

        Ok(buffer)
    }

    pub async fn upload_file(&self, local_path: &str, remote_path: &str) -> Result<u64> {
        self.upload_file_with_progress(
            local_path,
            remote_path,
            None,
            &tokio_util::sync::CancellationToken::new(),
        )
        .await
    }

    /// Upload via the pipelined streaming engine (`sftp_transfer`), with
    /// optional progress callbacks. Streams from disk instead of loading
    /// the whole file into memory. Cancelling `cancel` aborts promptly.
    ///
    /// High-RTT links additionally get bbcp/Globus-style parallel
    /// connections: for large files the engine may want more streams than
    /// one connection's server window can feed, so we dial independent SSH
    /// connections up front (see [`SshClient::open_extra_upload_sessions`])
    /// and hand them to the engine.
    pub async fn upload_file_with_progress(
        &self,
        local_path: &str,
        remote_path: &str,
        progress: crate::sftp_transfer::ProgressCallback<'_>,
        cancel: &tokio_util::sync::CancellationToken,
    ) -> Result<u64> {
        let mut sessions = self
            .prepare_upload_transfer_sessions(local_path, cancel)
            .await?;
        let result =
            crate::sftp_transfer::upload_file(&sessions, local_path, remote_path, progress, cancel)
                .await;
        // Every handle except the first is an extra connection we dialed;
        // drop their transports instead of leaving idle sockets behind.
        if sessions.len() > 1 {
            let extras = sessions.split_off(1);
            Self::close_extra_sessions(extras).await;
        }
        result
    }

    /// Open an SFTP subsystem session for small one-shot operations (viewer
    /// reads, editor saves). Uses the transfer request timeout so a
    /// momentarily stalled server doesn't abort the read.
    async fn open_sftp_session_with_transfer_timeout(&self) -> Result<SftpSession> {
        let session = self.command_session()?;
        let channel = session.channel_open_session().await?;
        channel.request_subsystem(true, "sftp").await?;
        let config = russh_sftp::client::Config {
            request_timeout_secs: crate::sftp_transfer::REQUEST_TIMEOUT_SECS,
            ..russh_sftp::client::Config::default()
        };
        Ok(SftpSession::new_with_config(channel.into_stream(), config).await?)
    }

    /// Clone the session handle for use in SOCKS proxy / port forwarding.
    pub fn get_session_handle(&self) -> Option<Arc<client::Handle<Client>>> {
        self.session.clone()
    }

    pub async fn upload_file_from_bytes(&self, data: &[u8], remote_path: &str) -> Result<u64> {
        if !self.is_connected() {
            return Err(anyhow::anyhow!("Not connected"));
        }
        let total_bytes = data.len() as u64;

        let sftp = self.open_sftp_session_with_transfer_timeout().await?;

        // Create remote file for writing
        let mut remote_file = sftp.create(remote_path).await?;

        // Write data in chunks large enough for the session's internal
        // write pipeline to keep several requests in flight
        let mut offset = 0;
        let chunk_size = 256 * 1024;

        while offset < data.len() {
            let end = std::cmp::min(offset + chunk_size, data.len());
            remote_file.write_all(&data[offset..end]).await?;
            offset = end;
        }

        remote_file.flush().await?;

        Ok(total_bytes)
    }
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod reuse_tests;

#[cfg(test)]
mod host_key_tests {
    use super::*;

    fn fresh_key() -> PublicKey {
        PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519)
            .expect("ed25519 keygen")
            .public_key()
            .clone()
    }

    #[test]
    fn unknown_host_is_learned_then_recognised() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("known_hosts");
        let key = fresh_key();

        assert_eq!(
            verify_host_key("example.test", 22, &key, &path, false).unwrap(),
            HostKeyVerdict::Learned
        );
        let recorded = std::fs::read_to_string(&path).unwrap();
        assert!(
            recorded.contains("example.test ssh-ed25519 "),
            "{recorded:?}"
        );

        assert_eq!(
            verify_host_key("example.test", 22, &key, &path, false).unwrap(),
            HostKeyVerdict::Known
        );
        // A second check must not append a duplicate line.
        assert_eq!(std::fs::read_to_string(&path).unwrap(), recorded);
    }

    #[test]
    fn non_default_port_is_a_separate_entry() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("known_hosts");
        let key = fresh_key();

        verify_host_key("example.test", 22, &key, &path, false).unwrap();
        assert_eq!(
            verify_host_key("example.test", 2222, &key, &path, false).unwrap(),
            HostKeyVerdict::Learned
        );
        assert!(std::fs::read_to_string(&path)
            .unwrap()
            .contains("[example.test]:2222 ssh-ed25519 "));
    }

    #[test]
    fn changed_key_is_rejected() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("known_hosts");

        verify_host_key("example.test", 22, &fresh_key(), &path, false).unwrap();
        let err = verify_host_key("example.test", 22, &fresh_key(), &path, false).unwrap_err();
        assert!(
            matches!(err, russh::keys::Error::KeyChanged { .. }),
            "expected KeyChanged, got {err:?}"
        );
        // The file is untouched: the impostor's key was not recorded.
        assert_eq!(
            std::fs::read_to_string(&path)
                .unwrap()
                .matches("ssh-ed25519")
                .count(),
            1
        );
    }

    fn fresh_ecdsa_key() -> PublicKey {
        PrivateKey::random(
            &mut rand::rng(),
            Algorithm::Ecdsa {
                curve: EcdsaCurve::NistP256,
            },
        )
        .expect("ecdsa keygen")
        .public_key()
        .clone()
    }

    #[test]
    fn different_key_type_for_known_host_is_rejected() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("known_hosts");

        verify_host_key("example.test", 22, &fresh_key(), &path, false).unwrap();
        let recorded = std::fs::read_to_string(&path).unwrap();

        // An impostor offering only a key type the user never recorded must
        // not be trusted on first use.
        let impostor = fresh_ecdsa_key();
        let err = verify_host_key("example.test", 22, &impostor, &path, false).unwrap_err();
        assert!(
            matches!(err, russh::keys::Error::KeyChanged { .. }),
            "expected KeyChanged, got {err:?}"
        );
        assert_eq!(std::fs::read_to_string(&path).unwrap(), recorded);

        // Other hosts are unaffected.
        assert_eq!(
            verify_host_key("other.test", 22, &fresh_ecdsa_key(), &path, false).unwrap(),
            HostKeyVerdict::Learned
        );

        // Once the user confirms, the new key type replaces the old record.
        let replacement = fresh_ecdsa_key();
        assert_eq!(
            verify_host_key("example.test", 22, &replacement, &path, true).unwrap(),
            HostKeyVerdict::Replaced
        );
        assert_eq!(
            verify_host_key("example.test", 22, &replacement, &path, false).unwrap(),
            HostKeyVerdict::Known
        );
        let rewritten = std::fs::read_to_string(&path).unwrap();
        assert!(
            !rewritten.contains("example.test ssh-ed25519 "),
            "{rewritten:?}"
        );
        assert!(
            rewritten.contains("example.test ecdsa-sha2-nistp256 "),
            "{rewritten:?}"
        );
    }

    #[tokio::test]
    async fn handler_accepts_known_and_refuses_changed_keys_with_a_reason() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("known_hosts");
        let genuine = fresh_key();

        // First contact: learned and accepted, no rejection reason.
        let (mut handler, report) = Client::with_known_hosts(
            "example.test",
            22,
            Some(path.clone()),
            HostKeyPolicy::Strict,
            fresh_x11_registry(),
        );
        assert!(client::Handler::check_server_key(
            &mut handler,
            &russh::keys::PublicKeyOrCertificate::PublicKey {
                key: genuine.clone(),
                hash_alg: None
            }
        )
        .await
        .unwrap());
        assert!(matches!(
            report
                .explain_or(anyhow::anyhow!("fallback"))
                .to_string()
                .as_str(),
            "fallback"
        ));

        // Same key again: accepted.
        let (mut handler, _) = Client::with_known_hosts(
            "example.test",
            22,
            Some(path.clone()),
            HostKeyPolicy::Strict,
            fresh_x11_registry(),
        );
        assert!(client::Handler::check_server_key(
            &mut handler,
            &russh::keys::PublicKeyOrCertificate::PublicKey {
                key: genuine.clone(),
                hash_alg: None
            }
        )
        .await
        .unwrap());

        // A different key for the same host: refused, and connect() gets the reason.
        let (mut handler, report) = Client::with_known_hosts(
            "example.test",
            22,
            Some(path),
            HostKeyPolicy::Strict,
            fresh_x11_registry(),
        );
        assert!(!client::Handler::check_server_key(
            &mut handler,
            &russh::keys::PublicKeyOrCertificate::PublicKey {
                key: fresh_key(),
                hash_alg: None
            }
        )
        .await
        .unwrap());
        let reason = report.explain_or(anyhow::anyhow!("fallback")).to_string();
        assert!(
            reason.contains("HOST KEY CHANGED for example.test:22"),
            "{reason}"
        );
        assert!(reason.contains("man-in-the-middle"), "{reason}");
    }

    #[tokio::test]
    async fn known_hosts_only_refuses_unknown_and_changed_keys_without_writing() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("known_hosts");
        let genuine = fresh_key();
        let key = russh::keys::PublicKeyOrCertificate::PublicKey {
            key: genuine.clone(),
            hash_alg: None,
        };
        let (mut handler, report) = Client::with_known_hosts(
            "example.test",
            2222,
            Some(path.clone()),
            HostKeyPolicy::KnownHostsOnly,
            fresh_x11_registry(),
        );

        assert!(!client::Handler::check_server_key(&mut handler, &key)
            .await
            .unwrap());
        assert!(!path.exists());
        assert!(report
            .explain_or(anyhow::anyhow!("fallback"))
            .to_string()
            .contains("StrictHostKeyChecking yes requires an existing matching host key"));

        russh::keys::known_hosts::learn_known_hosts_path("example.test", 2222, &genuine, &path)
            .unwrap();
        let saved = std::fs::read(&path).unwrap();
        assert!(client::Handler::check_server_key(&mut handler, &key)
            .await
            .unwrap());
        let impostor = russh::keys::PublicKeyOrCertificate::PublicKey {
            key: fresh_key(),
            hash_alg: None,
        };
        assert!(!client::Handler::check_server_key(&mut handler, &impostor)
            .await
            .unwrap());
        let error = report.explain_or(anyhow::anyhow!("fallback"));
        assert!(error.to_string().contains("HOST KEY CHANGED"));
        assert!(error.downcast_ref::<HostKeyChanged>().is_none());
        assert_eq!(std::fs::read(path).unwrap(), saved);
    }

    #[tokio::test]
    async fn known_hosts_only_refuses_a_matching_key_marked_revoked() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("known_hosts");
        let genuine = fresh_key();
        let openssh_key = genuine.to_openssh().unwrap();
        let key = russh::keys::PublicKeyOrCertificate::PublicKey {
            key: genuine,
            hash_alg: None,
        };
        let (mut handler, report) = Client::with_known_hosts(
            "example.test",
            2222,
            Some(path.clone()),
            HostKeyPolicy::KnownHostsOnly,
            fresh_x11_registry(),
        );
        // The hash corresponds to [example.test]:2222.
        for (pattern, revoked) in [
            ("[example.test]:2222", true),
            ("[*.test]:2222", true),
            (
                "|1|AAECAwQFBgcICQoLDA0ODxAREhM=|/g38uz6gRmO/plWgFJRPmq0BgG8=",
                true,
            ),
            ("[other.test]:2222", false),
            ("[*.test]:2222,![example.test]:2222", false),
        ] {
            let saved =
                format!("[example.test]:2222 {openssh_key}\n@revoked\t{pattern}\t{openssh_key}\n");
            std::fs::write(&path, &saved).unwrap();
            let accepted = client::Handler::check_server_key(&mut handler, &key)
                .await
                .unwrap();
            assert_eq!(accepted, !revoked, "{pattern}");
            if revoked {
                let error = report.explain_or(anyhow::anyhow!("fallback"));
                assert!(error.to_string().contains("HOST KEY REVOKED"));
                assert!(error.downcast_ref::<HostKeyChanged>().is_none());
            }
            assert_eq!(std::fs::read_to_string(&path).unwrap(), saved);
        }
    }

    #[tokio::test]
    async fn handler_refuses_everything_without_a_home_directory() {
        let (mut handler, report) = Client::with_known_hosts(
            "example.test",
            22,
            None,
            HostKeyPolicy::Strict,
            fresh_x11_registry(),
        );
        assert!(!client::Handler::check_server_key(
            &mut handler,
            &russh::keys::PublicKeyOrCertificate::PublicKey {
                key: fresh_key(),
                hash_alg: None
            }
        )
        .await
        .unwrap());
        let reason = report.explain_or(anyhow::anyhow!("fallback")).to_string();
        assert!(
            reason.contains("cannot locate the home directory"),
            "{reason}"
        );
    }

    #[test]
    fn accept_new_replaces_the_recorded_key_and_keeps_other_entries() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("known_hosts");
        let other = fresh_key();
        verify_host_key("other.test", 22, &other, &path, false).unwrap();
        verify_host_key("example.test", 22, &fresh_key(), &path, false).unwrap();

        let replacement = fresh_key();
        assert_eq!(
            verify_host_key("example.test", 22, &replacement, &path, true).unwrap(),
            HostKeyVerdict::Replaced
        );
        // Now recognised, and the other host's line survived untouched.
        assert_eq!(
            verify_host_key("example.test", 22, &replacement, &path, false).unwrap(),
            HostKeyVerdict::Known
        );
        assert_eq!(
            verify_host_key("other.test", 22, &other, &path, false).unwrap(),
            HostKeyVerdict::Known
        );
        assert_eq!(
            std::fs::read_to_string(&path)
                .unwrap()
                .matches("ssh-ed25519")
                .count(),
            2
        );
    }

    #[test]
    fn forget_known_host_lines_skips_comments_like_russh() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("known_hosts");
        std::fs::write(
            &path,
            "# comment\nexample.test ssh-ed25519 AAAA\n[example.test]:2222 ssh-ed25519 BBBB\nother.test,alias ssh-ed25519 CCCC\n",
        )
        .unwrap();
        // russh does not count the comment: "example.test" is line 1.
        forget_known_host_lines(&path, &[1, 3]).unwrap();
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            "# comment\n[example.test]:2222 ssh-ed25519 BBBB\n"
        );
        // Missing file is not an error.
        forget_known_host_lines(&dir.path().join("absent"), &[1]).unwrap();
    }

    /// `example.test` as OpenSSH writes it with HashKnownHosts (`ssh-keygen -H`).
    const HASHED_EXAMPLE_TEST: &str =
        "|1|+iII2LuUPiVKbyNv+IOwmC0V7HQ=|vKe8ayfdkEIz3MkpsWhUaTePqz4= \
        ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAVoXCkVWhZFUzEWkJx5xLDLToCzYXw3xWuSh1wsUmOI\n";

    #[test]
    fn accept_new_replaces_a_hashed_entry_too() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("known_hosts");
        let other = fresh_key();
        verify_host_key("other.test", 22, &other, &path, false).unwrap();
        let mut content = String::from("# comment\n");
        content.push_str(&std::fs::read_to_string(&path).unwrap());
        content.push_str(HASHED_EXAMPLE_TEST);
        std::fs::write(&path, content).unwrap();

        // russh matches the hashed line, so a different key is a change ...
        let err = verify_host_key("example.test", 22, &fresh_key(), &path, false).unwrap_err();
        assert!(
            matches!(err, russh::keys::Error::KeyChanged { .. }),
            "{err:?}"
        );
        // ... and "Trust" must replace that line, or the next strict check
        // (extra transfer dials, the next connect) would refuse again.
        let replacement = fresh_key();
        assert_eq!(
            verify_host_key("example.test", 22, &replacement, &path, true).unwrap(),
            HostKeyVerdict::Replaced
        );
        assert_eq!(
            verify_host_key("example.test", 22, &replacement, &path, false).unwrap(),
            HostKeyVerdict::Known
        );
        assert_eq!(
            verify_host_key("other.test", 22, &other, &path, false).unwrap(),
            HostKeyVerdict::Known
        );
        let left = std::fs::read_to_string(&path).unwrap();
        assert!(!left.contains("|1|"), "{left:?}");
        assert!(left.starts_with("# comment\n"), "{left:?}");
    }

    #[tokio::test]
    async fn policy_off_accepts_without_touching_known_hosts() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("known_hosts");
        let (mut handler, _) = Client::with_known_hosts(
            "example.test",
            22,
            Some(path.clone()),
            HostKeyPolicy::Off,
            fresh_x11_registry(),
        );
        assert!(client::Handler::check_server_key(
            &mut handler,
            &russh::keys::PublicKeyOrCertificate::PublicKey {
                key: fresh_key(),
                hash_alg: None
            }
        )
        .await
        .unwrap());
        assert!(!path.exists());
    }

    #[tokio::test]
    async fn policy_accept_new_lets_a_changed_key_through_once() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("known_hosts");
        verify_host_key("example.test", 22, &fresh_key(), &path, false).unwrap();
        let (mut handler, report) = Client::with_known_hosts(
            "example.test",
            22,
            Some(path),
            HostKeyPolicy::AcceptNew {
                host: "example.test".to_string(),
                port: 22,
            },
            fresh_x11_registry(),
        );
        assert!(client::Handler::check_server_key(
            &mut handler,
            &russh::keys::PublicKeyOrCertificate::PublicKey {
                key: fresh_key(),
                hash_alg: None
            }
        )
        .await
        .unwrap());
        assert_eq!(
            report.explain_or(anyhow::anyhow!("fallback")).to_string(),
            "fallback"
        );
    }

    #[tokio::test]
    async fn policy_accept_new_applies_only_to_the_endpoint_it_names() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("known_hosts");
        verify_host_key("example.test", 22, &fresh_key(), &path, false).unwrap();
        let recorded = std::fs::read_to_string(&path).unwrap();

        // The user confirmed the jump host's key, not this target's: refused.
        let (mut handler, report) = Client::with_known_hosts(
            "example.test",
            22,
            Some(path.clone()),
            HostKeyPolicy::AcceptNew {
                host: "jump.test".to_string(),
                port: 22,
            },
            fresh_x11_registry(),
        );
        assert!(!client::Handler::check_server_key(
            &mut handler,
            &russh::keys::PublicKeyOrCertificate::PublicKey {
                key: fresh_key(),
                hash_alg: None
            }
        )
        .await
        .unwrap());
        let reason = report.explain_or(anyhow::anyhow!("fallback")).to_string();
        assert!(
            reason.contains("HOST KEY CHANGED for example.test:22"),
            "{reason}"
        );
        assert_eq!(std::fs::read_to_string(&path).unwrap(), recorded);
    }

    #[test]
    fn accept_new_does_not_outlive_the_connect() {
        let accept = HostKeyPolicy::AcceptNew {
            host: "example.test".to_string(),
            port: 22,
        };
        assert_eq!(accept.after_connect(), HostKeyPolicy::Strict);
        assert_eq!(HostKeyPolicy::Strict.after_connect(), HostKeyPolicy::Strict);
        assert_eq!(HostKeyPolicy::Off.after_connect(), HostKeyPolicy::Off);
    }

    #[tokio::test]
    async fn strict_rejection_is_downcastable_to_host_key_changed() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("known_hosts");
        verify_host_key("example.test", 2222, &fresh_key(), &path, false).unwrap();
        let (mut handler, report) = Client::with_known_hosts(
            "example.test",
            2222,
            Some(path.clone()),
            HostKeyPolicy::Strict,
            fresh_x11_registry(),
        );
        assert!(!client::Handler::check_server_key(
            &mut handler,
            &russh::keys::PublicKeyOrCertificate::PublicKey {
                key: fresh_key(),
                hash_alg: None
            }
        )
        .await
        .unwrap());
        let err = report.explain_or(anyhow::anyhow!("fallback"));
        let changed = err.downcast_ref::<HostKeyChanged>().expect("typed error");
        assert_eq!(changed.host, "example.test");
        assert_eq!(changed.port, 2222);
        assert_eq!(changed.file, path.display().to_string());
        assert!(changed.line >= 1);
        assert!(err
            .to_string()
            .contains("HOST KEY CHANGED for example.test:2222"));
    }
}
