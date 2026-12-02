//! Durable JSON ledger and the same BSD advisory lock used by macOS lockf.
use serde_json::Value;
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Write},
    os::fd::AsRawFd,
    os::unix::fs::{OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
};

pub fn private_directory(path: &Path) -> io::Result<()> {
    fs::create_dir_all(path)?;
    fs::set_permissions(path, fs::Permissions::from_mode(0o700))
}

pub struct WorkspaceLock(File);
impl WorkspaceLock {
    /// Returns None when another coordinator already holds this target lock.
    pub fn acquire(path: &Path) -> io::Result<Option<Self>> {
        if let Some(parent) = path.parent() {
            private_directory(parent)?;
        }
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .open(path)?;
        file.set_permissions(fs::Permissions::from_mode(0o600))?;
        if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
            let error = io::Error::last_os_error();
            return if matches!(error.raw_os_error(), Some(libc::EWOULDBLOCK)) {
                Ok(None)
            } else {
                Err(error)
            };
        }
        Ok(Some(Self(file)))
    }
}
impl Drop for WorkspaceLock {
    fn drop(&mut self) {
        unsafe {
            libc::flock(self.0.as_raw_fd(), libc::LOCK_UN);
        }
    }
}

pub struct LedgerStore {
    path: PathBuf,
}
impl LedgerStore {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self { path: path.into() }
    }
    pub fn read(&self) -> Option<Value> {
        serde_json::from_slice(&fs::read(&self.path).ok()?).ok()
    }
    pub fn write(&mut self, ledger: &Value) -> Result<(), String> {
        self.write_inner(ledger).map_err(|error| error.to_string())
    }
    fn write_inner(&self, ledger: &Value) -> io::Result<()> {
        let directory = self.path.parent().unwrap_or_else(|| Path::new("."));
        private_directory(directory)?;
        let temporary = PathBuf::from(format!(
            "{}.tmp-{}",
            self.path.display(),
            std::process::id()
        ));
        let mut handle = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&temporary)?;
        handle.set_permissions(fs::Permissions::from_mode(0o600))?;
        serde_json::to_writer(&mut handle, ledger)?;
        handle.write_all(b"\n")?;
        handle.sync_all()?;
        drop(handle);
        fs::rename(&temporary, &self.path)?;
        fs::set_permissions(&self.path, fs::Permissions::from_mode(0o600))?;
        File::open(directory)?.sync_all()?;
        Ok(())
    }
}
