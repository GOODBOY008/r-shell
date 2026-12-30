#[cfg(test)]
mod acl_tests;
mod commands;
mod config_sync;
mod connection_manager;
mod cpu_stats;
mod desktop_frames;
mod desktop_protocol;
mod desktop_tcp;
mod folder_transfer;
mod forwarding;
mod ftp_client;
mod local_pty;
mod local_shell;
mod ls_parser;
mod managed_backup;
mod managed_keys;
mod os_detect;
mod os_keypath;
mod proxy;
mod quit_guard;
mod rdp;
mod rdp_keymap;
mod remote_editor;
mod session_logs;
mod sftp_client;
mod sftp_transfer;
mod socks_proxy;
mod ssh;
mod ssh_config;
mod terminal_stream;
mod update_sources;
mod vnc_client;
mod websocket_server;
mod x11;

use connection_manager::ConnectionManager;
use std::sync::atomic::AtomicU16;
use std::sync::Arc;
use std::sync::OnceLock;
use tauri::{Emitter, Manager};
use websocket_server::WebSocketServer;

// Global atomic to store the WebSocket port (shared between backend and frontend)
pub static WEBSOCKET_PORT: AtomicU16 = AtomicU16::new(0);

/// Per-launch secret the PTY bridge requires in every WebSocket handshake.
/// Generated when the server starts; handed to the webview only through the
/// `get_websocket_endpoint` command, so a foreign local process or a web page
/// that can reach 127.0.0.1 cannot open or drive sessions (issue #138).
pub static WEBSOCKET_TOKEN: OnceLock<String> = OnceLock::new();

/// Applies the saved top-left position of the "main" window on startup.
///
/// The window-state plugin restores size and maximized state, but its position
/// restore is gated behind a monitor-intersects check backed by
/// `CGDisplay::active_displays`, which can come back empty and silently drop
/// the saved position (window relaunches at the OS default placement). Read
/// the plugin's own state file (public `DEFAULT_FILENAME` schema) and apply
/// the position directly. Skipped while the saved state is maximized — the
/// plugin handles maximizing, and a position is meaningless for a zoomed
/// window.
fn restore_main_window_position(window: &tauri::WebviewWindow, app: &tauri::AppHandle) {
    use serde::Deserialize;

    #[derive(Deserialize)]
    struct SavedPosition {
        x: i32,
        y: i32,
        maximized: bool,
    }

    let Ok(config_dir) = app.path().app_config_dir() else {
        return;
    };
    let state_path = config_dir.join(tauri_plugin_window_state::DEFAULT_FILENAME);
    let Ok(contents) = std::fs::read_to_string(state_path) else {
        return;
    };
    let Ok(states) =
        serde_json::from_str::<std::collections::HashMap<String, SavedPosition>>(&contents)
    else {
        return;
    };
    if let Some(state) = states.get("main") {
        if !state.maximized {
            let _ = window.set_position(tauri::PhysicalPosition::new(state.x, state.y));
        }
    }
}

/// Build the native macOS menu bar (File / Edit / Tools / Connection / Window).
/// Only compiled on macOS; other platforms keep the web-based MenuBar component.
/// `t` is a lookup function: given a key like "menuBar.file", returns the translated string.
#[cfg(target_os = "macos")]
fn build_app_menu<F: Fn(&str) -> String>(
    app: &tauri::AppHandle,
    t: F,
) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{AboutMetadata, Menu, MenuItem, PredefinedMenuItem, Submenu};

    // ── r-shell (app) menu ────────────────────────────────────────────────────
    let app_menu = Submenu::with_id_and_items(
        app,
        "m_app",
        "r-shell",
        true,
        &[
            &PredefinedMenuItem::about(
                app,
                Some(&t("menuBar.about")),
                Some(AboutMetadata::default()),
            )?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::services(app, Some(&t("menuBar.services")))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::hide(app, Some(&t("menuBar.hide")))?,
            &PredefinedMenuItem::hide_others(app, Some(&t("menuBar.hideOthers")))?,
            &PredefinedMenuItem::show_all(app, Some(&t("menuBar.showAll")))?,
            &PredefinedMenuItem::separator(app)?,
            // Custom quit item instead of PredefinedMenuItem::quit: a
            // predefined item calls NSApp.terminate directly, which never
            // surfaces as RunEvent::ExitRequested (see quit_guard.rs), so a
            // dirty file-editor window could not be prompted on Cmd+Q. The
            // custom item routes through quit_guard::request_quit; with no
            // dirty editors it is a plain app.exit(0).
            &MenuItem::with_id(
                app,
                "quit_app",
                t("menuBar.quit"),
                true,
                Some("CmdOrCtrl+Q"),
            )?,
        ],
    )?;

    // Custom actions are click adapters. Their keyboard bindings belong to
    // the focused webview router; native accelerators would bypass contexts,
    // remapping and the shortcut recorder. Standard OS/editing roles remain.
    // ── File menu ─────────────────────────────────────────────────────────────
    let file_menu = Submenu::with_id_and_items(
        app,
        "m_file",
        t("menuBar.file"),
        true,
        &[
            &MenuItem::with_id(
                app,
                "new_connection",
                t("menuBar.newConnection"),
                true,
                None::<&str>,
            )?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(
                app,
                "save_connection",
                t("menuBar.saveFile"),
                true,
                None::<&str>,
            )?,
            &MenuItem::with_id(
                app,
                "close_connection",
                t("menuBar.closeTab"),
                true,
                None::<&str>,
            )?,
        ],
    )?;

    // ── Edit menu (mix of predefined + custom) ────────────────────────────────
    // NOTE: macOS additionally injects system-managed items at the end of the
    // Edit menu (AutoFill, Start Dictation, Emoji & Symbols). Those follow the
    // app's *effective* language (system language ∩ declared CFBundleLocalizations),
    // not the in-app language setting — accepted macOS behavior (see Tutanota
    // issue #6221, marked wontfix "intended behaviour"). Everything below is
    // app-controlled and follows the in-app language via update_menu_language.
    let edit_menu = Submenu::with_id_and_items(
        app,
        "m_edit",
        t("menuBar.edit"),
        true,
        &[
            &PredefinedMenuItem::undo(app, Some(&t("menuBar.undo")))?,
            &PredefinedMenuItem::redo(app, Some(&t("menuBar.redo")))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::cut(app, Some(&t("menuBar.cut")))?,
            &PredefinedMenuItem::copy(app, Some(&t("menuBar.copy")))?,
            &PredefinedMenuItem::paste(app, Some(&t("menuBar.paste")))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::select_all(app, Some(&t("menuBar.selectAll")))?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "find", t("menuBar.find"), true, None::<&str>)?,
            &MenuItem::with_id(
                app,
                "clear_screen",
                t("menuBar.clearScreen"),
                true,
                None::<&str>,
            )?,
        ],
    )?;

    // ── Tools menu ────────────────────────────────────────────────────────────
    let tools_menu = Submenu::with_id_and_items(
        app,
        "m_tools",
        t("menuBar.tools"),
        true,
        &[
            &MenuItem::with_id(app, "settings", t("menuBar.options"), true, None::<&str>)?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(
                app,
                "check_updates",
                t("menuBar.checkForUpdates"),
                true,
                None::<&str>,
            )?,
        ],
    )?;

    // ── Connection menu ───────────────────────────────────────────────────────
    let connection_menu = Submenu::with_id_and_items(
        app,
        "m_connection",
        t("menuBar.connection"),
        true,
        &[
            &MenuItem::with_id(app, "new_tab", t("menuBar.newTab"), true, None::<&str>)?,
            &MenuItem::with_id(
                app,
                "clone_tab",
                t("menuBar.duplicateTab"),
                true,
                None::<&str>,
            )?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "next_tab", t("menuBar.nextTab"), true, None::<&str>)?,
            &MenuItem::with_id(
                app,
                "prev_tab",
                t("menuBar.previousTab"),
                true,
                None::<&str>,
            )?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "reconnect", t("menuBar.reconnect"), true, None::<&str>)?,
            &MenuItem::with_id(
                app,
                "disconnect",
                t("menuBar.disconnect"),
                true,
                None::<&str>,
            )?,
        ],
    )?;

    // ── Window menu ───────────────────────────────────────────────────────────
    let window_menu = Submenu::with_id_and_items(
        app,
        "m_window",
        t("menuBar.window"),
        true,
        &[
            &PredefinedMenuItem::minimize(app, Some(&t("menuBar.minimize")))?,
            &PredefinedMenuItem::maximize(app, Some(&t("menuBar.zoom")))?,
            &PredefinedMenuItem::fullscreen(app, Some(&t("menuBar.fullscreen")))?,
        ],
    )?;

    Menu::with_items(
        app,
        &[
            &app_menu,
            &file_menu,
            &edit_menu,
            &tools_menu,
            &connection_menu,
            &window_menu,
        ],
    )
}

/// English fallback for menu translations when no frontend translations are available.
#[cfg(target_os = "macos")]
fn default_menu_text(key: &str) -> String {
    match key {
        "menuBar.file" => "File",
        "menuBar.edit" => "Edit",
        "menuBar.tools" => "Tools",
        "menuBar.connection" => "Connection",
        "menuBar.window" => "Window",
        "menuBar.about" => "About R-Shell",
        "menuBar.services" => "Services",
        "menuBar.hide" => "Hide R-Shell",
        "menuBar.hideOthers" => "Hide Others",
        "menuBar.showAll" => "Show All",
        "menuBar.quit" => "Quit R-Shell",
        "menuBar.newConnection" => "New Connection...",
        "menuBar.saveFile" => "Save File",
        "menuBar.closeTab" => "Close Tab",
        "menuBar.find" => "Find...",
        "menuBar.clearScreen" => "Clear Screen",
        "menuBar.options" => "Options...",
        "menuBar.checkForUpdates" => "Check for Updates",
        "menuBar.newTab" => "New Tab",
        "menuBar.duplicateTab" => "Duplicate Tab",
        "menuBar.nextTab" => "Next Tab",
        "menuBar.previousTab" => "Previous Tab",
        "menuBar.reconnect" => "Reconnect",
        "menuBar.disconnect" => "Disconnect",
        "menuBar.undo" => "Undo",
        "menuBar.redo" => "Redo",
        "menuBar.cut" => "Cut",
        "menuBar.copy" => "Copy",
        "menuBar.paste" => "Paste",
        "menuBar.selectAll" => "Select All",
        "menuBar.minimize" => "Minimize",
        "menuBar.zoom" => "Zoom",
        "menuBar.fullscreen" => "Enter Full Screen",
        _ => key,
    }
    .to_string()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Initialize tracing
    tracing_subscriber::fmt::init();

    // Create connection manager
    let connection_manager = Arc::new(ConnectionManager::new());
    let local_shells = Arc::new(local_shell::LocalShells::default());

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .plugin(tauri_plugin_positioner::init())
        .setup({
            let connection_manager_clone = connection_manager.clone();
            let local_shells = local_shells.clone();
            move |app| {
                // Let the connection manager emit SOCKS proxy list changes
                connection_manager_clone.set_app_handle(app.handle().clone());
                if session_logs::install(app.handle()).is_err() {
                    tracing::warn!("SSH session logging is unavailable");
                }

                // RDP server certificates are pinned TOFU-style (like the SSH
                // client's known_hosts); the fingerprint store lives in the
                // app data directory.
                let rdp_cert_store_path = app
                    .path()
                    .app_data_dir()
                    .ok()
                    .map(|dir| dir.join("rdp-host-fingerprints.json"));
                if let Some(path) = rdp_cert_store_path {
                    crate::rdp::cert_store::set_store_path(path);
                }

                // Register native macOS menu and forward item events to the frontend
                #[cfg(target_os = "macos")]
                {
                    match build_app_menu(app.handle(), default_menu_text) {
                        Ok(menu) => {
                            if let Err(e) = app.set_menu(menu) {
                                tracing::warn!("Failed to set native menu: {}", e);
                            }
                        }
                        Err(e) => tracing::warn!("Failed to build native menu: {}", e),
                    }
                }

                // Restore the main window's saved position (see
                // restore_main_window_position: the plugin's position restore
                // is gated and can silently no-op).
                if let Some(main_window) = app.get_webview_window("main") {
                    restore_main_window_position(&main_window, app.handle());
                }

                // Start WebSocket server for terminal I/O
                // Try ports 9001-9010 to avoid conflicts with other instances
                let ws_server =
                    Arc::new(WebSocketServer::new(connection_manager_clone, local_shells));
                tauri::async_runtime::spawn(async move {
                    if let Err(e) = ws_server.start().await {
                        tracing::error!("WebSocket server error: {}", e);
                    }
                });
                Ok(())
            }
        })
        .on_menu_event(|app, event| {
            // Quit goes through the dirty-editor guard; everything else is
            // forwarded to the frontend as before.
            if event.id().0 == "quit_app" {
                quit_guard::request_quit(app);
                return;
            }
            let _ = app.emit("menu-action", event.id().0.as_str());
        })
        .on_page_load(|webview, payload| {
            if webview.label() == "main"
                && matches!(payload.event(), tauri::webview::PageLoadEvent::Started)
            {
                if let Some(manager) = webview.try_state::<Arc<ConnectionManager>>() {
                    manager.logins.reset();
                }
            }
        })
        .on_window_event(|window, event| {
            crate::rdp::clipboard::window_event(window.label(), event);
            #[cfg(target_os = "macos")]
            if let tauri::WindowEvent::Focused(focused) = event {
                crate::rdp::keyboard_capture::window_focus_changed(window.label(), *focused);
            }
            // macOS close semantics: the red X (and any programmatic close of
            // the main window, e.g. Ctrl+W with no tabs left) hides the
            // window instead of destroying it. Clicking the Dock icon then
            // shows the SAME webview via RunEvent::Reopen — terminals,
            // scrollback and layout are untouched — instead of the
            // destroy→rebuild cycle that re-ran the whole frontend boot and
            // session-restore ceremony like an app restart. Quitting still
            // goes through quit_app / quit_guard; on Windows/Linux the red X
            // keeps quitting with the last window (platform convention).
            #[cfg(target_os = "macos")]
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    api.prevent_close();
                    let _ = window.hide();
                    return;
                }
                // Native RDP windows: the user's red X must not destroy the
                // window while the session loop may still be blitting into
                // it. Prevent the close, wait for the DropNative ack, then
                // destroy — the Destroyed handler below finishes the shared
                // cleanup (input monitor, frontend notification).
                if let Some(connection_id) = window.label().strip_prefix("rdp-") {
                    api.prevent_close();
                    let app = window.app_handle().clone();
                    let connection_id = connection_id.to_string();
                    tauri::async_runtime::spawn(async move {
                        let state = app
                            .state::<std::sync::Arc<crate::connection_manager::ConnectionManager>>(
                            );
                        if let Err(e) = state.stop_desktop_native_render(&connection_id).await {
                            tracing::debug!(
                                "stop_desktop_native_render for {}: {}",
                                connection_id,
                                e
                            );
                        }
                        let label = format!("rdp-{}", connection_id);
                        if let Some(w) = app.get_window(&label) {
                            if let Err(e) = w.destroy() {
                                tracing::warn!("Failed to destroy RDP window {}: {}", label, e);
                            }
                        }
                    });
                    return;
                }
            }
            #[cfg(not(target_os = "macos"))]
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main"
                    && window
                        .state::<Arc<local_shell::LocalShells>>()
                        .active_count()
                        > 0
                {
                    api.prevent_close();
                    quit_guard::request_quit(window.app_handle());
                }
            }
            // Keep the quit guard's dirty/pending registries free of stale
            // window labels (also resolves a pending quit when the last
            // dirty editor is discarded during quit confirmation).
            if matches!(event, tauri::WindowEvent::Destroyed) {
                #[cfg(target_os = "macos")]
                {
                    let label = window.label().to_string();
                    let _ = window.app_handle().run_on_main_thread(move || {
                        crate::rdp::keyboard_capture::release_window(&label);
                    });
                }
                if window.label() == "main" {
                    window.state::<Arc<ConnectionManager>>().logins.reset();
                }
                quit_guard::window_destroyed(window.app_handle(), window.label());

                // Native RDP windows: the softbuffer surface belongs to the
                // destroyed window, so drop the renderer and tell the
                // frontend — which flips the tab back to the embedded canvas
                // and re-attaches the WebSocket frame stream. This covers
                // every teardown path (titlebar close, programmatic destroy,
                // disconnect) since they all funnel through here.
                if let Some(connection_id) = window.label().strip_prefix("rdp-") {
                    // Remove the NSEvent input monitor first — it holds the
                    // window number and would keep firing (or dangle) after
                    // teardown.
                    #[cfg(target_os = "macos")]
                    if let Some(monitor) =
                        crate::rdp::native_input::take_native_input_monitor(connection_id)
                    {
                        let connection_id = connection_id.to_string();
                        // Raw monitor pointers are !Send; cross the thread
                        // boundary as an address and rebuild on the main thread.
                        let monitor_addr = monitor as usize;
                        let _ = window.app_handle().run_on_main_thread(move || {
                            crate::rdp::native_input::remove_native_input_monitor(
                                monitor_addr as *mut std::ffi::c_void,
                            );
                            tracing::info!("RDP input monitor removed for {}", connection_id);
                        });
                    }

                    let app = window.app_handle().clone();
                    let connection_id = connection_id.to_string();
                    tauri::async_runtime::spawn(async move {
                        let state = app
                            .state::<std::sync::Arc<crate::connection_manager::ConnectionManager>>(
                            );
                        if let Err(e) = state.stop_desktop_native_render(&connection_id).await {
                            tracing::debug!(
                                "stop_desktop_native_render for {}: {}",
                                connection_id,
                                e
                            );
                        }
                        if let Err(e) = app.emit("rdp-native-window-closed", &connection_id) {
                            tracing::warn!("Failed to emit rdp-native-window-closed: {}", e);
                        }
                    });
                }
            }
        })
        .manage(local_shells)
        .manage(connection_manager)
        .manage(quit_guard::QuitGuard::default())
        .manage(update_sources::PendingUpdate::default())
        .manage(config_sync::SyncService::default())
        .invoke_handler(tauri::generate_handler![
            config_sync::config_sync_status,
            config_sync::config_sync_test,
            config_sync::config_sync_configure,
            config_sync::config_sync_export_storage,
            config_sync::config_sync_import_storage,
            config_sync::config_sync_prepare,
            config_sync::config_sync_commit,
            config_sync::config_sync_ack,
            config_sync::config_sync_stage_apply,
            config_sync::config_sync_recovery,
            config_sync::config_sync_finish_apply,
            commands::authorize_local_file,
            commands::ssh_connect,
            commands::preview_ssh_config_import,
            commands::ssh_cancel_connect,
            commands::ssh_auth_respond,
            commands::ssh_login_snapshot,
            commands::ssh_invalidate_login_policy,
            commands::ssh_disconnect,
            commands::get_session_health,
            commands::list_detached_sessions,
            commands::has_detached_session,
            commands::close_detached_session,
            commands::ssh_execute_command,
            commands::run_monitor_command,
            commands::cancel_monitor_command,
            commands::get_system_stats,
            commands::list_files,
            commands::get_remote_home_dir,
            commands::list_connections,
            commands::sftp_download_file,
            commands::sftp_upload_file,
            commands::get_processes,
            commands::kill_process,
            commands::tail_log,
            commands::list_log_files,
            commands::discover_log_sources,
            commands::read_log,
            commands::search_log,
            commands::get_network_stats,
            commands::get_active_connections,
            commands::get_network_bandwidth,
            commands::get_network_latency,
            commands::get_disk_usage,
            commands::create_directory,
            commands::delete_file,
            commands::rename_file,
            commands::create_file,
            commands::read_file_content,
            commands::read_remote_file_base64,
            commands::copy_file,
            commands::detect_gpu,
            commands::get_gpu_stats,
            commands::get_websocket_port,
            commands::get_websocket_endpoint,
            local_shell::local_shell_start,
            local_shell::local_shell_close,
            local_shell::terminal_stream_open,
            local_shell::terminal_stream_close,
            // Standalone SFTP/FTP commands
            commands::sftp_connect,
            commands::sftp_standalone_disconnect,
            commands::ftp_connect,
            commands::ftp_disconnect,
            // Unified file operation commands
            commands::list_remote_files,
            commands::download_remote_file,
            commands::download_remote_file_confined,
            commands::upload_remote_file,
            commands::transfer_directory,
            commands::cancel_transfer,
            commands::delete_remote_item,
            commands::create_remote_directory,
            commands::rename_remote_item,
            // Local filesystem commands
            commands::list_local_files,
            commands::get_home_directory,
            commands::delete_local_item,
            commands::rename_local_item,
            commands::create_local_directory,
            commands::create_local_directory_confined,
            commands::open_in_os,
            commands::stat_local_path,
            // Directory synchronization commands
            commands::list_local_files_recursive,
            commands::list_remote_files_recursive,
            // Desktop (RDP/VNC) commands
            commands::desktop_connect,
            commands::desktop_disconnect,
            commands::desktop_send_key,
            commands::rdp_set_keyboard_capture,
            commands::rdp_set_audio_muted,
            commands::rdp_set_clipboard_active,
            commands::desktop_send_pointer,
            commands::desktop_request_frame,
            commands::desktop_set_clipboard,
            commands::desktop_resize,
            commands::rdp_open_native_window,
            commands::rdp_close_native_window,
            commands::update_menu_language,
            commands::get_system_locale,
            // App quit guard (dirty file-editor windows + active SSH sessions)
            commands::request_app_quit,
            commands::confirm_app_quit,
            commands::cancel_app_quit,
            commands::editor_dirty_changed,
            commands::credential_seal,
            commands::credential_open,
            commands::backup_seal,
            managed_backup::managed_backup_export,
            managed_backup::managed_backup_stage,
            managed_backup::managed_backup_commit,
            managed_backup::managed_backup_recovery,
            managed_backup::managed_backup_finish,
            commands::backup_open,
            commands::custom_font_list,
            commands::custom_font_migration_complete,
            commands::custom_font_read,
            commands::custom_font_store,
            commands::custom_font_migrate,
            commands::custom_font_delete,
            managed_keys::managed_key_list,
            managed_keys::managed_key_inspect,
            managed_keys::managed_key_import,
            managed_keys::managed_key_update,
            managed_keys::managed_key_delete,
            session_logs::ssh_session_log_settings,
            session_logs::open_ssh_session_logs,
            commands::list_ssh_key_passphrases,
            commands::forget_ssh_key_passphrase,
            // In-app updater (channel selection and verified installation)
            commands::get_update_context,
            commands::updater_check,
            commands::updater_download_and_install,
            // SOCKS proxy (Dynamic port forwarding) commands
            commands::start_forward,
            commands::stop_forward,
            commands::stop_forwards_for_session,
            commands::list_forwards,
            commands::get_forward_details,
            commands::start_socks_proxy,
            commands::stop_socks_proxy,
            commands::list_socks_proxies,
            // Note: PTY terminal I/O now uses WebSocket instead of IPC
            // WebSocket server runs on a dynamically assigned port (9001-9010)
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| match event {
            // The last window was destroyed. On macOS the app keeps running
            // window-less (Terminal.app / VS Code behaviour: quitting goes
            // through the quit_app menu item / quit_guard). With close-to-
            // hide above, the main window is never destroyed by its red X,
            // so this is a safety net for other close paths; on Windows/
            // Linux the process exits with the last window per platform
            // convention. code: None means user-initiated window closure —
            // explicit exits (quit_guard app.exit(0), updater restart)
            // arrive as code: Some(_) and fall through unprevented.
            tauri::RunEvent::ExitRequested {
                code: None, api, ..
            } => {
                #[cfg(target_os = "macos")]
                api.prevent_exit();
                #[cfg(not(target_os = "macos"))]
                let _ = api;
            }
            tauri::RunEvent::Exit => {
                crate::rdp::clipboard::shutdown();
                if let Some(logs) = app.try_state::<session_logs::SessionLogs>() {
                    tauri::async_runtime::block_on(logs.shutdown());
                }
                let shells = app.state::<Arc<local_shell::LocalShells>>();
                tauri::async_runtime::block_on(shells.shutdown());
            }
            // Dock icon clicked while no window is visible (macOS): the main
            // window usually still exists but hidden (close-to-hide above) —
            // show the SAME webview so terminals and scrollback come back
            // instantly. Rebuild it from tauri.conf.json only if it genuinely
            // does not exist (e.g. creation failed at startup); the
            // window-state plugin restores size/position for that path (its
            // cache keeps entries across destroy/create).
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Reopen {
                has_visible_windows: false,
                ..
            } => {
                if let Some(main) = app.get_webview_window("main") {
                    let _ = main.show();
                    let _ = main.set_focus();
                } else if let Some(window_config) = app.config().app.windows.first() {
                    let builder = tauri::WebviewWindowBuilder::from_config(app, window_config);
                    if let Err(e) = builder.and_then(|b| b.build()) {
                        tracing::warn!("Failed to recreate main window: {e}");
                    }
                }
            }
            _ => {}
        });
}
