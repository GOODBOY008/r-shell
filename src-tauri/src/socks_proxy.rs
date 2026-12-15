use anyhow::Result;
use russh::client::Msg;
use russh::ChannelMsg;
use socket2::{Domain, Protocol, Socket, Type};
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc,
};
use std::task::{Context, Poll};
use tokio::io::{AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio_util::sync::CancellationToken;

use crate::forwarding::{error_summary, Activity, Traffic};
use crate::ssh::{bounded_channel_close, Client};

/// Safe to display in run history. Keep credentials, raw SOCKS bytes and
/// destination names out of diagnostics.
#[derive(Debug, thiserror::Error)]
#[error("{0}")]
pub(crate) struct SocksProtocolError(&'static str);

/// Read bytes from `stream` until a null byte (0x00) is encountered.
/// Returns everything up to **and including** the null byte.
async fn read_until_null(stream: &mut TcpStream) -> Result<Vec<u8>> {
    let mut buf = Vec::new();
    let mut single = [0u8; 1];
    loop {
        stream.read_exact(&mut single).await?;
        anyhow::ensure!(
            buf.len() < 1024,
            SocksProtocolError("SOCKS4 handshake field too long")
        );
        buf.push(single[0]);
        if single[0] == 0 {
            return Ok(buf);
        }
    }
}

/// Local and dynamic forwards share a bind namespace. Ask the OS for the
/// actual bind result, including conflicts with listeners in other apps.
/// The legacy SOCKS command may request port zero.
pub(crate) fn bind_listener(
    bind_addr: &str,
    bind_port: u16,
) -> Result<(tokio::net::TcpListener, u16)> {
    let addr = SocketAddr::new(bind_addr.parse()?, bind_port);
    let socket = Socket::new(Domain::for_address(addr), Type::STREAM, Some(Protocol::TCP))?;
    // Windows SO_REUSEADDR can hijack another live listener.
    #[cfg(not(windows))]
    socket.set_reuse_address(true)?;
    socket.bind(&addr.into())?;
    socket.listen(128)?;
    socket.set_nonblocking(true)?;
    let listener = tokio::net::TcpListener::from_std(socket.into())?;
    let actual_port = listener.local_addr()?.port();

    Ok((listener, actual_port))
}

// A client can disappear before accept completes. Keep established streams
// alive in that case, and avoid spinning on resource exhaustion.
fn accept_retry_delay(kind: std::io::ErrorKind) -> Option<std::time::Duration> {
    use std::io::ErrorKind::*;
    match kind {
        ConnectionAborted | ConnectionReset | Interrupted | WouldBlock => {
            Some(std::time::Duration::ZERO)
        }
        InvalidInput | NotConnected | PermissionDenied => None,
        _ => Some(std::time::Duration::from_millis(250)),
    }
}

/// Shared accept loop for a local TCP forward or a SOCKS proxy. Dropping
/// the listener releases its port before stop returns. Handshakes as well
/// as established streams observe the same session-scoped cancellation.
pub(crate) async fn run_listener(
    listener: tokio::net::TcpListener,
    handle: Arc<russh::client::Handle<Client>>,
    target: Option<(String, u16)>,
    activity: Activity,
) -> Result<()> {
    let cancel = activity.cancellation();
    let mut check = tokio::time::interval(std::time::Duration::from_secs(1));
    loop {
        tokio::select! {
            biased;
            _ = cancel.cancelled() => return Ok(()),
            _ = check.tick() => {
                if handle.is_closed() {
                    cancel.cancel();
                    return Ok(());
                }
            }
            accept = listener.accept() => {
                let (stream, peer) = match accept {
                    Ok(pair) => pair,
                    Err(error) => {
                        let Some(delay) = accept_retry_delay(error.kind()) else {
                            return Err(error.into());
                        };
                        if !delay.is_zero() {
                            activity.error(error_summary("Listener accept failed", &error.into()));
                            tokio::select! {
                                _ = cancel.cancelled() => return Ok(()),
                                _ = tokio::time::sleep(delay) => {}
                            }
                        }
                        continue;
                    }
                };
                let handle = handle.clone();
                let activity = activity.clone();
                let target = target.clone();
                let cancel = cancel.clone();
                tokio::spawn(async move {
                    let _stream = activity.stream();
                    let dynamic = target.is_none();
                    let connect = async {
                        if let Some((host, port)) = target {
                            let channel = PendingChannel::open(handle, host, port, peer).await?;
                            Ok((stream, channel.into_channel()))
                        } else {
                            socks_handshake(stream, handle).await
                        }
                    };
                    let handshake = tokio::select! {
                        biased;
                        _ = cancel.cancelled() => return,
                        result = tokio::time::timeout(std::time::Duration::from_secs(30), connect) => result,
                    };
                    match handshake {
                        Ok(Ok((stream, channel))) => {
                            if let Err(e) = relay_with_cancel(stream, channel, cancel, &activity.traffic).await {
                                activity.error(error_summary("Payload relay failed", &e));
                            }
                        }
                        Ok(Err(e)) => {
                            let stage = if dynamic { "SOCKS connection failed" } else { "Target connection failed" };
                            activity.error(error_summary(stage, &e));
                        }
                        Err(_) => activity.error("Forwarding connection timed out".into()),
                    }
                });
            }
        }
    }
}

/// russh does not cancel a direct-tcpip request once queued. Let the
/// confirmation complete even when the SOCKS client has already gone away.
/// The guard also covers failed writes of the final SOCKS reply.
struct PendingChannel(Option<russh::Channel<Msg>>);

impl PendingChannel {
    async fn open(
        handle: Arc<russh::client::Handle<Client>>,
        host: String,
        port: u16,
        origin: std::net::SocketAddr,
    ) -> Result<Self, russh::Error> {
        tokio::spawn(async move {
            let channel = handle
                .channel_open_direct_tcpip(
                    host,
                    u32::from(port),
                    origin.ip().to_string(),
                    u32::from(origin.port()),
                )
                .await?;
            Ok(Self(Some(channel)))
        })
        .await
        .map_err(|_| russh::Error::Disconnect)?
    }

    fn into_channel(mut self) -> russh::Channel<Msg> {
        self.0
            .take()
            .expect("pending channel is consumed only once")
    }
}

impl Drop for PendingChannel {
    fn drop(&mut self) {
        if let Some(channel) = self.0.take() {
            tokio::spawn(async move { bounded_channel_close(&channel).await });
        }
    }
}

// ── SOCKS4 / SOCKS5 connection handler ──────────────────────────────────

async fn socks_handshake(
    mut stream: TcpStream,
    ssh_handle: Arc<russh::client::Handle<Client>>,
) -> Result<(TcpStream, russh::Channel<Msg>)> {
    // Read the fixed greeting first: version byte + one protocol-specific
    // byte (SOCKS4 command / SOCKS5 method count). Reading exactly this much
    // — instead of peeking — tolerates clients whose greeting arrives split
    // across TCP segments.
    let mut greeting = [0u8; 2];
    stream.read_exact(&mut greeting).await?;

    match greeting[0] {
        // ── SOCKS4 / SOCKS4a ──────────────────────────────────────────
        0x04 => {
            let cmd = greeting[1];
            if cmd != 1 {
                send_socks4_reply(&mut stream, 0x5b).await?;
                return Err(SocksProtocolError("SOCKS4 only supports CONNECT").into());
            }
            // Remainder of the 8-byte header: DSTPORT(2) + DSTIP(4)
            let mut rest = [0u8; 6];
            stream.read_exact(&mut rest).await?;
            let port = u16::from_be_bytes([rest[0], rest[1]]);
            let ip_bytes = [rest[2], rest[3], rest[4], rest[5]];

            // SOCKS4a: domain name follows if ip is 0.0.0.x (with x != 0)
            let host =
                if ip_bytes[0] == 0 && ip_bytes[1] == 0 && ip_bytes[2] == 0 && ip_bytes[3] != 0 {
                    // SOCKS4a: read USERID (null-terminated), then domain name (null-terminated)
                    let _userid = read_until_null(&mut stream).await?;
                    let mut domain = read_until_null(&mut stream).await?;
                    if !domain.is_empty() && domain[domain.len() - 1] == 0 {
                        domain.pop();
                    }
                    String::from_utf8_lossy(&domain).to_string()
                } else {
                    // SOCKS4: read and discard USERID
                    let _userid = read_until_null(&mut stream).await?;
                    std::net::Ipv4Addr::from(ip_bytes).to_string()
                };

            tracing::debug!("SOCKS4 CONNECT {host}:{port}");

            let channel =
                match PendingChannel::open(ssh_handle, host, port, stream.peer_addr()?).await {
                    Ok(channel) => channel,
                    Err(e) => {
                        send_socks4_reply(&mut stream, 0x5b).await?;
                        return Err(anyhow::Error::new(e).context("SSH direct-tcpip failed"));
                    }
                };

            send_socks4_reply(&mut stream, 0x5a).await?;

            Ok((stream, channel.into_channel()))
        }

        // ── SOCKS5 ────────────────────────────────────────────────────
        0x05 => {
            let nmethods = greeting[1] as usize;
            let mut methods = vec![0u8; nmethods];
            stream.read_exact(&mut methods).await?;
            if !methods.contains(&0x00) {
                send_socks5_method_response(&mut stream, 0xff).await?;
                return Err(SocksProtocolError(
                    "SOCKS5 client did not offer the no-authentication method",
                )
                .into());
            }
            send_socks5_method_response(&mut stream, 0x00).await?;

            // Read CONNECT request (VER, CMD, RSV, ATYP)
            let mut hdr = [0u8; 4];
            stream.read_exact(&mut hdr).await?;
            if hdr[0] != 5 || hdr[1] != 1 {
                send_socks5_reply(&mut stream, 0x07).await?;
                let reason = if hdr[0] != 5 {
                    "Invalid SOCKS5 request version"
                } else {
                    "SOCKS5 only supports CONNECT"
                };
                return Err(SocksProtocolError(reason).into());
            }
            let atyp = hdr[3];

            let (host, port) = match atyp {
                1 => {
                    let mut addr = [0u8; 4];
                    stream.read_exact(&mut addr).await?;
                    let mut p = [0u8; 2];
                    stream.read_exact(&mut p).await?;
                    (
                        std::net::Ipv4Addr::from(addr).to_string(),
                        u16::from_be_bytes(p),
                    )
                }
                3 => {
                    let mut len = [0u8; 1];
                    stream.read_exact(&mut len).await?;
                    let mut domain = vec![0u8; len[0] as usize];
                    stream.read_exact(&mut domain).await?;
                    let mut p = [0u8; 2];
                    stream.read_exact(&mut p).await?;
                    (
                        String::from_utf8_lossy(&domain).to_string(),
                        u16::from_be_bytes(p),
                    )
                }
                4 => {
                    let mut addr = [0u8; 16];
                    stream.read_exact(&mut addr).await?;
                    let mut p = [0u8; 2];
                    stream.read_exact(&mut p).await?;
                    (
                        std::net::Ipv6Addr::from(addr).to_string(),
                        u16::from_be_bytes(p),
                    )
                }
                _ => {
                    send_socks5_reply(&mut stream, 0x08).await?;
                    return Err(SocksProtocolError("Unsupported SOCKS5 address type").into());
                }
            };

            tracing::debug!("SOCKS5 CONNECT {host}:{port}");

            let channel =
                match PendingChannel::open(ssh_handle, host, port, stream.peer_addr()?).await {
                    Ok(channel) => channel,
                    Err(e) => {
                        let rep = socks5_rep_for_channel_error(&e);
                        send_socks5_reply(&mut stream, rep).await?;
                        return Err(anyhow::Error::new(e).context("SSH direct-tcpip failed"));
                    }
                };

            send_socks5_reply(&mut stream, 0x00).await?;

            Ok((stream, channel.into_channel()))
        }

        _ => Err(SocksProtocolError("Unsupported SOCKS version").into()),
    }
}

// ── bidirectional relay ─────────────────────────────────────────────────

/// Count exactly the bytes the underlying writer accepted, including partial
/// writes followed by cancellation. Relay EOF and backpressure are unchanged.
struct CountedWriter<'a, W> {
    writer: W,
    bytes: &'a AtomicU64,
}

impl<W: AsyncWrite + Unpin> AsyncWrite for CountedWriter<'_, W> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        let written = std::task::ready!(Pin::new(&mut self.writer).poll_write(cx, buf))?;
        self.bytes.fetch_add(written as u64, Ordering::Relaxed);
        Poll::Ready(Ok(written))
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.writer).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.writer).poll_shutdown(cx)
    }
}

/// Copy both directions concurrently. A TCP half-close must send SSH EOF
/// without cutting off a response. Cancellation interrupts blocked writes too.
pub(crate) async fn relay_with_cancel(
    mut local: TcpStream,
    mut channel: russh::Channel<Msg>,
    cancel: CancellationToken,
    traffic: &Traffic,
) -> Result<()> {
    let (mut reader, writer) = local.split();
    let mut writer = CountedWriter {
        writer,
        bytes: &traffic.ssh_to_socket,
    };
    let mut upstream = CountedWriter {
        writer: channel.make_writer(),
        bytes: &traffic.socket_to_ssh,
    };
    let result = {
        let upload = async {
            tokio::io::copy(&mut reader, &mut upstream).await?;
            upstream.shutdown().await
        };
        tokio::pin!(upload);
        let mut sent_eof = false;
        let mut received_eof = false;
        let transfer = async {
            while !sent_eof || !received_eof {
                tokio::select! {
                    result = &mut upload, if !sent_eof => {
                        result?;
                        sent_eof = true;
                    }
                    msg = channel.wait() => match msg {
                        Some(ChannelMsg::Data { data }) => writer.write_all(&data).await?,
                        Some(ChannelMsg::Eof) => {
                            writer.shutdown().await?;
                            received_eof = true;
                        }
                        Some(ChannelMsg::Close) | None => break,
                        _ => {}
                    }
                }
            }
            Ok(())
        };
        tokio::select! {
            biased;
            _ = cancel.cancelled() => Ok(()),
            result = transfer => result,
        }
    };
    drop(local);
    bounded_channel_close(&channel).await;
    result
}

/// Map an SSH channel-open failure to the closest SOCKS5 reply code
/// (RFC 1928 REP): 0x02 "connection not allowed by ruleset" for a forwarding
/// administratively prohibited by the server, 0x05 "connection refused" when
/// the server could not reach the target, 0x01 otherwise.
fn socks5_rep_for_channel_error(e: &russh::Error) -> u8 {
    match e {
        russh::Error::ChannelOpenFailure(russh::ChannelOpenFailure::AdministrativelyProhibited) => {
            0x02
        }
        russh::Error::ChannelOpenFailure(russh::ChannelOpenFailure::ConnectFailed) => 0x05,
        _ => 0x01,
    }
}

// ── SOCKS4 helpers ──────────────────────────────────────────────────────

async fn send_socks4_reply(stream: &mut TcpStream, status: u8) -> Result<()> {
    let reply = [0u8, status, 0u8, 0u8, 0u8, 0u8, 0u8, 0u8];
    stream.write_all(&reply).await?;
    Ok(())
}

// ── SOCKS5 helpers ──────────────────────────────────────────────────────

async fn send_socks5_method_response(stream: &mut TcpStream, method: u8) -> Result<()> {
    stream.write_all(&[0x05, method]).await?;
    Ok(())
}

async fn send_socks5_reply(stream: &mut TcpStream, rep: u8) -> Result<()> {
    let reply = [
        0x05, // VER
        rep,  // REP
        0x00, // RSV
        0x01, // ATYP = IPv4
        0x00, 0x00, 0x00, 0x00, // BND.ADDR = 0.0.0.0
        0x00, 0x00, // BND.PORT = 0
    ];
    stream.write_all(&reply).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    // End-to-end tests against the docker fixture in
    // src-tauri/docker/default-key-sshd (user `testuser`, committed throwaway
    // keypair — see that directory's README). The stock image disables TCP
    // forwarding, so run the container with the override:
    //
    //   docker build -t rshell-default-key-sshd src-tauri/docker/default-key-sshd
    //   docker run -d --name rshell-sshd-default-key -p 2224:22 \
    //     rshell-default-key-sshd /usr/sbin/sshd -D -e -o AllowTcpForwarding=yes
    //
    // Then: cargo test --lib socks_proxy -- --ignored --nocapture
    //
    // The curl test MUST use the multi_thread runtime flavor: a blocking
    // std::process::Command on the default current-thread runtime starves
    // the proxy's accept-loop task and turns every request into a timeout
    // that looks like a relay bug.
    use super::*;
    use crate::ssh::{AuthMethod, SshClient, SshConfig};
    use std::time::Duration;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[test]
    fn accept_retries_peer_errors_and_backs_off_for_resource_errors() {
        use std::io::ErrorKind::*;
        assert_eq!(accept_retry_delay(ConnectionAborted), Some(Duration::ZERO));
        assert_eq!(accept_retry_delay(ConnectionReset), Some(Duration::ZERO));
        assert!(accept_retry_delay(Other).is_some_and(|delay| !delay.is_zero()));
        assert_eq!(accept_retry_delay(InvalidInput), None);
    }

    fn endpoint() -> (String, u16) {
        let host =
            std::env::var("RSHELL_TEST_SSH_HOST").unwrap_or_else(|_| "127.0.0.1".to_string());
        let port = std::env::var("RSHELL_TEST_SSH_PORT")
            .ok()
            .and_then(|p| p.parse().ok())
            .unwrap_or(2224);
        (host, port)
    }

    fn fixture_key() -> String {
        std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("docker/default-key-sshd/id_rsa")
            .to_string_lossy()
            .into_owned()
    }

    /// Connect to the fixture over SSH and return the session handle the
    /// SOCKS proxy relays through (the same primitive the Tauri command uses
    /// via ConnectionManager::start_socks_proxy).
    async fn connected_handle() -> (SshClient, Arc<russh::client::Handle<Client>>) {
        let (host, port) = endpoint();
        let mut client = SshClient::new();
        client
            .connect(&SshConfig {
                host,
                port,
                username: "testuser".to_string(),
                auth_method: AuthMethod::PublicKey {
                    key_path: fixture_key(),
                    passphrase: None,
                },
                compression: true,
                keepalive_interval: Some(60),
                keepalive_max: Some(3),
                connect_timeout: 10,
                proxy: None,
                host_key_policy: crate::ssh::HostKeyPolicy::default(),
                require_known_host_key: false,
                tunnel: None,
                x11: None,
                terminal_only: false,
            })
            .await
            .expect("SSH connect to fixture");
        let handle = client.get_session_handle().expect("session handle");
        (client, handle)
    }

    #[tokio::test]
    async fn traffic_counts_accepted_bytes_during_a_partial_write() {
        let bytes = AtomicU64::new(0);
        let (socket, mut peer) = tokio::io::duplex(3);
        let mut writer = CountedWriter {
            writer: socket,
            bytes: &bytes,
        };
        {
            let mut send = Box::pin(writer.write_all(b"hello"));
            assert!(futures::poll!(&mut send).is_pending());
            assert_eq!(bytes.load(Ordering::Relaxed), 3);
            // Cancelling the blocked write must not count the two unsent bytes.
        }
        writer.shutdown().await.unwrap();
        let mut received = Vec::new();
        peer.read_to_end(&mut received).await.unwrap();
        assert_eq!(received, b"hel");
        assert_eq!(bytes.load(Ordering::Relaxed), 3);
        drop(peer);
        assert!(writer.write_all(b"x").await.is_err());
        assert_eq!(bytes.load(Ordering::Relaxed), 3);
    }

    #[tokio::test]
    #[ignore = "requires OpenSSH with host.docker.internal"]
    async fn abandoned_connect_closes_the_confirmed_channel_without_closing_ssh() {
        let (mut client, handle) = connected_handle().await;
        let service = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = service.local_addr().unwrap();
        // Drop the task's result before the relay can take ownership, just as
        // a cancelled handshake would. The target should get EOF promptly.
        let task = tokio::spawn(PendingChannel::open(
            handle,
            "host.docker.internal".into(),
            origin.port(),
            origin,
        ));
        drop(task);
        tokio::time::timeout(Duration::from_secs(5), async {
            let (mut stream, _) = service.accept().await.unwrap();
            assert_eq!(stream.read(&mut [0]).await.unwrap(), 0);
        })
        .await
        .expect("unclaimed channel must close");
        assert_eq!(
            client.execute_command("printf alive").await.unwrap(),
            "alive"
        );
        client.disconnect().await.unwrap();
    }

    /// Minimal SOCKS5 client: negotiate no-auth, CONNECT, return the stream
    /// and the reply's REP byte.
    async fn socks5_connect(
        proxy_port: u16,
        atyp: u8,
        host: &str,
        dst_port: u16,
    ) -> (TcpStream, u8) {
        let mut s = TcpStream::connect(("127.0.0.1", proxy_port))
            .await
            .expect("connect to local SOCKS listener");
        s.write_all(&[0x05, 0x01, 0x00]).await.unwrap();
        let mut method = [0u8; 2];
        tokio::time::timeout(Duration::from_secs(5), s.read_exact(&mut method))
            .await
            .expect("method reply timeout")
            .unwrap();
        assert_eq!([0x05, 0x00], method, "server must pick no-auth");

        let mut req = vec![0x05, 0x01, 0x00, atyp];
        match atyp {
            1 => {
                let ip: std::net::Ipv4Addr = host.parse().expect("ipv4");
                req.extend_from_slice(&ip.octets());
            }
            3 => {
                req.push(host.len() as u8);
                req.extend_from_slice(host.as_bytes());
            }
            _ => panic!("test only uses atyp 1/3"),
        }
        req.extend_from_slice(&dst_port.to_be_bytes());
        s.write_all(&req).await.unwrap();

        let mut reply_head = [0u8; 4];
        tokio::time::timeout(Duration::from_secs(10), s.read_exact(&mut reply_head))
            .await
            .expect("connect reply timeout")
            .unwrap();
        assert_eq!(0x05, reply_head[0], "reply VER");
        let rep = reply_head[1];
        let addr_len = match reply_head[3] {
            1 => 4,
            4 => 16,
            3 => {
                let mut l = [0u8; 1];
                s.read_exact(&mut l).await.unwrap();
                l[0] as usize
            }
            _ => 0,
        };
        let mut rest = vec![0u8; addr_len + 2];
        s.read_exact(&mut rest).await.unwrap();
        (s, rep)
    }

    /// Minimal SOCKS4 client (empty userid).
    async fn socks4_connect(proxy_port: u16, dst_port: u16) -> (TcpStream, u8) {
        let mut s = TcpStream::connect(("127.0.0.1", proxy_port))
            .await
            .expect("connect to local SOCKS listener");
        let port_hi = (dst_port >> 8) as u8;
        let port_lo = (dst_port & 0xff) as u8;
        s.write_all(&[0x04, 0x01, port_hi, port_lo, 127, 0, 0, 1, 0x00])
            .await
            .unwrap();
        let mut reply = [0u8; 8];
        tokio::time::timeout(Duration::from_secs(10), s.read_exact(&mut reply))
            .await
            .expect("socks4 reply timeout")
            .unwrap();
        assert_eq!(0, reply[0], "socks4 reply VN");
        (s, reply[1])
    }

    /// Read the target's SSH banner through the relay (server → client).
    async fn read_ssh_banner(s: &mut TcpStream) -> String {
        let mut buf = vec![0u8; 256];
        let n = tokio::time::timeout(Duration::from_secs(5), s.read(&mut buf))
            .await
            .expect("banner read timeout")
            .expect("banner read");
        let banner = String::from_utf8_lossy(&buf[..n]).into_owned();
        assert!(
            banner.starts_with("SSH-"),
            "expected SSH banner through relay, got: {banner}"
        );
        banner
    }

    async fn start_proxy_on_ephemeral_port(
        handle: Arc<russh::client::Handle<Client>>,
    ) -> (u16, CancellationToken) {
        let cancel = CancellationToken::new();
        let (listener, port) = bind_listener("127.0.0.1", 0).expect("bind proxy listener");
        assert_ne!(0, port, "ephemeral bind must report a real port");
        tokio::spawn(run_listener(
            listener,
            handle,
            None,
            Activity::for_test(cancel.clone()),
        ));
        (port, cancel)
    }

    #[tokio::test]
    #[ignore]
    async fn socks5_ipv4_relay_is_bidirectional() {
        let (mut client, handle) = connected_handle().await;
        let (port, cancel) = start_proxy_on_ephemeral_port(handle).await;

        let (mut s, rep) = socks5_connect(port, 1, "127.0.0.1", 22).await;
        assert_eq!(0, rep, "SOCKS5 CONNECT to sshd should succeed");

        // server → client: banner arrives through the tunnel
        read_ssh_banner(&mut s).await;

        // client → server: send our banner, the server must keep talking
        s.write_all(b"SSH-2.0-rshell-socks-e2e\r\n").await.unwrap();
        let mut buf = vec![0u8; 512];
        let n = tokio::time::timeout(Duration::from_secs(5), s.read(&mut buf))
            .await
            .expect("post-banner read timeout")
            .expect("post-banner read");
        assert!(n > 0, "server should send kexinit after our banner");

        cancel.cancel();
        client.disconnect().await.ok();
    }

    #[tokio::test]
    #[ignore]
    async fn socks5_domain_relay_works() {
        let (mut client, handle) = connected_handle().await;
        let (port, cancel) = start_proxy_on_ephemeral_port(handle).await;

        let (mut s, rep) = socks5_connect(port, 3, "localhost", 22).await;
        assert_eq!(0, rep, "SOCKS5 CONNECT by domain should succeed");
        read_ssh_banner(&mut s).await;

        cancel.cancel();
        client.disconnect().await.ok();
    }

    #[tokio::test]
    #[ignore]
    async fn socks4_relay_works() {
        let (mut client, handle) = connected_handle().await;
        let (port, cancel) = start_proxy_on_ephemeral_port(handle).await;

        let (mut s, status) = socks4_connect(port, 22).await;
        assert_eq!(0x5A, status, "SOCKS4 request granted code");
        read_ssh_banner(&mut s).await;

        cancel.cancel();
        client.disconnect().await.ok();
    }

    #[tokio::test]
    #[ignore]
    async fn refused_target_returns_error_reply() {
        let (mut client, handle) = connected_handle().await;
        let (port, cancel) = start_proxy_on_ephemeral_port(handle).await;

        // Port 9 (discard) is not listening in the Alpine fixture.
        let (_s, rep) = socks5_connect(port, 1, "127.0.0.1", 9).await;
        assert_ne!(0, rep, "refused target must yield a non-zero REP");

        let (_s, status) = socks4_connect(port, 9).await;
        assert_eq!(0x5B, status, "SOCKS4 refused target code");

        cancel.cancel();
        client.disconnect().await.ok();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    #[ignore]
    async fn curl_http_through_proxy_end_to_end() {
        // HTTP server on the local host; the container reaches it via
        // host.docker.internal, so the full path is
        // curl → local SOCKS → SSH channel → container → host HTTP server.
        let dir = std::env::temp_dir().join("rshell-socks-e2e");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("marker.txt"), "socks-e2e-ok").unwrap();

        let mut python = std::process::Command::new("python3")
            .args(["-m", "http.server", "18080", "--bind", "127.0.0.1"])
            .arg("--directory")
            .arg(&dir)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .expect("spawn python http.server");
        for _ in 0..50 {
            if TcpStream::connect("127.0.0.1:18080").await.is_ok() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }

        let (mut client, handle) = connected_handle().await;
        let (port, cancel) = start_proxy_on_ephemeral_port(handle).await;

        // --socks5-hostname: DNS resolution happens on the SSH side (ATYP=3).
        let out = std::process::Command::new("curl")
            .args([
                "-s",
                "--max-time",
                "10",
                "--socks5-hostname",
                &format!("127.0.0.1:{port}"),
                "http://host.docker.internal:18080/marker.txt",
            ])
            .output()
            .expect("run curl");
        assert!(
            out.status.success(),
            "curl through SOCKS5 failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        assert_eq!(
            "socks-e2e-ok",
            String::from_utf8_lossy(&out.stdout).trim(),
            "HTTP body through the tunnel"
        );

        // --socks4a: remote-DNS SOCKS4 path.
        let out4 = std::process::Command::new("curl")
            .args([
                "-s",
                "--max-time",
                "10",
                "--socks4a",
                &format!("127.0.0.1:{port}"),
                "http://host.docker.internal:18080/marker.txt",
            ])
            .output()
            .expect("run curl socks4a");
        assert!(
            out4.status.success(),
            "curl through SOCKS4a failed: {}",
            String::from_utf8_lossy(&out4.stderr)
        );
        assert_eq!("socks-e2e-ok", String::from_utf8_lossy(&out4.stdout).trim());

        cancel.cancel();
        client.disconnect().await.ok();
        python.kill().ok();
        python.wait().ok();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    #[ignore]
    async fn session_death_stops_listener() {
        // The accept loop polls Handle::is_closed every SESSION_DEATH_POLL,
        // so the listener must be gone within that window (plus slack for
        // session teardown) after the SSH session dies server-side — no
        // explicit stop, no lingering accept queue.
        //
        // SshClient::disconnect() only closes the transport when this test
        // holds the last Arc reference, and the proxy's handle is another
        // one — so killing the server-side sshd session process is the way
        // to make the session genuinely die (TCP reset → russh event loop
        // exits → is_closed). multi_thread flavor: docker exec is a
        // blocking std Command that would starve a current-thread runtime.
        let fixture_container = std::env::var("RSHELL_TEST_FIXTURE_CONTAINER")
            .unwrap_or_else(|_| "rshell-sshd-default-key".to_string());
        let (mut client, handle) = connected_handle().await;
        let (port, _cancel) = start_proxy_on_ephemeral_port(handle).await;

        // Sanity: the proxy is relaying before the session dies.
        let (mut s, rep) = socks5_connect(port, 3, "localhost", 22).await;
        assert_eq!(0, rep);
        read_ssh_banner(&mut s).await;
        drop(s);

        let killed = std::process::Command::new("docker")
            .args([
                "exec",
                &fixture_container,
                "pkill",
                "-9",
                "-f",
                "sshd: testuser",
            ])
            .status()
            .expect("docker exec pkill must run")
            .success();
        assert!(killed, "must kill the server-side sshd session process");

        let gone = tokio::time::timeout(Duration::from_secs(8), async {
            loop {
                match TcpStream::connect(("127.0.0.1", port)).await {
                    Ok(_) => tokio::time::sleep(Duration::from_millis(100)).await,
                    Err(_) => return,
                }
            }
        })
        .await;
        assert!(
            gone.is_ok(),
            "listener must stop within ~SESSION_DEATH_POLL after the SSH session dies"
        );

        client.disconnect().await.ok();
    }

    #[tokio::test]
    #[ignore]
    async fn cancel_shuts_down_listener() {
        let (mut client, handle) = connected_handle().await;
        let (port, cancel) = start_proxy_on_ephemeral_port(handle).await;

        // The listener accepts before cancel…
        TcpStream::connect(("127.0.0.1", port))
            .await
            .expect("listener should accept before cancel");

        cancel.cancel();
        tokio::time::sleep(Duration::from_millis(300)).await;
        let gone = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                match TcpStream::connect(("127.0.0.1", port)).await {
                    Ok(_) => tokio::time::sleep(Duration::from_millis(100)).await,
                    Err(_) => return,
                }
            }
        })
        .await;
        assert!(gone.is_ok(), "listener must stop accepting after cancel");

        client.disconnect().await.ok();
    }
}
