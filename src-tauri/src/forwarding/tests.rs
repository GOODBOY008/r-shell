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
            commands::get_forward_details,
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
    let details = invoke("get_forward_details", json!({"runId": "stale"})).unwrap();
    assert_eq!(
        details.deserialize::<serde_json::Value>().unwrap(),
        json!(null)
    );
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

#[test]
fn error_history_omits_untrusted_error_descriptions() {
    let io = std::io::Error::new(std::io::ErrorKind::PermissionDenied, "private target");
    let summary = error_summary("Listener failed", &io.into());
    assert!(summary.contains(&std::io::ErrorKind::PermissionDenied.to_string()));
    assert!(!summary.contains("private"));
    let addr_in_use = std::io::Error::from(std::io::ErrorKind::AddrInUse);
    assert_eq!(
        error_summary("Local listener bind failed", &addr_in_use.into()),
        format!(
            "Local listener bind failed: {}",
            std::io::ErrorKind::AddrInUse
        )
    );
    for (error, summary) in [
        (russh::Error::RequestDenied, "request denied by SSH server"),
        (russh::Error::Disconnect, "SSH transport closed"),
    ] {
        let with_context = anyhow::Error::new(error).context("registration failed");
        assert_eq!(
            error_summary("Remote listener registration failed", &with_context),
            format!("Remote listener registration failed: {summary}")
        );
    }
    let ssh = russh::Error::ChannelOpenFailure(russh::ChannelOpenFailure::Other {
        code: 99,
        reason: "private server detail".into(),
    });
    assert_eq!(
        error_summary("Connection failed", &ssh.into()),
        "Connection failed: channel rejected by server"
    );
}

#[tokio::test(start_paused = true)]
async fn details_follow_one_run_from_listening_through_removal() {
    let activity = Activity::for_test(CancellationToken::new());
    let registry = &activity.registry;
    let id = &activity.run_id;
    registry.0.lock().unwrap().insert(
        id.clone(),
        Entry {
            run: ForwardRun {
                run_id: id.clone(),
                owner_session_id: "tab".into(),
                saved_connection_id: None,
                rule: dynamic(),
                actual_port: 1080,
                state: ForwardState::Starting,
                active_streams: 0,
                last_error: None,
            },
            traffic: activity.traffic.clone(),
            listening_since: None,
            uptime_seconds: 0,
            recent_errors: VecDeque::new(),
            transport: Weak::new(),
            legacy_id: None,
            cancel: activity.cancel.clone(),
            stop: Arc::new(Notify::new()),
            waiters: vec![],
        },
    );
    tokio::time::advance(Duration::from_secs(3)).await;
    assert_eq!(registry.details(id).unwrap().uptime_seconds, 0);
    activity.update(|entry| entry.set_state(ForwardState::Listening));
    tokio::time::advance(Duration::from_millis(7900)).await;
    for i in 1..=7 {
        activity.error(format!("Stream error {i}"));
    }
    let details = registry.details(id).unwrap();
    assert_eq!(details.uptime_seconds, 7);
    assert!(details.recent_errors.iter().all(|e| e.timestamp_ms > 0));
    let messages: Vec<_> = details
        .recent_errors
        .iter()
        .map(|e| e.message.as_str())
        .collect();
    assert_eq!(
        messages,
        [
            "Stream error 7",
            "Stream error 6",
            "Stream error 5",
            "Stream error 4",
            "Stream error 3"
        ]
    );
    // An unconfirmed remote release also ends the listening interval, even if
    // its caller didn't previously publish Stopping. A retry preserves it.
    registry.finish(
        id,
        Some("Remote cancellation acknowledgement pending".into()),
    );
    tokio::time::advance(Duration::from_secs(15)).await;
    assert_eq!(registry.details(id).unwrap().uptime_seconds, 7);
    let stop = registry.stop(id).unwrap();
    tokio::time::advance(Duration::from_secs(15)).await;
    let stopped = registry.details(id).unwrap();
    assert_eq!(stopped.uptime_seconds, 7);
    registry.finish(id, None);
    stop.await.unwrap().unwrap();
    assert!(registry.details(id).is_none());
}
