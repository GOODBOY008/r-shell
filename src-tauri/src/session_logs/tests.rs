use super::*;
use std::{fs, path::Path, sync::Mutex};
use tempfile::tempdir;

const ENABLED: Config = Config {
    enabled: true,
    max_file_mib: 1,
    max_files: 3,
};

fn logs(dir: &Path) -> Vec<PathBuf> {
    let mut paths = fs::read_dir(dir)
        .unwrap()
        .map(|e| e.unwrap().path())
        .filter(|p| p.file_name().unwrap().to_string_lossy().starts_with("ssh-"))
        .collect::<Vec<_>>();
    paths.sort();
    paths
}

#[tokio::test]
async fn current_and_reconnected_sshs_follow_saved_opt_in_and_shutdown_drains() {
    let temp = tempdir().unwrap();
    let dir = temp.path().join("logs");
    let prefs = temp.path().join("settings.json");
    let service = SessionLogs::start(dir.clone(), prefs.clone(), |_| {}).unwrap();
    let output = Output {
        id: 1,
        service: service.clone(),
    };
    output.record(b"before opt-in");
    assert_eq!(
        service.settings(None).await.unwrap().config,
        Config::default()
    );
    assert!(!dir.exists());
    assert!(!prefs.exists());

    service.settings(Some(ENABLED)).await.unwrap();
    output.record(b"first\n");
    output.record("中文".as_bytes());
    service.settings(Some(Config::default())).await.unwrap();
    output.record(b"after opt-out");
    service.settings(Some(ENABLED)).await.unwrap();
    // A late delivery from a prior recording policy must be discarded.
    service
        .tx
        .send(Job::Output {
            epoch: 1,
            id: 1,
            bytes: b"stale".to_vec(),
        })
        .await
        .unwrap();
    let next = Output {
        id: 2,
        service: service.clone(),
    };
    next.record(b"next");
    service.shutdown().await;
    let paths = logs(&dir);
    assert_eq!(paths.len(), 2);
    assert_eq!(fs::read_to_string(&paths[0]).unwrap(), "first\n中文");
    assert_eq!(fs::read(&paths[1]).unwrap(), b"next");
    assert_eq!(files::load(&prefs).unwrap(), ENABLED);
    let restarted = SessionLogs::start(dir.clone(), prefs, |_| {}).unwrap();
    Output {
        id: 3,
        service: restarted.clone(),
    }
    .record(b"restored");
    restarted.shutdown().await;
    assert_eq!(fs::read(&logs(&dir)[2]).unwrap(), b"restored");
}

#[test]
fn rotates_mid_chunk_and_retains_only_owned_logs_across_launches() {
    let temp = tempdir().unwrap();
    let dir = temp.path();
    fs::write(dir.join("notes.log"), b"unrelated").unwrap();
    let mut writer = files::Writer::new(dir, ENABLED).unwrap();
    let mib = 1024 * 1024;
    writer.write(1, &vec![b'A'; mib - 1]).unwrap();
    writer.write(1, b"BC").unwrap();
    writer.write(2, b"other session").unwrap();
    writer.write(1, b"D").unwrap();
    let paths = logs(dir);
    assert_eq!(paths.len(), 3);
    let first = fs::read(&paths[0]).unwrap();
    assert_eq!(first.len(), mib);
    assert_eq!(first.last(), Some(&b'B'));
    assert_eq!(fs::read(&paths[1]).unwrap(), b"CD");
    assert_eq!(fs::read(&paths[2]).unwrap(), b"other session");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(dir).unwrap().permissions().mode() & 0o777,
            0o700
        );
        assert_eq!(
            fs::metadata(&paths[1]).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
    drop(writer);

    let mut writer = files::Writer::new(
        dir,
        Config {
            max_files: 2,
            ..ENABLED
        },
    )
    .unwrap();
    writer.write(3, &vec![b'E'; 2 * mib + 7]).unwrap();
    let paths = logs(dir);
    assert_eq!(paths.len(), 2);
    assert_eq!(fs::metadata(&paths[0]).unwrap().len(), mib as u64);
    assert_eq!(fs::read(&paths[1]).unwrap(), b"EEEEEEE");
    assert_eq!(fs::read(dir.join("notes.log")).unwrap(), b"unrelated");
}

#[test]
fn evicted_live_session_starts_a_new_segment() {
    let temp = tempdir().unwrap();
    let dir = temp.path();
    let mut writer = files::Writer::new(
        dir,
        Config {
            max_files: 1,
            ..ENABLED
        },
    )
    .unwrap();
    writer.write(1, b"one").unwrap();
    writer.write(2, b"two").unwrap();
    writer.write(1, b"three").unwrap();
    let paths = logs(dir);
    assert_eq!(paths.len(), 1);
    assert_eq!(fs::read(&paths[0]).unwrap(), b"three");
}

#[tokio::test]
async fn bad_preferences_fail_closed_and_invalid_limits_never_change_policy() {
    let temp = tempdir().unwrap();
    let dir = temp.path().join("logs");
    let prefs = temp.path().join("prefs.json");
    fs::write(&prefs, br#"{"enabled":true}"#).unwrap();
    let service = SessionLogs::start(dir.clone(), prefs.clone(), |_| {}).unwrap();
    let status = service.settings(None).await.unwrap();
    assert!(!status.config.enabled);
    assert_eq!(status.problem, Some(Problem::Load));
    for (max_file_mib, max_files) in [(0, 1), (1, 0), (101, 1), (1, 51)] {
        assert!(service
            .settings(Some(Config {
                max_file_mib,
                max_files,
                ..ENABLED
            }))
            .await
            .is_err());
    }
    assert!(!dir.exists());
    assert!(files::load(&prefs).is_err());
    service.shutdown().await;
}

#[tokio::test]
async fn failed_writes_pause_capture_warn_once_and_recover_on_save() {
    let temp = tempdir().unwrap();
    let dir = temp.path().join("logs");
    let warnings = Arc::new(Mutex::new(Vec::new()));
    let events = warnings.clone();
    let service = SessionLogs::start(dir.clone(), temp.path().join("config"), move |p| {
        events.lock().unwrap().push(p);
    })
    .unwrap();
    service.settings(Some(ENABLED)).await.unwrap();
    fs::remove_dir(&dir).unwrap();
    let output = Output {
        id: 77,
        service: service.clone(),
    };
    output.record(b"lost");
    output.record(b"also lost");
    let status = service.settings(None).await.unwrap();
    assert_eq!(status.problem, Some(Problem::Storage));
    assert_eq!(*warnings.lock().unwrap(), [Problem::Storage]);
    assert_eq!(service.capture.epoch.load(Ordering::Acquire), 0);
    service.settings(Some(ENABLED)).await.unwrap();
    output.record(b"back");
    service.shutdown().await;
    assert_eq!(fs::read(&logs(&dir)[0]).unwrap(), b"back");
}

#[test]
fn saturated_queue_drops_output_without_blocking_the_pty() {
    let (tx, rx) = mpsc::channel(1);
    let capture = Arc::new(Capture::default());
    capture.epoch.store(1, Ordering::Release);
    let output = Output {
        id: 1,
        service: SessionLogs {
            dir: PathBuf::new(),
            tx,
            capture: capture.clone(),
        },
    };
    output.record(&vec![b'a'; 65537]);
    assert_eq!(rx.len(), 1);
    assert!(capture.overflow.load(Ordering::Relaxed));
}

#[cfg(unix)]
#[test]
fn directory_links_cannot_redirect_initial_or_rotated_files() {
    use std::os::unix::fs::symlink;
    let temp = tempdir().unwrap();
    let dir = temp.path().join("logs");
    let outside = tempdir().unwrap();
    let mut writer = files::Writer::new(&dir, ENABLED).unwrap();
    fs::remove_dir(&dir).unwrap();
    symlink(outside.path(), &dir).unwrap();
    assert!(files::Writer::new(&dir, ENABLED).is_err());
    assert!(writer.write(1, b"private").is_err());
    assert!(logs(outside.path()).is_empty());
}

#[tokio::test]
async fn reducing_retention_prunes_immediately_and_preserves_live_output() {
    let temp = tempdir().unwrap();
    let dir = temp.path().join("logs");
    let service = SessionLogs::start(dir.clone(), temp.path().join("config"), |_| {}).unwrap();
    service.settings(Some(ENABLED)).await.unwrap();
    let epoch = service.capture.epoch.load(Ordering::Acquire);
    for id in 0..3 {
        let output = Output {
            id,
            service: service.clone(),
        };
        output.record(b"old");
        output.finish().await;
    }
    service
        .settings(Some(Config {
            max_files: 1,
            ..ENABLED
        }))
        .await
        .unwrap();
    assert_eq!(logs(&dir).len(), 1);
    // Output reserved while the new policy was being saved is still live.
    service
        .tx
        .send(Job::Output {
            epoch,
            id: 1,
            bytes: b"live".to_vec(),
        })
        .await
        .unwrap();
    service.shutdown().await;
    let paths = logs(&dir);
    assert_eq!(paths.len(), 1);
    assert_eq!(fs::read(&paths[0]).unwrap(), b"live");
}

#[tokio::test]
async fn enabled_startup_prunes_excess_logs_before_any_output() {
    let temp = tempdir().unwrap();
    let dir = temp.path().join("logs");
    let prefs = temp.path().join("prefs");
    fs::create_dir(&dir).unwrap();
    let path = |i: usize| dir.join(format!("ssh-{i:020}-0123456789abcdef.log"));
    for i in (1..=100).rev() {
        fs::write(path(i), b"stale").unwrap();
    }
    fs::write(dir.join("other.log"), b"private").unwrap();
    fs::create_dir(path(0)).unwrap();
    #[cfg(unix)]
    let link = {
        let link = dir.join("ssh-00000000000000000000-0000000000000000.log");
        std::os::unix::fs::symlink(dir.join("other.log"), &link).unwrap();
        link
    };
    let disabled = SessionLogs::start(dir.clone(), prefs.clone(), |_| {}).unwrap();
    disabled.shutdown().await;
    assert!(path(1).exists());
    files::save(&prefs, ENABLED).unwrap();
    let restarted = SessionLogs::start(dir.clone(), prefs, |_| {}).unwrap();
    restarted.shutdown().await;

    for i in 1..=100 {
        assert_eq!(path(i).exists(), i >= 98);
    }
    assert_eq!(fs::read(dir.join("other.log")).unwrap(), b"private");
    assert!(path(0).is_dir());
    #[cfg(unix)]
    assert!(link.is_symlink());
}

#[tokio::test]
async fn failed_save_never_trims_logs_and_a_failed_opt_out_stops_live_capture() {
    let temp = tempdir().unwrap();
    let dir = temp.path().join("logs");
    let prefs = temp.path().join("prefs");
    let service = SessionLogs::start(dir.clone(), prefs.clone(), |_| {}).unwrap();
    service.settings(Some(ENABLED)).await.unwrap();
    let output = Output {
        id: 1,
        service: service.clone(),
    };
    output.record(b"first");
    Output {
        id: 2,
        service: service.clone(),
    }
    .record(b"second");
    // Make preference replacement fail even when tests run as root.
    fs::remove_file(&prefs).unwrap();
    fs::create_dir(&prefs).unwrap();
    let smaller = Config {
        max_files: 1,
        ..ENABLED
    };
    assert!(service.settings(Some(smaller)).await.is_err());
    assert_eq!(logs(&dir).len(), 2);
    assert_eq!(service.settings(None).await.unwrap().config, ENABLED);
    assert!(service.settings(Some(Config::default())).await.is_err());
    assert_eq!(
        service.settings(None).await.unwrap().problem,
        Some(Problem::OptOut)
    );
    output.record(b"secret");
    service.shutdown().await;
    assert_eq!(logs(&dir).len(), 2);
    assert_eq!(fs::read(&logs(&dir)[0]).unwrap(), b"first");
}
