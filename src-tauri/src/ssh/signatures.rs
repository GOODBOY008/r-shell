//! User authentication only. Host-key negotiation has its own policy.
use super::{auto_auth::DynamicAgent, client, factor_accepted, Client};
use anyhow::{anyhow, Result};
use russh::keys::{Algorithm, HashAlg, PrivateKey, PrivateKeyWithHashAlg, PublicKey};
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

/// One instance per authenticated transport, including each individual hop.
/// A missing advertisement is cached to avoid repeating russh's one-second wait.
#[derive(Default)]
pub(super) enum SignaturePreferences {
    #[default]
    Unread,
    Server(Vec<Algorithm>),
    Account(Option<Vec<Algorithm>>),
}

impl SignaturePreferences {
    fn advertised(&self) -> Option<&[Algorithm]> {
        match self {
            Self::Unread => None,
            Self::Server(algs) => Some(algs),
            Self::Account(algs) => algs.as_deref(),
        }
    }

    /// Give an identity one turn. Only correct an obsolete server-wide
    /// choice immediately, before trying other identities or asking the
    /// user to unlock another file. Never retry after a signer error.
    /// None skips an incompatible identity without spending a server attempt.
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
        if matches!(self, Self::Unread) {
            *self = match session.server_signature_algorithms().await? {
                Some(algs) => Self::Server(algs),
                None => Self::Account(None),
            };
        }
        let prefer_sha256 = matches!(
            signer,
            Signer::Agent {
                prefer_sha512: false,
                ..
            }
        );
        let Some(hash) = next_rsa_signature(self.advertised(), prefer_sha256, offered) else {
            return Ok(None);
        };
        let result = signer.authenticate(session, username, hash).await?;
        offered.push(hash);
        if !factor_accepted(&result) && matches!(self, Self::Server(_)) {
            // OpenSSH PROTOCOL §1.10. The first normal USERAUTH_REQUEST
            // supplies the username. Its response may replace server-sig-algs.
            let current = session.server_signature_algorithms().await?;
            let excluded = current
                .as_ref()
                .is_some_and(|list| !list.contains(&Algorithm::Rsa { hash }));
            *self = Self::Account(current);
            if excluded {
                if let Some(corrected) =
                    next_rsa_signature(self.advertised(), prefer_sha256, offered)
                {
                    let result = signer.authenticate(session, username, corrected).await?;
                    offered.push(corrected);
                    return Ok(Some(result));
                }
            }
        }
        Ok(Some(result))
    }

    pub(super) fn has_alternative(&self, offered: &[Option<HashAlg>]) -> bool {
        !offered.is_empty() && next_rsa_signature(self.advertised(), false, offered).is_some()
    }
}

// A generic agent failure can be an explicit denial. Prefer the broadly
// supported SHA-256 flag up front, as in AsyncSSH and Go's SSH client.
// Local files still prefer SHA-512. An outer None means no choice remains,
// while Some(None) is russh's representation of the legacy RSA signature.
fn next_rsa_signature(
    advertised: Option<&[Algorithm]>,
    prefer_sha256: bool,
    offered: &[Option<HashAlg>],
) -> Option<Option<HashAlg>> {
    use HashAlg::{Sha256, Sha512};
    let order = if prefer_sha256 {
        [Some(Sha256), Some(Sha512), None]
    } else {
        [Some(Sha512), Some(Sha256), None]
    };
    order.into_iter().find(|hash| {
        !offered.contains(hash)
            && advertised.is_none_or(|algs| algs.contains(&Algorithm::Rsa { hash: *hash }))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use HashAlg::{Sha256, Sha512};

    #[test]
    fn rsa_offers_follow_each_signer_and_respect_the_latest_advertisement() {
        let sha512 = Algorithm::Rsa { hash: Some(Sha512) };
        let sha256 = Algorithm::Rsa { hash: Some(Sha256) };
        let both = [sha512.clone(), sha256.clone()];
        let local = |list: &[Algorithm], offered: &[Option<HashAlg>]| {
            next_rsa_signature(Some(list), false, offered)
        };
        let agent = |list: &[Algorithm]| next_rsa_signature(Some(list), true, &[]);
        assert_eq!(local(&both, &[]), Some(Some(Sha512)));
        assert_eq!(agent(&both), Some(Some(Sha256)));
        assert_eq!(agent(&[sha512]), Some(Some(Sha512)));
        assert_eq!(local(&[sha256], &[]), Some(Some(Sha256)));
        assert_eq!(local(&both, &[Some(Sha512)]), Some(Some(Sha256)));
        assert_eq!(local(&both, &[Some(Sha512), Some(Sha256)]), None);
        assert_eq!(
            local(&[Algorithm::Rsa { hash: None }], &[Some(Sha512)]),
            Some(None)
        );
        assert_eq!(agent(&[Algorithm::Ed25519]), None);
    }

    #[test]
    fn an_unadvertised_server_keeps_bounded_compatibility_fallbacks() {
        for agent in [false, true] {
            let mut offered = Vec::new();
            while let Some(hash) = next_rsa_signature(None, agent, &offered) {
                assert!(!offered.contains(&hash));
                offered.push(hash);
            }
            assert_eq!(offered.len(), 3);
            assert_eq!(offered[0], Some(if agent { Sha256 } else { Sha512 }));
            assert_eq!(offered[2], None);
        }
    }
}
