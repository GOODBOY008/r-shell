use super::*;
use serde_json::json;

fn dynamic() -> ForwardRule {
    serde_json::from_value(json!({
        "ruleId": "id", "kind": "dynamic", "name": "Proxy",
        "bindAddress": "127.0.0.1", "bindPort": 1080, "startOnConnect": false
    }))
    .unwrap()
}

#[test]
fn validate_wire_rules_before_binding() {
    let mut rule = dynamic();
    rule.validate(false).unwrap();
    rule.bind_port = 0;
    assert!(rule.validate(false).is_err());
    rule.validate(true).unwrap();
    rule.bind_port = 1080;
    rule.bind_address = "localhost".into();
    assert!(rule.validate(false).is_err());
    rule.bind_address = "::1".into();
    rule.target_host = Some("db.internal".into());
    assert!(rule.validate(false).is_err());
    for kind in [ForwardKind::Local, ForwardKind::Remote] {
        rule.kind = kind;
        rule.target_port = None;
        assert!(rule.validate(false).is_err());
        rule.target_port = Some(5432);
        rule.validate(false).unwrap();
    }
}

#[test]
fn socket_conflicts_are_authoritative_and_release_is_immediate() {
    let bind = crate::socks_proxy::bind_listener;
    let rt = tokio::runtime::Runtime::new().unwrap();
    let _guard = rt.enter();
    let (listener, port) = bind("127.0.0.1", 0).unwrap();
    assert!(bind("127.0.0.1", port).is_err());
    drop(listener);
    bind("127.0.0.1", port).unwrap();
}

#[cfg(unix)]
#[test]
fn ipc_admits_frontend_forwarding_and_ssh_teardown_arguments() {
    use crate::{commands, connection_manager::ConnectionManager};
    use tauri::test::{get_ipc_response, mock_builder, mock_context, noop_assets, INVOKE_KEY};
    let app = mock_builder()
        .manage(Arc::new(ConnectionManager::new()))
        .invoke_handler(tauri::generate_handler![
            commands::list_forwards,
            commands::start_forward,
            commands::stop_forward,
            commands::stop_forwards_for_session,
            commands::ssh_disconnect,
            commands::ssh_cancel_connect,
            commands::has_detached_session,
            commands::close_detached_session,
        ])
        .build(mock_context(noop_assets()))
        .unwrap();
    let webview = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .unwrap();
    let invoke = |cmd: &str, payload| {
        get_ipc_response(
            &webview,
            tauri::webview::InvokeRequest {
                cmd: cmd.into(),
                callback: tauri::ipc::CallbackFn(0),
                error: tauri::ipc::CallbackFn(1),
                url: "tauri://localhost".parse().unwrap(),
                body: tauri::ipc::InvokeBody::Json(payload),
                headers: Default::default(),
                invoke_key: INVOKE_KEY.to_string(),
            },
        )
    };
    assert!(invoke("list_forwards", json!({})).is_ok());
    assert_eq!(
        invoke(
            "start_forward",
            json!({"sessionId":"tab", "rule":dynamic()})
        )
        .err(),
        Some(json!("Connection not found: tab"))
    );
    assert_eq!(
        invoke("stop_forward", json!({"runId":"stale"})).err(),
        Some(json!("Forward not found"))
    );
    assert!(invoke("stop_forwards_for_session", json!({"sessionId":"tab"})).is_ok());
    for command in [
        "ssh_disconnect",
        "ssh_cancel_connect",
        "has_detached_session",
        "close_detached_session",
    ] {
        invoke(command, json!({"connection_id":"tab"}))
            .unwrap_or_else(|err| panic!("{command}: {err}"));
    }
}

#[tokio::test(start_paused = true)]
async fn late_release_reply_still_completes_the_original_stop() {
    let (reply, rx) = oneshot::channel();
    let retry = Notify::new();
    let timeouts = std::cell::Cell::new(0);
    let mut release = Box::pin(await_release(
        async {
            rx.await?;
            Ok(())
        },
        &retry,
        || timeouts.set(timeouts.get() + 1),
        std::future::pending(),
    ));
    assert!(futures::poll!(&mut release).is_pending());
    tokio::time::advance(Duration::from_secs(11)).await;
    assert!(futures::poll!(&mut release).is_pending());
    assert_eq!(timeouts.get(), 1);
    retry.notify_one();
    assert!(futures::poll!(&mut release).is_pending());
    assert_eq!(timeouts.get(), 2);
    reply.send(()).unwrap();
    release.await.unwrap();
}
