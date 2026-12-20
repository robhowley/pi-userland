use std::io::{self, BufWriter, Write};
use std::path::Path;
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use tantivy::directory::{
    AntiCallToken, Directory, DirectoryLock, FileHandle, Lock, MmapDirectory, TerminatingWrite,
    WatchCallback, WatchHandle, WritePtr,
    error::{DeleteError, LockError, OpenReadError, OpenWriteError},
};

const CHUNK: usize = 1024 * 1024;
const LARGE_WRITE: usize = 8 * CHUNK;

struct StoreWriter {
    inner: Box<dyn TerminatingWrite + Send + Sync>,
    page_size: usize,
}

impl Write for StoreWriter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if buf.len() < LARGE_WRITE || !self.page_size.is_power_of_two() || self.page_size > CHUNK {
            return self.inner.write(buf);
        }
        // Stacking passes a large mapped slice. Ask for just the next chunk while writing
        // this one. Never advise pages outside the borrowed slice, even for unaligned input.
        let ahead = &buf[CHUNK..2 * CHUNK];
        let aligned = ahead
            .get(ahead.as_ptr().align_offset(self.page_size)..)
            .unwrap_or_default();
        let len = aligned.len() / self.page_size * self.page_size;
        if len != 0 {
            // SAFETY: this page-aligned subrange stays valid during madvise. WILLNEED is
            // advisory only: it neither changes bytes nor requires the slice to be file-backed.
            unsafe { libc::madvise(aligned.as_ptr().cast_mut().cast(), len, libc::MADV_WILLNEED) };
        }
        // Report the actual short write; the caller retains control of retries and checksums.
        self.inner.write(&buf[..CHUNK])
    }

    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}

impl TerminatingWrite for StoreWriter {
    fn terminate_ref(&mut self, token: AntiCallToken) -> io::Result<()> {
        self.inner.terminate_ref(token)
    }
}

#[derive(Debug, Clone)]
pub(super) struct StoreDirectory(MmapDirectory, Arc<AtomicBool>);

impl StoreDirectory {
    pub(super) fn new(directory: MmapDirectory) -> Self {
        Self(directory, Arc::default())
    }

    // Only outputs opened during the explicit committed merge get the advisory writer.
    // The writer lease serializes these merges; unwinding must reset the flag too.
    pub(super) fn merging(&self) -> impl Drop + '_ {
        struct Reset<'a>(&'a AtomicBool);
        impl Drop for Reset<'_> {
            fn drop(&mut self) {
                self.0.store(false, Ordering::Release);
            }
        }
        self.1.store(true, Ordering::Release);
        Reset(&self.1)
    }
}

impl Directory for StoreDirectory {
    fn open_write(&self, path: &Path) -> Result<WritePtr, OpenWriteError> {
        let writer = self.0.open_write(path)?;
        if !self.1.load(Ordering::Acquire) || path.extension().is_none_or(|ext| ext != "store") {
            return Ok(writer);
        }
        let capacity = writer.capacity();
        let inner = writer
            .into_inner()
            .map_err(|e| OpenWriteError::wrap_io_error(e.into_error(), path.into()))?;
        // SAFETY: sysconf reads the system page size and takes no pointer arguments.
        let page_size = unsafe { libc::sysconf(libc::_SC_PAGESIZE) } as usize;
        Ok(BufWriter::with_capacity(
            capacity,
            Box::new(StoreWriter { inner, page_size }),
        ))
    }

    fn get_file_handle(&self, path: &Path) -> Result<Arc<dyn FileHandle>, OpenReadError> {
        self.0.get_file_handle(path)
    }
    fn delete(&self, path: &Path) -> Result<(), DeleteError> {
        self.0.delete(path)
    }
    fn exists(&self, path: &Path) -> Result<bool, OpenReadError> {
        self.0.exists(path)
    }
    fn atomic_read(&self, path: &Path) -> Result<Vec<u8>, OpenReadError> {
        self.0.atomic_read(path)
    }
    fn atomic_write(&self, path: &Path, data: &[u8]) -> io::Result<()> {
        self.0.atomic_write(path, data)
    }
    fn sync_directory(&self) -> io::Result<()> {
        self.0.sync_directory()
    }
    fn acquire_lock(&self, lock: &Lock) -> Result<DirectoryLock, LockError> {
        self.0.acquire_lock(lock)
    }
    fn watch(&self, callback: WatchCallback) -> tantivy::Result<WatchHandle> {
        self.0.watch(callback)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_store_outputs_opened_inside_the_merge_are_chunked() -> tantivy::Result<()> {
        let dir = StoreDirectory::new(MmapDirectory::create_from_tempdir()?);
        let data = vec![17; LARGE_WRITE];
        let mut before = dir.open_write(Path::new("before.store"))?;
        let (mut store, mut other) = {
            let _merge = dir.merging();
            (
                dir.open_write(Path::new("inside.store"))?,
                dir.open_write(Path::new("inside.idx"))?,
            )
        };
        let mut after = dir.open_write(Path::new("after.store"))?;
        for file in [&mut before, &mut other, &mut after] {
            assert_eq!(file.write(&data)?, data.len());
        }
        assert_eq!(store.write(&data)?, CHUNK);
        for file in [before, store, other, after] {
            file.terminate()?;
        }
        Ok(())
    }

    #[test]
    fn unaligned_large_store_preserves_bytes_through_flush_and_termination() -> tantivy::Result<()>
    {
        let dir = StoreDirectory::new(MmapDirectory::create_from_tempdir()?);
        let _merge = dir.merging();
        let path = Path::new("bytes.store");
        let bytes: Vec<u8> = (0..LARGE_WRITE + CHUNK + 11)
            .map(|i| (i % 251) as u8)
            .collect();
        let data = &bytes[3..];
        let mut file = dir.open_write(path)?;
        let first = file.write(data)?;
        assert!((1..=CHUNK).contains(&first));
        file.write_all(&data[first..])?;
        file.flush()?;
        assert_eq!(dir.open_read(path)?.read_bytes()?.as_slice(), data);
        file.write_all(b"end")?;
        file.terminate()?;
        dir.sync_directory()?;
        let final_bytes = dir.open_read(path)?.read_bytes()?;
        assert_eq!(&final_bytes.as_slice()[..data.len()], data);
        assert_eq!(&final_bytes.as_slice()[data.len()..], b"end");
        Ok(())
    }
}
