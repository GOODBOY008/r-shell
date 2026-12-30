//! A different installer (including Homebrew) may replace the application while
//! this process keeps running. Compare the *original* path with its launch-time
//! identity, never with the cached NSBundle or Homebrew's installation record.
use serde::Deserialize;
use std::fs;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

const UNVERIFIED: &str = "APP_UNVERIFIED";
const CHANGED: &str = "APP_CHANGED";

#[derive(Deserialize, PartialEq, Eq)]
struct BundleInfo {
    #[serde(rename = "CFBundleIdentifier")]
    identifier: String,
    #[serde(rename = "CFBundleShortVersionString")]
    short_version: String,
    #[serde(rename = "CFBundleVersion")]
    build: String,
}

#[derive(PartialEq, Eq)]
struct Snapshot {
    directory: (u64, u64),
    executable: (u64, u64),
    modified: std::time::SystemTime,
    size: u64,
    info: BundleInfo,
}

impl Snapshot {
    fn read(exe: &Path) -> Option<Self> {
        let app = tauri_plugin_updater::extract_path_from_executable(exe).ok()?;
        let contents = app.join("Contents");
        if app.extension()? != "app" || exe.parent()? != contents.join("MacOS") {
            return None;
        }
        let plist = contents.join("Info.plist");
        // current_exe() is already canonical. Don't follow a replacement link
        // at the original path (including Contents, MacOS or the plist).
        if exe.canonicalize().ok()? != exe || plist.canonicalize().ok()? != plist {
            return None;
        }
        let dir = fs::metadata(app).ok()?;
        let bin = fs::metadata(exe).ok()?;
        let info: BundleInfo = plist::from_file(plist).ok()?;
        if !bin.is_file()
            || info.identifier.is_empty()
            || info.short_version.is_empty()
            || info.build.is_empty()
        {
            return None;
        }
        Some(Self {
            directory: (dir.dev(), dir.ino()),
            executable: (bin.dev(), bin.ino()),
            modified: bin.modified().ok()?,
            size: bin.len(),
            info,
        })
    }
}

pub(super) struct LaunchBundle {
    path: PathBuf,
    snapshot: Snapshot,
}

impl LaunchBundle {
    pub(super) fn capture() -> Option<Self> {
        Self::at(tauri::utils::platform::current_exe().ok()?)
    }

    fn at(path: PathBuf) -> Option<Self> {
        let snapshot = Snapshot::read(&path)?;
        Some(Self { path, snapshot })
    }

    pub(super) fn verify(bundle: Option<&Self>) -> Result<(), String> {
        let bundle = bundle.ok_or(UNVERIFIED)?;
        let now = Snapshot::read(&bundle.path).ok_or(UNVERIFIED)?;
        if now != bundle.snapshot {
            return Err(CHANGED.into());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    fn write_app(app: &Path, version: &str, binary_plist: bool) -> PathBuf {
        let contents = app.join("Contents");
        fs::create_dir_all(contents.join("MacOS")).unwrap();
        let exe = contents.join("MacOS/r-shell");
        fs::write(&exe, "fixture").unwrap();
        let info = serde_json::json!({
            "CFBundleIdentifier": "com.aiden.r-shell",
            "CFBundleShortVersionString": version,
            "CFBundleVersion": "42"
        });
        let path = contents.join("Info.plist");
        if binary_plist {
            plist::to_file_binary(path, &info).unwrap();
        } else {
            plist::to_file_xml(path, &info).unwrap();
        }
        exe
    }

    #[test]
    fn detects_same_version_bundle_and_executable_replacements() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let app = root.join("r-shell.app");
        let exe = write_app(&app, "3.8.0-current.1", true);
        let launch = LaunchBundle::at(exe.clone()).unwrap();
        let verify = || LaunchBundle::verify(Some(&launch));
        assert_eq!(verify(), Ok(()));
        fs::write(&exe, "in-place replacement").unwrap();
        assert_eq!(verify().unwrap_err(), CHANGED);
        fs::rename(&exe, root.join("old-bin")).unwrap();
        fs::write(&exe, "replacement").unwrap();
        assert_eq!(verify().unwrap_err(), CHANGED);
        fs::rename(&app, root.join("previous.app")).unwrap();
        write_app(&app, "3.8.0-current.1", false);
        assert_eq!(verify().unwrap_err(), CHANGED);
    }

    #[test]
    fn rereads_metadata_and_fails_closed_for_missing_or_redirected_targets() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let app = root.join("r-shell.app");
        let launch = LaunchBundle::at(write_app(&app, "3.8.0", false)).unwrap();
        let verify = || LaunchBundle::verify(Some(&launch));
        assert_eq!(verify(), Ok(()));
        let mut changed = plist::Value::from_file(app.join("Contents/Info.plist")).unwrap();
        changed
            .as_dictionary_mut()
            .unwrap()
            .insert("CFBundleVersion".to_owned(), "43".into());
        changed
            .to_file_binary(app.join("Contents/Info.plist"))
            .unwrap();
        assert_eq!(verify().unwrap_err(), CHANGED);
        fs::write(app.join("Contents/Info.plist"), "unreadable").unwrap();
        assert_eq!(verify().unwrap_err(), UNVERIFIED);
        write_app(&app, "3.8.0", false);
        let moved = root.join("moved.app");
        fs::rename(&app, &moved).unwrap();
        assert_eq!(verify().unwrap_err(), UNVERIFIED);
        symlink(moved, app).unwrap();
        assert_eq!(verify().unwrap_err(), UNVERIFIED);
        assert_eq!(LaunchBundle::verify(None).unwrap_err(), UNVERIFIED);
    }
}
