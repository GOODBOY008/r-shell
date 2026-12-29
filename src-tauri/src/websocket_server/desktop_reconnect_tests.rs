use super::*;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const ID: &str = "vnc-dup-1";

// Keep the handshake pending until the old viewer has been allowed to close.
// The accepted socket is the barrier: no timer or scheduler ordering required.
async fn connect(
    server: &WebSocketServer,
    before_handshake: impl std::future::Future<Output = ()>,
) -> TcpStream {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let request = serde_json::from_value(serde_json::json!({
        "protocol": "vnc", "host": "127.0.0.1", "port": listener.local_addr().unwrap().port(),
    }))
    .unwrap();
    let (result, peer) = tokio::join!(
        server
            .connection_manager
            .create_desktop_connection(ID.into(), &request, Arc::new(|_| {})),
        async {
            let (mut peer, _) = listener.accept().await.unwrap();
            before_handshake.await;
            // RFB 3.3, no authentication, 2x1 framebuffer and empty desktop name.
            peer.write_all(b"RFB 003.003\n\0\0\0\x01\0\x02\0\x01")
                .await
                .unwrap();
            peer.write_all(&[0; 20]).await.unwrap();
            peer
        }
    );
    assert_eq!(result.unwrap(), (2, 1));
    peer
}

async fn send(
    server: &WebSocketServer,
    streams: &DesktopStreams,
    message: WsMessage,
) -> mpsc::Receiver<Message> {
    let (tx, rx) = mpsc::channel(8);
    server
        .handle_message(
            message,
            tx,
            Default::default(),
            Default::default(),
            streams.clone(),
            &mut HashMap::new(),
        )
        .await
        .unwrap();
    rx
}

async fn attach(
    server: &WebSocketServer,
    streams: &DesktopStreams,
    peer: &mut TcpStream,
) -> mpsc::Receiver<Message> {
    let mut rx = send(server, streams, start()).await;
    let started = rx.recv().await.unwrap();
    assert!(matches!(
        serde_json::from_str(started.to_text().unwrap()).unwrap(),
        WsMessage::DesktopStarted { .. }
    ));
    // Client version, shared flag, pixel format, encodings, first frame request.
    peer.read_exact(&mut [0; 12 + 1 + 20 + 12]).await.unwrap();
    let mut request = [0; 10];
    peer.read_exact(&mut request).await.unwrap();
    assert_eq!(request, [3, 0, 0, 0, 0, 0, 0, 2, 0, 1]);
    rx
}

fn start() -> WsMessage {
    WsMessage::StartDesktop {
        connection_id: ID.into(),
        width: 0,
        height: 0,
    }
}

fn key(down: bool) -> WsMessage {
    WsMessage::DesktopKeyEvent {
        connection_id: ID.into(),
        key_code: 0x61,
        down,
    }
}

async fn close(server: &WebSocketServer, streams: &DesktopStreams) {
    send(
        server,
        streams,
        WsMessage::CloseDesktop {
            connection_id: ID.into(),
        },
    )
    .await;
}

async fn reconnect(close_during_handshake: bool) {
    let manager = Arc::new(ConnectionManager::new());
    let server = WebSocketServer::new(manager.clone(), Default::default());
    let old = DesktopStreams::default();
    let mut first = connect(&server, async {}).await;
    let mut events = attach(&server, &old, &mut first).await;
    drop(first);
    loop {
        let event = events.recv().await.unwrap();
        if event.to_text().unwrap().contains("desktop_session_ended") {
            break;
        }
    }

    let mut second = connect(&server, async {
        if close_during_handshake {
            close(&server, &old).await;
        }
    })
    .await;
    let current = DesktopStreams::default();
    let _events = attach(&server, &current, &mut second).await;
    if !close_during_handshake {
        // Neither a late watchdog retry nor the viewer's key releases may
        // claim or write to the new session before the old socket closes.
        let mut stale = send(&server, &old, start()).await;
        assert!(stale.recv().await.is_none());
    }
    send(&server, &old, key(false)).await;
    // A delayed (or duplicate) close from the previous socket must be harmless.
    close(&server, &old).await;
    assert_eq!(
        manager.get_connection_type(ID).await.as_deref(),
        Some("VNC")
    );
    send(&server, &current, key(true)).await;
    let mut key = [0; 8];
    second.read_exact(&mut key).await.unwrap();
    assert_eq!(key, [4, 1, 0, 0, 0, 0, 0, 0x61]);

    close(&server, &current).await;
    assert!(manager.get_desktop_connection(ID).await.is_none());
    assert!(manager.get_connection_type(ID).await.is_none());
    assert_eq!(second.read(&mut [0]).await.unwrap(), 0);
}

#[tokio::test]
async fn old_desktop_close_does_not_cancel_a_pending_reconnect() {
    tokio::time::timeout(Duration::from_secs(5), reconnect(true))
        .await
        .unwrap();
}

#[tokio::test]
async fn old_desktop_close_does_not_disconnect_the_replacement_session() {
    tokio::time::timeout(Duration::from_secs(5), reconnect(false))
        .await
        .unwrap();
}
