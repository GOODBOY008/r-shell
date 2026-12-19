//! One writer owns the directory. Only files in our exact naming scheme
//! participate in retention, including files left by previous launches.
use super::Config;
use crate::folder_transfer::no_link;
use std::{
    collections::{BTreeSet, HashMap, VecDeque},
    fs::{self, File},
    io::{self, Write},
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

pub(super) fn prepare_directory(dir: &Path) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(dir)?;
    if !no_link(dir)?.is_dir() {
        return Err(io::Error::other("Invalid session log directory"));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

pub(super) fn load(path: &Path) -> io::Result<Config> {
    match no_link(path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Config::default()),
        Ok(meta) if meta.is_file() && meta.len() <= 4096 => {}
        _ => return Err(io::Error::other("Invalid session log preferences")),
    }
    let config: Config = serde_json::from_slice(&fs::read(path)?)?;
    config.validate()?;
    Ok(config)
}

pub(super) fn save(path: &Path, config: Config) -> io::Result<()> {
    let dir = path
        .parent()
        .ok_or_else(|| io::Error::other("Missing app directory"))?;
    fs::create_dir_all(dir)?;
    let mut file = tempfile::NamedTempFile::new_in(dir)?;
    serde_json::to_writer(&mut file, &config)?;
    file.as_file().sync_all()?;
    file.persist(path).map_err(|e| e.error)?;
    Ok(())
}

// No connection names, hosts, user names or terminal bytes in filenames.
// The numeric prefix sorts chronologically even when the clock moves back.
fn sequence(path: &Path) -> Option<u64> {
    let filename = path.file_name()?.to_str()?;
    let (time, id) = filename
        .strip_prefix("ssh-")?
        .strip_suffix(".log")?
        .split_once('-')?;
    if time.len() != 20
        || !time.bytes().all(|b| b.is_ascii_digit())
        || id.len() != 16
        || !id.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return None;
    }
    time.parse().ok()
}

struct Segment {
    file: File,
    path: PathBuf,
    remaining: usize,
}

pub(super) struct Writer {
    dir: PathBuf,
    limit: usize,
    count: usize,
    sequence: u64,
    files: VecDeque<PathBuf>,
    trim_older: bool,
    active: HashMap<u64, Segment>,
}

impl Writer {
    pub fn new(dir: &Path, config: Config) -> io::Result<Self> {
        prepare_directory(dir)?;
        // A crash, a restore, or an external copy can leave arbitrarily many
        // entries. Keep only the newest paths in memory. The worker must
        // persist a requested policy before we may remove anything.
        let count = usize::from(config.max_files);
        let mut newest = BTreeSet::new();
        let mut trim_older = false;
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            let path = entry.path();
            if sequence(&path).is_some() && entry.file_type()?.is_file() {
                newest.insert(path);
                if newest.len() > count {
                    newest.pop_first();
                    trim_older = true;
                }
            }
        }
        let files: VecDeque<_> = newest.into_iter().collect();
        Ok(Self {
            dir: dir.to_owned(),
            limit: config.max_file_mib as usize * 1024 * 1024,
            count,
            trim_older,
            sequence: files.back().and_then(|p| sequence(p)).unwrap_or(0),
            files,
            active: HashMap::new(),
        })
    }

    pub fn close(&mut self, session: u64) {
        self.active.remove(&session);
    }

    fn rotate(&mut self, session: u64) -> io::Result<()> {
        // Do not follow a replacement directory symlink on a later rotation.
        no_link(&self.dir)?;
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default();
        self.sequence = (now.as_millis() as u64).max(self.sequence.saturating_add(1));
        let path = self
            .dir
            .join(format!("ssh-{:020}-{session:016x}.log", self.sequence));
        let mut opts = File::options();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let file = opts.open(&path)?;
        self.files.push_back(path.clone());
        self.active.insert(
            session,
            Segment {
                file,
                path,
                remaining: self.limit,
            },
        );
        self.prune()
    }

    fn remove(&self, path: &Path) -> io::Result<()> {
        no_link(&self.dir)?;
        match no_link(path) {
            Ok(meta) if meta.is_file() => fs::remove_file(path),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
            _ => Err(io::Error::other("Session log replaced")),
        }
    }

    pub fn prune(&mut self) -> io::Result<()> {
        if self.trim_older {
            no_link(&self.dir)?;
            if let Some(first) = self.files.front() {
                for entry in fs::read_dir(&self.dir)? {
                    let entry = entry?;
                    let path = entry.path();
                    if path < *first && sequence(&path).is_some() && entry.file_type()?.is_file() {
                        self.remove(&path)?;
                    }
                }
            }
            self.trim_older = false;
        }
        while self.files.len() > self.count {
            let Some(old) = self.files.front() else { break };
            // With a low count, an idle but still-open SSH terminal can own
            // the oldest file. Its next output starts a fresh segment.
            self.active.retain(|_, segment| segment.path != *old);
            self.remove(old)?;
            self.files.pop_front();
        }
        Ok(())
    }

    pub fn write(&mut self, session: u64, mut data: &[u8]) -> io::Result<()> {
        while !data.is_empty() {
            if !self.active.contains_key(&session) {
                self.rotate(session)?;
            }
            let segment = self
                .active
                .get_mut(&session)
                .ok_or_else(|| io::Error::other("Session log unavailable"))?;
            let size = data.len().min(segment.remaining);
            segment.file.write_all(&data[..size])?;
            data = &data[size..];
            segment.remaining -= size;
            if segment.remaining == 0 {
                self.close(session);
            }
        }
        Ok(())
    }
}
