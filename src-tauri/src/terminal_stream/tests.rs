use super::*;
use serde_json::json;
use tokio::{net::TcpListener, time::timeout};

async fn loopback(protocol: &str) -> (TerminalStream, mpsc::Receiver<LocalPtyEvent>, TcpStream) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let request = serde_json::from_value(json!({
        "protocol": protocol,
        "host": "127.0.0.1",
        "port": listener.local_addr().unwrap().port(),
        "timeoutSeconds": 5,
    }))
    .unwrap();
    let (stream, events) = TerminalStream::open(request).await.unwrap();
    let (peer, _) = listener.accept().await.unwrap();
    (stream, events, peer)
}

#[tokio::test]
async fn telnet_negotiates_on_the_wire_and_only_forwards_terminal_data() {
    timeout(Duration::from_secs(5), async {
        let (stream, mut events, mut peer) = loopback("Telnet").await;
        // WILL ECHO, DO NAWS and the server prompt.
        peer.write_all(b"\xff\xfb\x01\xff\xfd\x1flogin: ")
            .await
            .unwrap();
        let mut reply = [0; 15];
        peer.read_exact(&mut reply).await.unwrap();
        assert_eq!(
            reply,
            [255, 253, 1, 255, 251, 31, 255, 250, 31, 0, 80, 0, 24, 255, 240]
        );
        let mut prompt = Vec::new();
        while prompt.len() < 7 {
            let Some(LocalPtyEvent::Output(bytes)) = events.recv().await else {
                panic!("missing terminal output");
            };
            prompt.extend(bytes);
        }
        assert_eq!(prompt, b"login: ");
        stream.resize(120, 40).await.unwrap();
        let mut size = [0; 9];
        peer.read_exact(&mut size).await.unwrap();
        assert_eq!(size, [255, 250, 31, 0, 120, 0, 40, 255, 240]);
        stream.write(b"user\r\xff".to_vec()).await.unwrap();
        let mut input = [0; 8];
        peer.read_exact(&mut input).await.unwrap();
        assert_eq!(&input, b"user\r\n\xff\xff");
        peer.shutdown().await.unwrap();
        assert!(matches!(
            events.recv().await,
            Some(LocalPtyEvent::Exited(None))
        ));
        assert!(!stream.is_running());
        stream.close().await;
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn raw_close_cancels_a_backpressured_reader() {
    timeout(Duration::from_secs(5), async {
        let (stream, events, mut peer) = loopback("Raw").await;
        let writer = tokio::spawn(async move {
            let data = [0xff; 4096];
            while peer.write_all(&data).await.is_ok() {}
        });
        while events.capacity() > 0 {
            tokio::task::yield_now().await;
        }
        stream.close().await;
        assert!(stream.write(vec![1]).await.is_err());
        writer.await.unwrap();
    })
    .await
    .unwrap();
}

#[test]
fn ipc_accepts_serial_settings_but_rejects_unrelated_credentials() {
    let request = serde_json::from_value::<StreamRequest>(json!({
        "protocol": "Serial", "serialDevice": "COM3", "baudRate": 115200,
    }))
    .unwrap();
    assert!(matches!(
        request,
        StreamRequest::Serial {
            baud_rate: 115200,
            ..
        }
    ));
    assert!(serde_json::from_value::<StreamRequest>(json!({
        "protocol": "Telnet", "host": "localhost", "port": 23, "password": "secret",
    }))
    .is_err());
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn serial_close_releases_the_device_and_peer_hangup_ends_the_new_run() {
    use portable_pty::{native_pty_system, PtySize};

    timeout(Duration::from_secs(5), async {
        let pair = native_pty_system().openpty(PtySize::default()).unwrap();
        let device = pair.master.tty_name().unwrap();
        let request = || StreamRequest::Serial {
            serial_device: device.to_string_lossy().into_owned(),
            baud_rate: 9600,
        };
        let (first, _events) = TerminalStream::open(request()).await.unwrap();
        first.close().await;
        assert!(!first.is_running());
        let (second, mut events) = TerminalStream::open(request()).await.unwrap();
        drop(pair);
        // Depending on the driver, a hangup can report EIO before EOF.
        let mut end = events.recv().await;
        if matches!(end, Some(LocalPtyEvent::Error(_))) {
            end = events.recv().await;
        }
        assert!(matches!(end, Some(LocalPtyEvent::Exited(None))));
        second.close().await;
    })
    .await
    .unwrap();
}
