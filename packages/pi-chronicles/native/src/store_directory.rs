use serde::Deserialize;
use std::io::{self, BufWriter, Write};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tantivy::directory::{
    AntiCallToken, Directory, DirectoryLock, FileHandle, Lock, MmapDirectory, OwnedBytes,
    TerminatingWrite, WatchCallback, WatchHandle, WritePtr,
    error::{DeleteError, LockError, OpenReadError, OpenWriteError},
};
use tantivy::index::SegmentId;

const CHUNK: usize = 1024 * 1024;
const LARGE_WRITE: usize = 8 * CHUNK;
// The measured large merge had eight inputs. Bound retained mappings even
// when a larger archive or several foreground cascade merges are involved.
const MAX_INPUTS: usize = 16;
const MAX_PINNED_BYTES: usize = 16 * 1024 * CHUNK;
const MAX_COMMITTED_SEGMENTS: usize = 128;
const MAX_META_BYTES: usize = 64 * 1024;

type MergeScope = Arc<Mutex<Option<MergeInputs>>>;

#[derive(Deserialize)]
struct CommittedMeta {
    segments: Vec<CommittedSegment>,
}

#[derive(Deserialize)]
struct CommittedSegment {
    segment_id: SegmentId,
}

#[derive(Debug)]
struct MergeInputs {
    root: PathBuf,
    committed: Vec<SegmentId>,
    pins: Vec<(SegmentId, OwnedBytes)>,
    remaining_bytes: usize,
}

impl MergeInputs {
    fn contains(&self, buf: &[u8]) -> bool {
        self.pins.iter().any(|(_, pin)| {
            buf.as_ptr()
                .addr()
                .checked_sub(pin.as_ptr().addr())
                .and_then(|offset| offset.checked_add(buf.len()))
                .is_some_and(|end| end <= pin.len())
        })
    }
}

pub(super) struct MergeGuard<'a>(&'a Mutex<Option<MergeInputs>>);

impl Drop for MergeGuard<'_> {
    fn drop(&mut self) {
        self.0
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .take();
    }
}

fn store_segment_on_merge_thread(path: &Path) -> Option<SegmentId> {
    // Tantivy 0.26.1 opens merge inputs on this dedicated pool. An unknown
    // caller fails closed, even if it reads a committed segment during the drain.
    if path.extension()? != "store" || Path::new(path.file_name()?) != path {
        return None;
    }
    let thread = std::thread::current();
    let worker = thread.name()?.strip_prefix("merge_thread_")?;
    if worker.is_empty() || !worker.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let id = path.file_stem()?.to_str()?;
    if id.len() != 32
        || !id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return None;
    }
    SegmentId::from_uuid_string(id).ok()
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

    // The writer lease serializes these scopes. Remember only the committed IDs
    // already loaded for merge selection. Normal mmap opens pin bytes lazily.
    pub(super) fn merging(
        &self,
        root: &Path,
        committed: impl IntoIterator<Item = SegmentId>,
    ) -> MergeGuard<'_> {
        let committed: Vec<_> = committed
            .into_iter()
            .take(MAX_COMMITTED_SEGMENTS + 1)
            .collect();
        if committed.len() <= MAX_COMMITTED_SEGMENTS
            && let Ok(mut scope) = self.1.lock()
        {
            *scope = Some(MergeInputs {
                root: root.to_owned(),
                committed,
                pins: Vec::new(),
                remaining_bytes: MAX_PINNED_BYTES,
            });
        }
        MergeGuard(&self.1)
    }
}

impl Directory for StoreDirectory {
    fn open_write(&self, path: &Path) -> Result<WritePtr, OpenWriteError> {
        let writer = self.0.open_write(path)?;
        if store_segment_on_merge_thread(path).is_none()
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
        if let Some(segment) = store_segment_on_merge_thread(path)
            && let Ok(mut scope) = self.1.lock()
            && let Some(inputs) = scope.as_mut()
            && inputs.committed.contains(&segment)
            && inputs.pins.len() < MAX_INPUTS
            && !inputs.pins.iter().any(|(id, _)| *id == segment)
        {
            let physical = inputs.root.join(path);
            if let Ok(before) = physical.symlink_metadata()
                && before.is_file()
                && (LARGE_WRITE as u64..=inputs.remaining_bytes as u64).contains(&before.len())
            {
                let handle = self.0.get_file_handle(path)?;
                if handle.len() as u64 == before.len()
                    && physical.symlink_metadata().is_ok_and(|after| {
                        after.is_file() && after.dev() == before.dev() && after.ino() == before.ino()
                    })
                    // MmapDirectory 0.26.1 returns an OwnedBytes mmap handle. Its
                    // read_bytes only takes a slice; it does not fault in pages.
                    && let Ok(bytes) = handle.read_bytes(0..handle.len())
                    && bytes.len() == handle.len()
                {
                    inputs.remaining_bytes -= bytes.len();
                    inputs.pins.push((segment, bytes));
                }
                return Ok(handle);
            }
        }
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
        self.0.atomic_write(path, data)?;
        // A committed merge publishes its new inputs before starting the next
        // cascade. Observe that publication without scanning or reopening files.
        if path == Path::new("meta.json")
            && let Ok(mut scope) = self.1.lock()
            && let Some(inputs) = scope.as_mut()
        {
            inputs.committed.clear();
            if data.len() <= MAX_META_BYTES
                && let Ok(meta) = serde_json::from_slice::<CommittedMeta>(data)
                && meta.segments.len() <= MAX_COMMITTED_SEGMENTS
            {
                inputs.committed = meta
                    .segments
                    .into_iter()
                    .map(|segment| segment.segment_id)
                    .collect();
            }
            inputs.pins.retain(|(id, _)| inputs.committed.contains(id));
            inputs.remaining_bytes =
                MAX_PINNED_BYTES - inputs.pins.iter().map(|(_, pin)| pin.len()).sum::<usize>();
        }
        Ok(())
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

    fn store_path(id: SegmentId) -> PathBuf {
        PathBuf::from(format!("{}.store", id.uuid_string()))
    }

    fn on_merge_thread<T: Send>(
        f: impl FnOnce() -> tantivy::Result<T> + Send,
    ) -> tantivy::Result<T> {
        std::thread::scope(|scope| {
            std::thread::Builder::new()
                .name("merge_thread_0".into())
                .spawn_scoped(scope, f)?
                .join()
                .unwrap()
        })
    }

    #[test]
    fn guards_mapped_inputs_through_the_drain_without_chunking_heap_or_unrelated_reads()
    -> tantivy::Result<()> {
        let temp = tempfile::tempdir()?;
        let dir = StoreDirectory::new(MmapDirectory::open(temp.path())?);
        let first = SegmentId::generate_random();
        let cascade = SegmentId::generate_random();
        let symlink = SegmentId::generate_random();
        let input = store_path(first);
        let cascade_input = store_path(cascade);
        let symlink_input = store_path(symlink);
        let unlisted_input = store_path(SegmentId::generate_random());
        // SAFETY: sysconf reads the system page size and takes no pointer arguments.
        let page = unsafe { libc::sysconf(libc::_SC_PAGESIZE) } as usize;
        assert!(page.is_power_of_two() && page <= CHUNK);
        let heap = vec![17u8; LARGE_WRITE + page];
        let offset = heap.as_ptr().align_offset(page);
        let heap = &heap[offset..offset + LARGE_WRITE];
        assert_eq!(heap.as_ptr().addr() % page, 0);
        for path in [&input, &cascade_input, &unlisted_input] {
            std::fs::write(temp.path().join(path), heap)?;
        }
        std::os::unix::fs::symlink(&unlisted_input, temp.path().join(&symlink_input))?;
        let merge = dir.merging(temp.path(), [first]);
        on_merge_thread(|| {
            let mut store = dir.open_write(&store_path(SegmentId::generate_random()))?;
            let mapped = dir.open_read(&input)?.read_bytes()?;
            assert_eq!(store.write(&mapped)?, CHUNK);
            let uncommitted = dir.open_read(&cascade_input)?.read_bytes()?;
            assert_eq!(store.write(&uncommitted)?, uncommitted.len());
            store.terminate()?;
            Ok(())
        })?;

        // The explicit worker has returned. A committed store first opened by
        // the subsequent worker must still qualify until the same drain ends.
        let published =
            serde_json::json!({"segments":[{"segment_id":cascade},{"segment_id":symlink}]});
        dir.atomic_write(Path::new("meta.json"), published.to_string().as_bytes())?;
        let live_read = dir.open_read(&cascade_input)?.read_bytes()?;
        let (mut store, mapped) = on_merge_thread(|| {
            let mut store = dir.open_write(&store_path(SegmentId::generate_random()))?;
            assert_eq!(
                store.write(&live_read)?,
                live_read.len(),
                "unrelated read did not pin"
            );
            for path in [&symlink_input, &unlisted_input] {
                let unknown = dir.open_read(path)?.read_bytes()?;
                assert_eq!(store.write(&unknown)?, unknown.len());
            }
            assert_eq!(store.write(heap)?, heap.len());
            let mapped = dir.open_read(&cascade_input)?.read_bytes()?;
            assert_eq!(mapped.as_ptr().addr() % page, 0);
            assert_eq!(store.write(&mapped)?, CHUNK);
            let mut other = dir.open_write(Path::new("inside.idx"))?;
            assert_eq!(other.write(&mapped)?, mapped.len());
            other.terminate()?;
            Ok((store, mapped))
        })?;
        drop(merge);
        assert!(dir.1.lock().unwrap().is_none());
        assert_eq!(store.write(&mapped)?, mapped.len());
        store.terminate()?;
        Ok(())
    }

    #[test]
    fn unaligned_large_store_preserves_bytes_through_flush_and_termination() -> tantivy::Result<()>
    {
        let temp = tempfile::tempdir()?;
        let dir = StoreDirectory::new(MmapDirectory::open(temp.path())?);
        let id = SegmentId::generate_random();
        let input = store_path(id);
        let path = store_path(SegmentId::generate_random());
        let bytes: Vec<u8> = (0..LARGE_WRITE + CHUNK + 11)
            .map(|i| (i % 251) as u8)
            .collect();
        std::fs::write(temp.path().join(&input), &bytes)?;
        let _merge = dir.merging(temp.path(), [id]);
        on_merge_thread(|| {
            let mapped = dir.open_read(&input)?.read_bytes()?;
            let data = &mapped[3..];
            let mut file = dir.open_write(&path)?;
            let first = file.write(data)?;
            assert!((1..=CHUNK).contains(&first));
            file.write_all(&data[first..])?;
            file.flush()?;
            assert_eq!(dir.open_read(&path)?.read_bytes()?.as_slice(), data);
            file.write_all(b"end")?;
            file.terminate()?;
            dir.sync_directory()?;
            let final_bytes = dir.open_read(&path)?.read_bytes()?;
            assert_eq!(&final_bytes.as_slice()[..data.len()], data);
            assert_eq!(&final_bytes.as_slice()[data.len()..], b"end");
            Ok(())
        })
    }
}
