use super::passphrase_store::PassphraseAttempt;
use super::{
    auth_exchange, auth_prompt, client, factor_accepted, AuthPromptContext, Client,
    SignaturePreferences, Signer,
};
use anyhow::{anyhow, Result};
use russh::keys::agent::{
    client::{AgentClient, AgentStream},
    AgentIdentity,
};
use russh::keys::{decode_secret_key, HashAlg, PrivateKey, PublicKey};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};
use std::fmt::Write;
use std::time::Duration;

#[derive(Clone, Default, Serialize, Deserialize)]
pub struct AuthReply {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attempt_id: Option<String>,
    pub endpoint: String,
    pub key_path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub managed_key_id: Option<String>,
    pub passphrase: Option<String>,
    #[serde(default)]
    pub skip: bool,
    pub key_digest: Option<String>,
    #[serde(default)]
    pub remember: bool,
}

#[derive(Clone, Default, Serialize, Deserialize)]
pub struct AutoKeyOptions {
    pub identity_files: Option<Vec<String>>,
    pub identity_agent: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub prefer_agent_rsa_sha512: bool,
    #[serde(default)]
    pub identities_only: bool,
    #[serde(default)]
    pub attempt_id: String,
    #[serde(default)]
    pub endpoint: String,
    #[serde(default)]
    pub replies: Vec<AuthReply>,
    #[serde(skip)]
    pub(crate) passphrases: Option<PassphraseAttempt>,
}

impl std::fmt::Debug for AutoKeyOptions {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AutoKeyOptions")
            .field("endpoint", &self.endpoint)
            .field("identity_files", &self.identity_files)
            .field("identities_only", &self.identities_only)
            .finish_non_exhaustive()
    }
}

#[derive(Clone, Debug, Serialize, thiserror::Error)]
#[error("Private key {key_path} for {endpoint} needs unlocking")]
pub struct AuthRequired {
    pub attempt_id: String,
    pub endpoint: String,
    pub key_path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub managed_key_id: Option<String>,
    pub key_digest: String,
    pub reason: &'static str,
}

pub(super) type DynamicAgent = AgentClient<Box<dyn AgentStream + Send + Unpin>>;

/// Signing may require the user to unlock a vault or approve a request.
pub(crate) const AGENT_APPROVAL_TIMEOUT: Duration = Duration::from_secs(90);

/// Discovery must leave time for other agents and local identities. Listing
/// public keys is a metadata request; the long approval budget is for signing.
const AGENT_QUERY_TIMEOUT: Duration = Duration::from_secs(2);

struct AvailableAgent {
    path: String,
    client: DynamicAgent,
    keys: Vec<PublicKey>,
}

/// Well-known agent sockets that GUI launches do not learn through the
/// environment: macOS apps started from Finder/Dock inherit launchd's
/// `SSH_AUTH_SOCK`, not the one a shell profile exports.
#[cfg(unix)]
const WELL_KNOWN_AGENT_SOCKETS: &[&str] = &[
    // Bitwarden desktop (direct download, AppImage, deb/rpm)
    ".bitwarden-ssh-agent.sock",
    // Bitwarden desktop from the Mac App Store (sandboxed)
    "Library/Containers/com.bitwarden.desktop/Data/.bitwarden-ssh-agent.sock",
    // Bitwarden desktop as a Snap / Flatpak
    "snap/bitwarden/current/.bitwarden-ssh-agent.sock",
    ".var/app/com.bitwarden.desktop/data/.bitwarden-ssh-agent.sock",
];

/// An explicit socket selects one agent, while `none` disables discovery.
/// The default tries `SSH_AUTH_SOCK`, then well-known sockets that exist on disk.
fn agent_candidates(selector: Option<&str>) -> Result<Vec<String>> {
    let explicit = match selector.filter(|v| !v.is_empty()) {
        Some("none") => return Ok(Vec::new()),
        Some("SSH_AUTH_SOCK") => Some(std::env::var("SSH_AUTH_SOCK")?),
        Some(s) if s.starts_with('$') && !s.starts_with("${") => {
            let name = &s[1..];
            Some(std::env::var(name)?)
        }
        Some(s) => Some(crate::os_keypath::expand_tilde(
            &crate::ssh_config::expand_env(s).map_err(|e| anyhow!(e))?,
        )),
        None => None,
    };
    if let Some(path) = explicit {
        return Ok(vec![path]);
    }
    #[cfg(unix)]
    {
        default_agent_candidates(
            std::env::var("SSH_AUTH_SOCK").ok(),
            dirs::home_dir().as_deref(),
        )
    }
    #[cfg(windows)]
    {
        // Bitwarden, 1Password and Windows OpenSSH share this pipe.
        Ok(vec![r"\\.\pipe\openssh-ssh-agent".into()])
    }
}

#[cfg(unix)]
fn default_agent_candidates(
    auth_sock: Option<String>,
    home: Option<&std::path::Path>,
) -> Result<Vec<String>> {
    let mut candidates: Vec<_> = auth_sock.filter(|p| !p.is_empty()).into_iter().collect();
    if let Some(home) = home {
        for relative in WELL_KNOWN_AGENT_SOCKETS {
            let path = home.join(relative);
            if path.exists() {
                let path = path.to_string_lossy().into_owned();
                if !candidates.contains(&path) {
                    candidates.push(path);
                }
            }
        }
    }
    if candidates.is_empty() {
        return Err(anyhow!(
            "SSH_AUTH_SOCK is not set and no known agent socket was found"
        ));
    }
    Ok(candidates)
}

async fn connect_agent(path: &str) -> Result<DynamicAgent> {
    #[cfg(unix)]
    {
        Ok(AgentClient::connect_uds(path).await?.dynamic())
    }
    #[cfg(windows)]
    {
        Ok(AgentClient::connect_named_pipe(path).await?.dynamic())
    }
}

/// Collect candidate signers in discovery order. A nonempty system agent may
/// only hold unrelated keys, so it must not hide a later password-manager agent.
async fn open_agents(
    session: &client::Handle<Client>,
    candidates: Result<Vec<String>>,
    errors: &mut Vec<String>,
) -> Vec<AvailableAgent> {
    let candidates = match candidates {
        Ok(c) => c,
        Err(e) => {
            errors.push(format!("Agent unavailable: {e}"));
            return Vec::new();
        }
    };
    let mut agents = Vec::new();
    for path in candidates {
        let mut agent = match tokio::time::timeout(AGENT_QUERY_TIMEOUT, connect_agent(&path)).await
        {
            Ok(Ok(a)) => a,
            Ok(Err(e)) => {
                errors.push(format!("Agent {path} unavailable: {e}"));
                continue;
            }
            Err(_) => {
                errors.push(format!("Agent {path} connection timed out"));
                continue;
            }
        };
        if let Some(binding) = session.agent_session_binding() {
            // Older agents do not implement session-bind. Unsupported is
            // tolerated; constrained agents enforce their own signing policy.
            // A cancelled read may leave a partial agent frame, so a timed-out
            // stream is never reused.
            if tokio::time::timeout(AGENT_QUERY_TIMEOUT, agent.bind_session(binding, false))
                .await
                .is_err()
            {
                errors.push(format!("Agent {path} session binding timed out"));
                continue;
            }
        }
        // Never reuse a timed-out stream: its next frame may be a late reply.
        match tokio::time::timeout(AGENT_QUERY_TIMEOUT, agent.request_identities()).await {
            Ok(Ok(identities)) => {
                let keys: Vec<_> = identities
                    .into_iter()
                    .filter_map(|identity| match identity {
                        AgentIdentity::PublicKey { key, .. } => Some(key),
                        _ => None,
                    })
                    .collect();
                if keys.is_empty() {
                    errors.push(format!("Agent {path} has no identities"));
                    continue;
                }
                agents.push(AvailableAgent {
                    path,
                    client: agent,
                    keys,
                });
            }
            Ok(Err(e)) => errors.push(format!("Cannot list identities of agent {path}: {e}")),
            Err(_) => errors.push(format!("Agent {path} identity lookup timed out")),
        }
    }
    agents
}

/// Whether this method may wait on an SSH agent (and so on user approval).
pub(crate) fn uses_agent(options: &AutoKeyOptions) -> bool {
    options.identity_agent.as_deref() != Some("none")
}

fn fingerprint(key: &PublicKey) -> String {
    key.fingerprint(HashAlg::Sha256).to_string()
}

fn key_digest(text: &str) -> String {
    let mut digest = String::with_capacity(64);
    for byte in openssl::sha::sha256(text.as_bytes()) {
        write!(digest, "{byte:02x}").expect("writing to a String cannot fail");
    }
    digest
}

struct FileIdentity {
    path: String,
    public: Option<PublicKey>,
    private: Option<std::sync::Arc<PrivateKey>>,
    released: bool,
    locked: bool,
    wrong_passphrase: bool,
    skipped: bool,
    digest: String,
    encrypted_text: Option<String>,
}

pub(crate) fn decode_identity(
    text: &str,
    passphrase: Option<&str>,
    locked: bool,
) -> Result<PrivateKey, russh::keys::Error> {
    decode_secret_key(text, passphrase).or_else(|original_error| {
        // russh's legacy PEM reader only decrypts AES-128-CBC. Use
        // OpenSSL for other PEM ciphers, converting to PKCS#8 in memory.
        if text.contains("BEGIN OPENSSH PRIVATE KEY") || !text.contains("-----BEGIN") {
            return Err(original_error);
        }
        let pem = if let Some(passphrase) = passphrase {
            openssl::pkey::PKey::private_key_from_pem_passphrase(
                text.as_bytes(),
                passphrase.as_bytes(),
            )
        } else if !locked {
            // Never let a native PEM fallback prompt on the process stdin.
            openssl::pkey::PKey::private_key_from_pem_passphrase(text.as_bytes(), b"")
        } else {
            return Err(original_error);
        };
        match pem.and_then(|key| key.private_key_to_pem_pkcs8()) {
            Ok(bytes) => decode_secret_key(&String::from_utf8_lossy(&bytes), None),
            Err(_) => Err(original_error),
        }
    })
}

fn read_identity(path: &str, options: &AutoKeyOptions, errors: &mut Vec<String>) -> FileIdentity {
    let mut replies = options
        .replies
        .iter()
        .rev()
        .filter(|r| r.endpoint == options.endpoint && r.key_path == path)
        .peekable();
    let mut identity = FileIdentity {
        path: path.into(),
        public: None,
        private: None,
        released: false,
        locked: false,
        wrong_passphrase: false,
        skipped: replies.peek().is_some_and(|r| r.skip),
        digest: String::new(),
        encrypted_text: None,
    };
    // A public-only IdentityFile is useful when the private part lives solely
    // in an agent. Encrypted OpenSSH files also expose their public key.
    if let Ok(text) = std::fs::read_to_string(path) {
        // Hash the original file bytes, before normalizing line endings.
        identity.digest = key_digest(&text);
        let reply = replies.find(|r| {
            r.key_digest
                .as_ref()
                .is_none_or(|digest| digest == &identity.digest)
        });
        let text = text.replace("\r\n", "\n");
        identity.locked =
            text.contains("BEGIN ENCRYPTED PRIVATE KEY") || text.contains("Proc-Type: 4,ENCRYPTED");
        if let Ok(key) = PublicKey::from_openssh(&text) {
            identity.public = Some(key);
            return identity;
        }
        if let Ok(key) = PrivateKey::from_openssh(&text) {
            identity.public = Some(key.public_key().clone());
            identity.locked = key.is_encrypted();
        }
        if !identity.skipped {
            let passphrase = reply.and_then(|r| r.passphrase.as_deref());
            match decode_identity(&text, passphrase, identity.locked) {
                Ok(key) => {
                    if identity.locked
                        && reply.is_some_and(|r| {
                            r.remember && r.key_digest.as_ref() == Some(&identity.digest)
                        })
                    {
                        if let (Some(store), Some(passphrase)) = (&options.passphrases, passphrase)
                        {
                            store.stage(&identity.digest, path, passphrase);
                        }
                    }
                    identity.public = Some(key.public_key().clone());
                    identity.private = Some(key.into());
                    identity.locked = false;
                }
                Err(e) => {
                    let message = e.to_string().to_lowercase();
                    identity.locked |=
                        message.contains("encrypted") || message.contains("passphrase");
                    identity.wrong_passphrase = identity.locked && passphrase.is_some();
                    if identity.locked && passphrase.is_none() {
                        identity.encrypted_text = Some(text);
                    }
                    if !identity.locked {
                        errors.push(format!("{path}: {e}"));
                    }
                }
            }
        }
    } else {
        errors.push(format!("Cannot read identity file {path}"));
    }
    if identity.public.is_none() {
        identity.public = std::fs::read_to_string(format!("{path}.pub"))
            .ok()
            .and_then(|s| PublicKey::from_openssh(&s).ok());
    }
    identity
}

impl FileIdentity {
    async fn try_saved_passphrase(&mut self, passphrases: Option<&PassphraseAttempt>) {
        let (Some(text), Some(passphrases)) = (self.encrypted_text.take(), passphrases) else {
            return;
        };
        let passphrases = passphrases.clone();
        let digest = self.digest.clone();
        // Keychain access and key decryption are blocking. A timed-out
        // connection can drop this read without leaving any pending write.
        let unlocked = tokio::task::spawn_blocking(move || {
            let passphrase = passphrases.load(&digest)?;
            decode_identity(&text, Some(&passphrase), true).ok()
        })
        .await;
        if let Ok(Some(key)) = unlocked {
            self.locked = false;
            self.public = Some(key.public_key().clone());
            self.private = Some(key.into());
        }
    }
}

pub(super) async fn authenticate(
    session: &mut client::Handle<Client>,
    username: &str,
    options: &AutoKeyOptions,
    timeout: Duration,
    prompt: Option<&AuthPromptContext>,
) -> Result<client::AuthResult> {
    let candidates = agent_candidates(options.identity_agent.as_deref());
    authenticate_with_candidates(session, username, options, candidates, timeout, prompt).await
}

fn rejected_key_error(path: &str) -> String {
    format!("{path}: public key not accepted by the server")
}

/// A single identity may be available through several agents and local
/// files. A server rejection consumes a signature choice for the identity.
/// A signing refusal retires just that signer for the rest of this login.
struct Identity {
    key: PublicKey,
    agents: VecDeque<usize>,
    files: Vec<usize>,
    offered: Vec<Option<HashAlg>>,
}

impl Identity {
    fn new(key: PublicKey) -> Self {
        Self {
            key,
            agents: VecDeque::new(),
            files: Vec::new(),
            offered: Vec::new(),
        }
    }
}

#[derive(Default)]
struct Identities {
    files: Vec<FileIdentity>,
    agents: Vec<AvailableAgent>,
    pending: Vec<Identity>,
    attempted: HashSet<String>,
    errors: Vec<String>,
    signatures: SignaturePreferences,
}

impl Identities {
    async fn discover(
        &mut self,
        session: &client::Handle<Client>,
        options: &AutoKeyOptions,
        candidates: Result<Vec<String>>,
    ) {
        let paths = options.identity_files.clone().unwrap_or_else(|| {
            dirs::home_dir()
                .map(|home| {
                    crate::os_keypath::DEFAULT_KEY_FILES
                        .iter()
                        .map(|name| home.join(".ssh").join(name).to_string_lossy().into_owned())
                        .collect()
                })
                .unwrap_or_default()
        });
        let mut unique_paths = HashSet::new();
        self.files = paths
            .iter()
            .map(|p| crate::os_keypath::expand_tilde(p))
            .filter(|p| !p.is_empty() && unique_paths.insert(p.clone()))
            .map(|p| read_identity(&p, options, &mut self.errors))
            .collect();
        self.attempted = self
            .files
            .iter()
            .filter(|f| f.skipped)
            .filter_map(|f| f.public.as_ref().map(fingerprint))
            .collect();
        self.agents = open_agents(session, candidates, &mut self.errors).await;

        // Preserve IdentityFile order, then append unlisted agent keys only
        // when allowed. An encrypted PEM may need a saved password to reveal
        // its public key. Defer other keychain reads until agents have failed.
        let mut positions = HashMap::new();
        for (index, file) in self.files.iter_mut().enumerate() {
            if file.skipped {
                continue;
            }
            if file.public.is_none() {
                file.try_saved_passphrase(options.passphrases.as_ref())
                    .await;
            }
            let Some(public) = &file.public else {
                continue;
            };
            let id = fingerprint(public);
            if self.attempted.contains(&id) {
                continue;
            }
            let position = *positions.entry(id).or_insert_with(|| {
                self.pending.push(Identity::new(public.clone()));
                self.pending.len() - 1
            });
            self.pending[position].files.push(index);
        }
        for (index, agent) in self.agents.iter_mut().enumerate() {
            for public in agent.keys.drain(..) {
                let id = fingerprint(&public);
                if self.attempted.contains(&id)
                    || (options.identities_only && !positions.contains_key(&id))
                {
                    continue;
                }
                let position = *positions.entry(id).or_insert_with(|| {
                    self.pending.push(Identity::new(public));
                    self.pending.len() - 1
                });
                let signers = &mut self.pending[position].agents;
                if signers.back() != Some(&index) {
                    signers.push_back(index);
                }
            }
        }
    }

    async fn offer_identity(
        &mut self,
        session: &mut client::Handle<Client>,
        username: &str,
        options: &AutoKeyOptions,
        identity: &mut Identity,
    ) -> Result<Option<client::AuthResult>> {
        while let Some(&index) = identity.agents.front() {
            let agent = &mut self.agents[index];
            let signer = Signer::Agent {
                key: &identity.key,
                client: &mut agent.client,
                prefer_sha512: options.prefer_agent_rsa_sha512,
            };
            match self
                .signatures
                .offer(session, username, signer, &mut identity.offered)
                .await
            {
                Ok(Some(result)) => return Ok(Some(result)),
                Ok(None) => {
                    self.attempted.insert(fingerprint(&identity.key));
                    self.errors
                        .push(format!("Agent {}: no compatible RSA signature", agent.path));
                    return Ok(None);
                }
                Err(e) => {
                    identity.agents.pop_front();
                    let detail = match identity.files.first() {
                        Some(&file) => format!("could not sign {}", self.files[file].path),
                        None => "signing failed".into(),
                    };
                    self.errors
                        .push(format!("Agent {} {detail}: {e}", agent.path));
                }
            }
        }
        for &index in &identity.files {
            let file = &mut self.files[index];
            if file.released {
                // This identity reached the front of the queue again after
                // an interactive wait. Never silently substitute a new file.
                let current = read_identity(&file.path, options, &mut self.errors);
                anyhow::ensure!(
                    current.digest == file.digest,
                    "SSH key changed during unlock"
                );
                *file = current;
            }
            file.try_saved_passphrase(options.passphrases.as_ref())
                .await;
            let Some(key) = &file.private else {
                continue;
            };
            let signer = Signer::File(key, &file.path);
            let result = self
                .signatures
                .offer(session, username, signer, &mut identity.offered)
                .await?;
            if result.is_none() {
                self.attempted.insert(fingerprint(&identity.key));
                self.errors
                    .push(format!("{}: no compatible RSA signature", file.path));
            }
            return Ok(result);
        }
        Ok(None)
    }

    /// Only server rejections queue a different signature for a later round.
    async fn offer_round(
        &mut self,
        session: &mut client::Handle<Client>,
        username: &str,
        options: &AutoKeyOptions,
    ) -> Result<Option<client::AuthResult>> {
        for mut identity in std::mem::take(&mut self.pending) {
            let Some(result) = self
                .offer_identity(session, username, options, &mut identity)
                .await?
            else {
                continue;
            };
            if factor_accepted(&result) {
                return Ok(Some(result));
            }
            if self.attempted.insert(fingerprint(&identity.key)) {
                if let Some(&index) = identity.files.first() {
                    self.errors
                        .push(rejected_key_error(&self.files[index].path));
                } else if let Some(&index) = identity.agents.front() {
                    self.errors.push(format!(
                        "Agent {}: public keys not accepted by the server",
                        self.agents[index].path
                    ));
                }
            }
            if self.signatures.has_alternative(&identity.offered) {
                self.pending.push(identity);
            }
        }
        Ok(None)
    }

    fn needs_unlock(&self, file: &FileIdentity) -> bool {
        file.locked
            && !file.skipped
            && !file
                .public
                .as_ref()
                .is_some_and(|key| self.attempted.contains(&fingerprint(key)))
    }

    async fn finish_retries(
        &mut self,
        session: &mut client::Handle<Client>,
        username: &str,
        options: &AutoKeyOptions,
    ) -> Result<Option<client::AuthResult>> {
        while !self.pending.is_empty() {
            if let Some(result) = self.offer_round(session, username, options).await? {
                return Ok(Some(result));
            }
        }
        Ok(None)
    }
}

async fn authenticate_with_candidates(
    session: &mut client::Handle<Client>,
    username: &str,
    options: &AutoKeyOptions,
    candidates: Result<Vec<String>>,
    timeout: Duration,
    prompt: Option<&AuthPromptContext>,
) -> Result<client::AuthResult> {
    let mut identities = Identities::default();
    if let Some(result) = auth_exchange(timeout, async {
        identities.discover(session, options, candidates).await;
        let result = identities.offer_round(session, username, options).await?;
        if result.is_some()
            || identities
                .files
                .iter()
                .any(|file| identities.needs_unlock(file))
        {
            return Ok(result);
        }
        // Without an interactive wait, discovery and all rounds must
        // finish within the same network deadline.
        identities.finish_retries(session, username, options).await
    })
    .await?
    {
        return Ok(result);
    }

    // Give locked files a chance before compatibility retries. Keep the
    // transport, agent cursors and offer history, never a decrypted key
    // across an interactive wait.
    for file in &mut identities.files {
        file.released = file.private.take().is_some();
    }
    let mut seen = HashSet::new();
    for file in &identities.files {
        if !identities.needs_unlock(file) || !seen.insert(file.digest.clone()) {
            continue;
        }
        let mut required = AuthRequired {
            attempt_id: options.attempt_id.clone(),
            endpoint: options.endpoint.clone(),
            key_path: file.path.clone(),
            managed_key_id: None,
            key_digest: file.digest.clone(),
            reason: if file.wrong_passphrase {
                "incorrect_passphrase"
            } else {
                "encrypted_key"
            },
        };
        loop {
            let (reply, _round) =
                auth_prompt::unlock(prompt, username, session, required.clone()).await?;
            let Some(phrase) = reply.passphrase else {
                if let Some(key) = &file.public {
                    identities.attempted.insert(fingerprint(key));
                }
                break;
            };
            let path = file.path.clone();
            let digest = file.digest.clone();
            let (unlocked, phrase) = tokio::task::spawn_blocking(move || {
                let text = std::fs::read_to_string(path)?;
                anyhow::ensure!(key_digest(&text) == digest, "SSH key changed during unlock");
                let key = decode_identity(&text.replace("\r\n", "\n"), Some(&phrase), true);
                Ok::<_, anyhow::Error>((key, phrase))
            })
            .await??;
            let Ok(key) = unlocked else {
                required.reason = "incorrect_passphrase";
                continue;
            };
            if !identities.attempted.insert(fingerprint(key.public_key())) {
                break;
            }
            let Some(result) = auth_exchange(
                timeout,
                super::offer_key_with_preferences(
                    session,
                    username,
                    key,
                    &file.path,
                    &mut identities.signatures,
                ),
            )
            .await?
            else {
                identities
                    .errors
                    .push(format!("{}: no compatible RSA signature", file.path));
                break;
            };
            if factor_accepted(&result) {
                if reply.remember {
                    if let Some(store) = &options.passphrases {
                        store.stage(&file.digest, &file.path, &phrase);
                    }
                }
                return Ok(result);
            }
            identities.errors.push(rejected_key_error(&file.path));
            break;
        }
    }
    if !identities.pending.is_empty() {
        if let Some(result) = auth_exchange(
            timeout,
            identities.finish_retries(session, username, options),
        )
        .await?
        {
            return Ok(result);
        }
    }
    if identities.errors.is_empty() {
        identities
            .errors
            .push("No SSH identities available for authentication.".into());
    }
    Err(anyhow!(
        "Public key authentication failed for {}. {}",
        options.endpoint,
        identities.errors.join("; ")
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encrypted_pem_requests_unlock_and_accepts_a_scoped_reply() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("rsa.pem");
        let rsa = openssl::rsa::Rsa::generate(2048).unwrap();
        let pem = rsa
            .private_key_to_pem_passphrase(
                openssl::symm::Cipher::aes_256_cbc(),
                b"fixture-passphrase",
            )
            .unwrap();
        std::fs::write(&path, pem).unwrap();
        let path = path.to_string_lossy().into_owned();
        let mut errors = vec![];
        let mut options = AutoKeyOptions {
            endpoint: "target".into(),
            ..Default::default()
        };
        assert!(read_identity(&path, &options, &mut errors).locked);
        options.replies.push(AuthReply {
            endpoint: "target".into(),
            key_path: path.clone(),
            passphrase: Some("wrong".into()),
            ..Default::default()
        });
        assert!(read_identity(&path, &options, &mut errors).wrong_passphrase);
        options.replies[0].passphrase = Some("fixture-passphrase".into());
        let unlocked = read_identity(&path, &options, &mut errors);
        assert!(!unlocked.locked);
        assert!(unlocked.private.is_some());
    }

    #[test]
    fn agent_selectors_resolve_to_candidates() {
        assert!(agent_candidates(Some("none")).unwrap().is_empty());
        assert_eq!(
            agent_candidates(Some("/tmp/explicit.sock")).unwrap(),
            vec!["/tmp/explicit.sock".to_string()]
        );
        assert!(uses_agent(&AutoKeyOptions::default()));
        assert!(!uses_agent(&AutoKeyOptions {
            identity_agent: Some("none".into()),
            ..Default::default()
        }));
    }

    #[cfg(unix)]
    #[test]
    fn default_agent_candidates_keep_order_and_deduplicate() {
        let home = tempfile::tempdir().unwrap();
        assert!(default_agent_candidates(None, Some(home.path())).is_err());
        let socket = home.path().join(WELL_KNOWN_AGENT_SOCKETS[0]);
        std::fs::write(&socket, "").unwrap();
        let socket = socket.to_string_lossy().into_owned();
        assert_eq!(
            default_agent_candidates(Some("system.sock".into()), Some(home.path())).unwrap(),
            vec!["system.sock".to_string(), socket.clone()]
        );
        assert_eq!(
            default_agent_candidates(Some(socket.clone()), Some(home.path())).unwrap(),
            vec![socket]
        );
    }

    #[test]
    fn identity_none_and_agent_replies_are_scoped() {
        let options = AutoKeyOptions {
            identity_files: Some(vec![]),
            ..Default::default()
        };
        assert!(options.identity_files.unwrap().is_empty());
        let path = "/missing/key";
        let options = AutoKeyOptions {
            endpoint: "target".into(),
            replies: vec![AuthReply {
                endpoint: "other".into(),
                key_path: path.into(),
                skip: true,
                passphrase: None,
                ..Default::default()
            }],
            ..Default::default()
        };
        assert!(!read_identity(path, &options, &mut vec![]).skipped);
        assert!(!format!("{options:?}").contains("passphrase"));
    }
}

#[cfg(all(test, unix))]
mod agent_tests;
