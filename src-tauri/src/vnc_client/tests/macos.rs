use super::*;
use openssl::bn::{BigNum, BigNumContext};
use openssl::hash::{hash, MessageDigest};
use openssl::symm::{Cipher, Crypter, Mode};

pub(super) const APPLE: &[u8] = b"RFB 003.889\n";
const USER: &str = "rémote";
const PASSWORD: &str = " 密码-longer-than-eight ";

pub(super) fn request(port: u16) -> DesktopConnectRequest {
    serde_json::from_value(serde_json::json!({
        "protocol": "vnc", "host": "127.0.0.1", "port": port,
        "vnc_auth": "macos", "username": USER, "password": PASSWORD,
    }))
    .unwrap()
}

/// Act as the server and independently recover both NUL-terminated fields.
pub(super) async fn challenge(
    stream: &mut (impl AsyncRead + io::AsyncWrite + Unpin),
    banner: &[u8],
    types: &[u8],
) {
    stream.write_all(banner).await.unwrap();
    expect_wire(stream, if banner == APPLE { RFB_38 } else { banner }).await;
    stream.write_u8(types.len() as u8).await.unwrap();
    stream.write_all(types).await.unwrap();
    expect_wire(stream, &[30]).await;

    let p = BigNum::get_rfc3526_prime_4096().unwrap();
    let g = BigNum::from_u32(5).unwrap();
    let private = BigNum::from_slice(&[0xab; 64]).unwrap();
    let mut public = BigNum::new().unwrap();
    let mut ctx = BigNumContext::new().unwrap();
    public.mod_exp(&g, &private, &p, &mut ctx).unwrap();
    stream.write_u16(5).await.unwrap();
    stream.write_u16(512).await.unwrap();
    stream.write_all(&p.to_vec()).await.unwrap();
    stream
        .write_all(&public.to_vec_padded(512).unwrap())
        .await
        .unwrap();

    let mut encrypted = [0; 128];
    let mut peer = [0; 512];
    stream.read_exact(&mut encrypted).await.unwrap();
    stream.read_exact(&mut peer).await.unwrap();
    let mut shared = BigNum::new().unwrap();
    shared
        .mod_exp(&BigNum::from_slice(&peer).unwrap(), &private, &p, &mut ctx)
        .unwrap();
    let key = hash(MessageDigest::md5(), &shared.to_vec_padded(512).unwrap()).unwrap();
    let mut decrypt = Crypter::new(Cipher::aes_128_ecb(), Mode::Decrypt, &key, None).unwrap();
    decrypt.pad(false);
    let mut plain = [0; 144];
    let used = decrypt.update(&encrypted, &mut plain).unwrap();
    assert_eq!(used + decrypt.finalize(&mut plain[used..]).unwrap(), 128);
    for (offset, value) in [(0, USER), (64, PASSWORD)] {
        assert_eq!(&plain[offset..offset + value.len()], value.as_bytes());
        assert_eq!(plain[offset + value.len()], 0);
    }
}

#[tokio::test]
async fn rejected_account_does_not_leak_server_text_or_retry_with_vnc_auth() {
    tokio::time::timeout(Duration::from_secs(5), async {
        for banner in [RFB_37, RFB_38] {
            // A real TCP socket may reset when the client discards the rejection
            // text. A duplex stream lets us verify the exact client bytes.
            let (mut client, mut stream) = io::duplex(2048);
            let server = async {
                challenge(&mut stream, banner, &[1, 2, 30]).await;
                let mut rejection = 1u32.to_be_bytes().to_vec();
                if banner == RFB_38 {
                    rejection.extend((PASSWORD.len() as u32).to_be_bytes());
                    rejection.extend(PASSWORD.as_bytes());
                }
                stream.write_all(&rejection).await.unwrap();
                assert_eq!(stream.read(&mut [0; 1]).await.unwrap(), 0);
            };
            let connect = async move {
                let mac = request(5900);
                let credentials = mac.to_vnc_config().unwrap().credentials;
                rfb::handshake(&mut client, credentials, PixelFormat::Bgrx8888).await
            };
            let (result, ()) = tokio::join!(connect, server);
            assert_eq!(result.unwrap_err().to_string(), "[vnc-macos-rejected]");
        }
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn legacy_profile_ignores_leftover_username_and_uses_standard_vnc_password() {
    let request: DesktopConnectRequest = serde_json::from_value(serde_json::json!({
        "protocol": "vnc", "host": "example.org", "port": 5900,
        "username": USER, "password": "password",
    }))
    .unwrap();
    let (mut client, mut server) = tokio::io::duplex(256);
    server.write_all(APPLE).await.unwrap();
    server.write_all(&[3, 30, 1, 2]).await.unwrap();
    server.write_all(&CHALLENGE).await.unwrap();
    server.write_all(&[0; 4]).await.unwrap();
    server.write_all(&[0, 1, 0, 1]).await.unwrap();
    server.write_all(&[0; 20]).await.unwrap();
    server.shutdown().await.unwrap();
    let config = request.to_vnc_config().unwrap();
    rfb::handshake(&mut client, config.credentials, PixelFormat::Bgrx8888)
        .await
        .unwrap();
    drop(client);
    expect_wire(&mut server, RFB_38).await;
    expect_wire(&mut server, &[2]).await;
    expect_wire(&mut server, &RESPONSE).await;
    expect_wire(&mut server, &[1]).await;
}

async fn failed_handshake(
    input: &[u8],
    credentials: VncCredentials<'_>,
    expected: &[u8],
) -> String {
    let (mut client, mut server) = tokio::io::duplex(4096);
    server.write_all(input).await.unwrap();
    server.shutdown().await.unwrap();
    let error = rfb::handshake(&mut client, credentials, PixelFormat::Bgrx8888)
        .await
        .unwrap_err();
    drop(client);
    let mut response = Vec::new();
    server.read_to_end(&mut response).await.unwrap();
    assert_eq!(response, expected);
    error.to_string()
}

#[tokio::test]
async fn requires_explicit_account_authentication_and_never_downgrades() {
    let mac = request(5900);
    let credentials = mac.to_vnc_config().unwrap().credentials;
    for standard in [
        VncCredentials::Standard(None),
        VncCredentials::Standard(Some("password")),
    ] {
        let input = [APPLE, &[6, 30, 33, 36, 31, 32, 35]].concat();
        assert_eq!(
            failed_handshake(&input, standard, RFB_38).await,
            "[vnc-macos-required]"
        );
    }
    for (banner, types, expected) in [
        (RFB_33, &[0, 0, 0, 2][..], RFB_33),
        (RFB_38, &[2, 1, 2], RFB_38),
        (APPLE, &[4, 33, 36, 31, 35], RFB_38),
    ] {
        let input = [banner, types].concat();
        assert_eq!(
            failed_handshake(&input, credentials, expected).await,
            "[vnc-macos-unsupported]"
        );
    }
}

#[tokio::test]
async fn invalid_dh_parameters_never_receive_a_login_record() {
    let mac = request(5900);
    let credentials = mac.to_vnc_config().unwrap().credentials;
    let expected = [RFB_38, &[30]].concat();
    for params in [
        [0, 1, 0, 128], // bad generator
        [0, 5, 0, 127], // short modulus
        [0, 5, 4, 1],   // oversized modulus
    ] {
        let input = [APPLE, &[1, 30], &params].concat();
        assert_eq!(
            failed_handshake(&input, credentials, &expected).await,
            "[vnc-macos-unsupported]"
        );
    }
    let prime = BigNum::get_rfc2409_prime_1024().unwrap().to_vec();
    let mut even = prime.clone();
    even[127] &= 0xfe;
    let mut one = vec![0; 128];
    one[127] = 1;
    let mut valid = vec![0; 128];
    valid[127] = 125;
    for (modulus, peer) in [(&even, &valid), (&prime, &one), (&prime, &prime)] {
        let input = [APPLE, &[1, 30, 0, 5, 0, 128], modulus, peer].concat();
        assert_eq!(
            failed_handshake(&input, credentials, &expected).await,
            "[vnc-macos-unsupported]"
        );
    }
}

#[tokio::test]
async fn validates_account_fields_before_connecting() {
    let max = "界".repeat(21);
    ard::validate_credentials(&max, &max).unwrap();
    for invalid in ["", "embedded\0nul", &"é".repeat(32)] {
        for (username, password) in [(invalid, PASSWORD), (USER, invalid)] {
            let mut mac = request(5900);
            mac.username = Some(username.into());
            mac.password = Some(password.into());
            let error = VncClient::connect(
                &mac.to_vnc_config().unwrap(),
                Arc::new(|_| panic!("attempted a connection")),
            )
            .await
            .err()
            .unwrap();
            assert_eq!(error.to_string(), "[vnc-macos-credentials]");
        }
    }
}
