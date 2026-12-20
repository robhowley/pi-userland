use std::io::{self, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tantivy::directory::{
    AntiCallToken, Directory, DirectoryLock, FileHandle, Lock, MmapDirectory, OwnedBytes,
    TerminatingWrite, WatchCallback, WatchHandle, WritePtr,
    error::{DeleteError, LockError, OpenReadError, OpenWriteError},
};

const CHUNK: usize = 1024 * 1024;
const LARGE_WRITE: usize = 8 * CHUNK;
// The measured large merge had eight inputs. Leave room for a larger merge,
// but don't retain an unbounded set of mappings or more VM than the scale archive.
const MAX_INPUTS: usize = 16;
const MAX_PINNED_BYTES: usize = 16 * 1024 * CHUNK;

type MergeScope = Arc<Mutex<Option<MergeInputs>>>;

#[derive(Debug)]
struct MergeInputs {
    stores: Vec<(PathBuf, Option<OwnedBytes>)>,
    remaining_bytes: usize,
}

impl MergeInputs {
    fn contains(&self, buf: &[u8]) -> bool {
        self.stores
            .iter()
            .filter_map(|(_, pin)| pin.as_ref())
            .any(|pin| {
                buf.as_ptr()
                    .addr()
                    .checked_sub(pin.as_ptr().addr())
                    .and_then(|offset| offset.checked_add(buf.len()))
                    .is_some_and(|end| end <= pin.len())
            })
    }
}

struct StoreWriter {
    inner: Box<dyn TerminatingWrite + Send + Sync>,
    merge: MergeScope,
    page_size: usize,
}

impl Write for StoreWriter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if buf.len() < LARGE_WRITE || !self.page_size.is_power_of_two() || self.page_size > CHUNK {
            return self.inner.write(buf);
        }
        let Ok(scope) = self.merge.lock() else {
            return self.inner.write(buf);
        };
        if !scope.as_ref().is_some_and(|inputs| inputs.contains(buf)) {
            drop(scope);
            return self.inner.write(buf);
        }
        // Only stacking a pinned input can reach here. Keep the next chunk's
        // advice inside the borrowed slice, even for unaligned input.
        let ahead = &buf[CHUNK..2 * CHUNK];
        let aligned = ahead
            .get(ahead.as_ptr().align_offset(self.page_size)..)
            .unwrap_or_default();
        let len = aligned.len() / self.page_size * self.page_size;
        if len == 0 {
            drop(scope);
            return self.inner.write(buf);
        }
        // SAFETY: these whole pages are inside the borrowed slice and its pinned
        // read-only file mapping. WILLNEED does not change the mapping or its contents.
        unsafe { libc::madvise(aligned.as_ptr().cast_mut().cast(), len, libc::MADV_WILLNEED) };
        drop(scope);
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
pub(super) struct StoreDirectory(MmapDirectory, MergeScope);

impl StoreDirectory {
    pub(super) fn new(directory: MmapDirectory) -> Self {
        Self(directory, Arc::default())
    }

    // The writer lease serializes these scopes. Only normal reads of the named
    // committed inputs can pin mappings, and pins never survive the wait.
    pub(super) fn merging(
        &self,
        root: &Path,
        stores: impl IntoIterator<Item = PathBuf>,
    ) -> impl Drop + '_ {
        struct Reset<'a>(&'a Mutex<Option<MergeInputs>>);
        impl Drop for Reset<'_> {
            fn drop(&mut self) {
                self.0
                    .lock()
                    .unwrap_or_else(|poison| poison.into_inner())
                    .take();
            }
        }
        let mut stores: Vec<_> = stores.into_iter().take(MAX_INPUTS + 1).collect();
        if stores.len() <= MAX_INPUTS
            && let Ok(mut scope) = self.1.lock()
        {
            // Never opt in a symlink or a path outside the private index.
            stores.retain(|path| {
                path.file_name()
                    .is_some_and(|name| Path::new(name) == path.as_path())
                    && path.extension().is_some_and(|ext| ext == "store")
                    && root
                        .join(path)
                        .symlink_metadata()
                        .is_ok_and(|meta| meta.is_file())
            });
            if !stores.is_empty() {
                *scope = Some(MergeInputs {
                    stores: stores.into_iter().map(|path| (path, None)).collect(),
                    remaining_bytes: MAX_PINNED_BYTES,
                });
            }
        }
        Reset(&self.1)
    }
}

impl Directory for StoreDirectory {
    fn open_write(&self, path: &Path) -> Result<WritePtr, OpenWriteError> {
        let writer = self.0.open_write(path)?;
        if path.extension().is_none_or(|ext| ext != "store")
            || !self.1.lock().is_ok_and(|scope| scope.is_some())
        {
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
            Box::new(StoreWriter {
                inner,
                merge: Arc::clone(&self.1),
                page_size,
            }),
        ))
    }

    fn get_file_handle(&self, path: &Path) -> Result<Arc<dyn FileHandle>, OpenReadError> {
        let handle = self.0.get_file_handle(path)?;
        if path.extension().is_some_and(|ext| ext == "store")
            && let Ok(mut scope) = self.1.lock()
            && let Some(inputs) = scope.as_mut()
            && (LARGE_WRITE..=inputs.remaining_bytes).contains(&handle.len())
            && let Some((_, pin)) = inputs.stores.iter_mut().find(|(name, pin)| name.as_path() == path && pin.is_none())
            // The pinned MmapDirectory uses an OwnedBytes handle over the mmap.
            // Its read_bytes takes a slice of that mapping without touching pages.
            && let Ok(bytes) = handle.read_bytes(0..handle.len())
            && bytes.len() == handle.len()
        {
            inputs.remaining_bytes -= bytes.len();
            *pin = Some(bytes);
        }
        Ok(handle)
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
    fn only_mapped_merge_inputs_to_store_outputs_are_chunked() -> tantivy::Result<()> {
        let temp = tempfile::tempdir()?;
        let dir = StoreDirectory::new(MmapDirectory::open(temp.path())?);
        let input = Path::new("input.store");
        let other_input = Path::new("unlisted.store");
        // SAFETY: sysconf reads the system page size and takes no pointer arguments.
        let page = unsafe { libc::sysconf(libc::_SC_PAGESIZE) } as usize;
        assert!(page.is_power_of_two() && page <= CHUNK);
        let heap = vec![17u8; LARGE_WRITE + page];
        let offset = heap.as_ptr().align_offset(page);
        let heap = &heap[offset..offset + LARGE_WRITE];
        assert_eq!(heap.as_ptr().addr() % page, 0);
        for path in [input, other_input] {
            std::fs::write(temp.path().join(path), heap)?;
        }
        let mut before = dir.open_write(Path::new("before.store"))?;
        let not_yet_pinned = dir.open_read(input)?.read_bytes()?;
        let merge = dir.merging(temp.path(), [input.to_owned()]);
        let mut store = dir.open_write(Path::new("inside.store"))?;
        assert_eq!(store.write(&not_yet_pinned)?, not_yet_pinned.len());
        let mapped = dir.open_read(input)?.read_bytes()?;
        let unlisted = dir.open_read(other_input)?.read_bytes()?;
        assert_eq!(mapped.as_ptr().addr() % page, 0);
        let mut other = dir.open_write(Path::new("inside.idx"))?;
        for file in [&mut before, &mut other] {
            assert_eq!(file.write(&mapped)?, mapped.len());
        }
        assert_eq!(store.write(&heap)?, heap.len());
        assert_eq!(store.write(&unlisted)?, unlisted.len());
        assert_eq!(store.write(&mapped)?, CHUNK);
        drop(merge);
        assert!(dir.1.lock().unwrap().is_none());
        assert_eq!(store.write(&mapped)?, mapped.len());
        let mut after = dir.open_write(Path::new("after.store"))?;
        assert_eq!(after.write(&mapped)?, mapped.len());
        for file in [before, store, other, after] {
            file.terminate()?;
        }
        Ok(())
    }

    #[test]
    fn unaligned_large_store_preserves_bytes_through_flush_and_termination() -> tantivy::Result<()>
    {
        let temp = tempfile::tempdir()?;
        let dir = StoreDirectory::new(MmapDirectory::open(temp.path())?);
        let input = Path::new("input.store");
        let path = Path::new("bytes.store");
        let bytes: Vec<u8> = (0..LARGE_WRITE + CHUNK + 11)
            .map(|i| (i % 251) as u8)
            .collect();
        std::fs::write(temp.path().join(input), &bytes)?;
        let _merge = dir.merging(temp.path(), [input.to_owned()]);
        let mapped = dir.open_read(input)?.read_bytes()?;
        let data = &mapped[3..];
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
