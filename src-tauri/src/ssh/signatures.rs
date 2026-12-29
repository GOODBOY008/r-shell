//! User authentication only. Host-key negotiation has its own policy.
use super::{auto_auth::DynamicAgent, client, Client};
use anyhow::{anyhow, Result};
use russh::keys::{HashAlg, PrivateKey, PrivateKeyWithHashAlg, PublicKey};
use std::sync::Arc;

pub(super) enum Signer<'a> {
    File(&'a Arc<PrivateKey>, &'a str),
    Agent {
        key: &'a PublicKey,
        client: &'a mut DynamicAgent,
        prefer_sha512: bool,
    },
}

impl Signer<'_> {
    fn public(&self) -> &PublicKey {
        match self {
            Self::File(key, _) => key.public_key(),
            Self::Agent { key, .. } => key,
        }
    }

    async fn authenticate(
        &mut self,
        session: &mut client::Handle<Client>,
        username: &str,
        hash: Option<HashAlg>,
    ) -> Result<client::AuthResult> {
        match self {
            Self::File(key, path) => session
                .authenticate_publickey(username, PrivateKeyWithHashAlg::new(Arc::clone(key), hash))
                .await
                .map_err(|e| anyhow!("Public key authentication failed with key {path}: {e}.")),
            Self::Agent { key, client, .. } => Ok(session
                .authenticate_publickey_with(username, (*key).clone(), hash, *client)
                .await?),
        }
    }
}

/// Cache the RSA choices for one transport, including a missing advertisement.
/// russh can wait up to one second for the first server-sig-algs message.
#[derive(Default)]
pub(super) struct SignaturePreferences {
    rsa: &'static [Option<HashAlg>],
}

impl SignaturePreferences {
    // russh 0.65 exposes only the server's best hash. Keep the existing
    // compatibility order until we can read per-account updates (#452).
    fn from_best_hash(best: Option<Option<HashAlg>>) -> Self {
        use HashAlg::{Sha256, Sha512};
        let rsa: &'static [_] = match best {
            Some(None) => &[None],
            Some(Some(Sha256)) => &[Some(Sha256), None],
            _ => &[Some(Sha512), Some(Sha256), None],
        };
        Self { rsa }
    }

    // A signer can change after an agent refusal. Preserve the identity's
    // offer history even if the next signer prefers a different hash.
    fn next_rsa_signature(
        &self,
        prefer_sha256: bool,
        offered: &[Option<HashAlg>],
    ) -> Option<Option<HashAlg>> {
        let sha256 = Some(HashAlg::Sha256);
        if prefer_sha256 && self.rsa.contains(&sha256) && !offered.contains(&sha256) {
            return Some(sha256);
        }
        self.rsa
            .iter()
            .copied()
            .find(|hash| !offered.contains(hash))
    }

    /// Give each identity one turn before trying another signature.
    pub(super) async fn offer(
        &mut self,
        session: &mut client::Handle<Client>,
        username: &str,
        mut signer: Signer<'_>,
        offered: &mut Vec<Option<HashAlg>>,
    ) -> Result<Option<client::AuthResult>> {
        if !signer.public().algorithm().is_rsa() {
            return signer.authenticate(session, username, None).await.map(Some);
        }
        if self.rsa.is_empty() {
            *self = Self::from_best_hash(session.best_supported_rsa_hash().await?);
        }
        let prefer_sha256 = matches!(
            signer,
            Signer::Agent {
                prefer_sha512: false,
                ..
            }
        );
        let Some(hash) = self.next_rsa_signature(prefer_sha256, offered) else {
            return Ok(None);
        };
        let result = signer.authenticate(session, username, hash).await?;
        offered.push(hash);
        Ok(Some(result))
    }

    pub(super) fn has_alternative(&self, offered: &[Option<HashAlg>]) -> bool {
        !offered.is_empty() && self.next_rsa_signature(false, offered).is_some()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use HashAlg::{Sha256, Sha512};

    #[test]
    fn rsa_offers_respect_the_server_hint_and_signer_preference() {
        let sha256 = Some(Sha256);
        let sha512 = Some(Sha512);
        for (best, file, agent) in [
            (
                Some(sha512),
                vec![sha512, sha256, None],
                vec![sha256, sha512, None],
            ),
            (None, vec![sha512, sha256, None], vec![sha256, sha512, None]),
            (Some(sha256), vec![sha256, None], vec![sha256, None]),
            (Some(None), vec![None], vec![None]),
        ] {
            let prefs = SignaturePreferences::from_best_hash(best);
            for (prefer_sha256, expected) in [(false, file), (true, agent)] {
                let mut offered = Vec::new();
                for hash in expected {
                    assert_eq!(
                        prefs.next_rsa_signature(prefer_sha256, &offered),
                        Some(hash)
                    );
                    offered.push(hash);
                }
                assert!(!prefs.has_alternative(&offered));
                assert_eq!(prefs.next_rsa_signature(prefer_sha256, &offered), None);
            }
        }
    }
}
