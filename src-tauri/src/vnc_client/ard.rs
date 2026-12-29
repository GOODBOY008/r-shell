//! Apple Remote Desktop security type 30. Only the login record is encrypted.
//! This exchange does not authenticate the server or protect the RFB stream.

use anyhow::{ensure, Context, Result};
use openssl::bn::{BigNum, BigNumContext, BigNumRef};
use openssl::hash::{hash, MessageDigest};
use openssl::rand::rand_priv_bytes;
use openssl::symm::{Cipher, Crypter, Mode};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use zeroize::{Zeroize, Zeroizing};

const FIELD_BYTES: usize = 64;
const RECORD_BYTES: usize = 2 * FIELD_BYTES;

pub(super) fn validate_credentials(username: &str, password: &str) -> Result<()> {
    ensure!(
        !username.trim().is_empty()
            && !password.is_empty()
            && [username, password]
                .iter()
                .all(|s| s.len() < FIELD_BYTES && !s.contains('\0')),
        "[vnc-macos-credentials]"
    );
    Ok(())
}

pub(super) async fn authenticate(
    stream: &mut (impl AsyncRead + AsyncWrite + Unpin),
    username: &str,
    password: &str,
) -> Result<()> {
    let generator = stream.read_u16().await?;
    let width = usize::from(stream.read_u16().await?);
    // Bound both the allocation and the cost of server-controlled DH parameters.
    ensure!(
        generator >= 2 && (128..=1024).contains(&width),
        "[vnc-macos-unsupported]"
    );
    let mut modulus = vec![0; width];
    let mut peer = vec![0; width];
    stream.read_exact(&mut modulus).await?;
    stream.read_exact(&mut peer).await?;

    let (public, secret) = tokio::task::spawn_blocking(move || {
        // A fresh fixed-width exponent, shorter than every accepted modulus.
        let mut random = Zeroizing::new([0u8; 64]);
        rand_priv_bytes(&mut random[..])?;
        random[0] |= 0x80;
        let mut private = BigNum::new_secure()?;
        private.copy_from_slice(&random[..])?;
        private.set_const_time();
        derive_keys(generator, &modulus, &peer, &private)
    })
    .await?
    .context("[vnc-macos-unsupported]")?;
    let mut response = encrypt_credentials(username, password, secret)?;
    response.extend_from_slice(&public);
    stream.write_all(&response).await?;
    Ok(())
}

fn derive_keys(
    generator: u16,
    modulus: &[u8],
    peer: &[u8],
    private: &BigNumRef,
) -> Result<(Vec<u8>, Zeroizing<Vec<u8>>)> {
    let width = modulus.len() as i32;
    let p = BigNum::from_slice(modulus)?;
    ensure!(
        p.num_bits() == 8 * width && p.is_odd(),
        "Invalid DH modulus"
    );
    let g = BigNum::from_u32(u32::from(generator))?;
    let peer = BigNum::from_slice(peer)?;
    let one = BigNum::from_u32(1)?;
    let mut limit = p.to_owned()?;
    limit.sub_word(1)?;
    ensure!(peer > one && peer < limit, "Invalid DH public key");

    let mut ctx = BigNumContext::new_secure()?;
    let mut public = BigNum::new()?;
    let mut secret = BigNum::new_secure()?;
    public.mod_exp(&g, private, &p, &mut ctx)?;
    secret.mod_exp(&peer, private, &p, &mut ctx)?;
    ensure!(
        public > one && public < limit && secret > one && secret < limit,
        "Invalid DH exchange"
    );
    // ARD hashes the full big-endian field, including any leading zeroes.
    // OpenSSL's unpadded DH_compute_key strips those zeroes.
    Ok((
        public.to_vec_padded(width)?,
        Zeroizing::new(secret.to_vec_padded(width)?),
    ))
}

fn encrypt_credentials(
    username: &str,
    password: &str,
    secret: Zeroizing<Vec<u8>>,
) -> Result<Vec<u8>> {
    // The protocol mandates MD5 and unpadded AES-128-ECB for exactly eight blocks.
    let mut key = hash(MessageDigest::md5(), &secret)?;
    let cipher = Cipher::aes_128_ecb();
    let encryptor = Crypter::new(cipher, Mode::Encrypt, &key, None);
    key.zeroize();
    let mut encryptor = encryptor?;
    encryptor.pad(false);

    let mut record = Zeroizing::new([0u8; RECORD_BYTES]);
    rand_priv_bytes(&mut record[..])?;
    for (field, value) in record
        .as_chunks_mut::<FIELD_BYTES>()
        .0
        .iter_mut()
        .zip([username, password])
    {
        *field
            .get_mut(value.len())
            .context("[vnc-macos-credentials]")? = 0;
        field[..value.len()].copy_from_slice(value.as_bytes());
    }
    let mut response = vec![0; RECORD_BYTES + cipher.block_size()];
    let used = encryptor.update(&record[..], &mut response)?;
    let total = used + encryptor.finalize(&mut response[used..])?;
    ensure!(total == RECORD_BYTES, "Invalid ARD login record");
    response.truncate(total);
    Ok(response)
}

#[test]
fn hashes_and_transmits_full_width_values_with_leading_zeroes() {
    // g=5, peer=5^3, private=2. Independently generated first AES blocks
    // using MD5(126 zero bytes || 0x3d09) as the key.
    let modulus = BigNum::get_rfc2409_prime_1024().unwrap().to_vec();
    let private = BigNum::from_u32(2).unwrap();
    let (public, secret) = derive_keys(5, &modulus, &[125], &private).unwrap();
    let mut expected = [0; 128];
    expected[127] = 25;
    assert_eq!(public, expected);
    let encrypted = encrypt_credentials("account-01234567", "secret-012345678", secret).unwrap();
    assert_eq!(
        &encrypted[..16],
        &[
            0x57, 0x20, 0xb9, 0x8a, 0xfd, 0xe2, 0xdf, 0x93, 0xdb, 0x4c, 0xac, 0x72, 0x6b, 0x12,
            0x86, 0x7d,
        ]
    );
    assert_eq!(
        &encrypted[64..80],
        &[
            0x3c, 0x6b, 0x8a, 0xf9, 0x9a, 0x0c, 0xad, 0x66, 0xbc, 0x7d, 0x51, 0xe3, 0xc1, 0x47,
            0x66, 0xe5,
        ]
    );
}
