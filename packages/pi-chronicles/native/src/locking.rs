use anyhow::{Context, Result, bail};
use fs2::FileExt;
use std::{
    fs::{File, OpenOptions},
    path::Path,
    thread,
    time::{Duration, Instant},
};

pub struct LockGuard(File);

impl Drop for LockGuard {
    fn drop(&mut self) {
        let _ = FileExt::unlock(&self.0);
    }
}

/// Lock files are deliberately never unlinked: unlinking a live inode could split
/// a lock into two independent locks. The OS releases leases when a process dies.
pub fn lock(dir: &Path, name: &str, timeout: Option<Duration>) -> Result<Option<LockGuard>> {
    let mut options = OpenOptions::new();
    options.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let file = options
        .open(dir.join(name))
        .with_context(|| format!("cannot open {name}"))?;
    let started = Instant::now();
    loop {
        match file.try_lock_exclusive() {
            Ok(()) => return Ok(Some(LockGuard(file))),
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => match timeout {
                None => return Ok(None),
                Some(limit) if started.elapsed() >= limit => {
                    bail!("LOCK_TIMEOUT: another pi-chronicles writer is busy; retry shortly")
                }
                Some(_) => thread::sleep(Duration::from_millis(25)),
            },
            Err(e) => return Err(e).context("cannot acquire index lock"),
        }
    }
}

pub fn private_dir(path: &Path) -> Result<()> {
    std::fs::create_dir_all(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}
