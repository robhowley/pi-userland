//! Read precisely the opening file extent, with bounded raw records and the
//! same second-pass content/inode/time proof as the original synchronous reader.
use crate::{
    error::{Failure, Result},
    js_string::JsString,
};
use sha2::{Digest, Sha256};
#[cfg(any(unix, test))]
use std::fs;
use std::{fs::File, io, path::Path};

const CHUNK_BYTES: usize = 64 * 1024;

#[derive(Clone, Copy, Debug)]
pub struct Snapshot {
    size: u64,
    regular: bool,
    // The old reader uses ordinary (non-bigint) Node Stats values. Preserve
    // their numeric representation as well as the identity comparison.
    device: f64,
    inode: f64,
    mtime_ms: f64,
    ctime_ms: f64,
}

#[cfg(unix)]
impl Snapshot {
    fn metadata(meta: fs::Metadata) -> Self {
        use std::os::unix::fs::MetadataExt;
        Self {
            size: meta.len(),
            regular: meta.is_file(),
            device: meta.dev() as f64,
            inode: meta.ino() as f64,
            mtime_ms: meta.mtime() as f64 * 1000.0 + meta.mtime_nsec() as f64 / 1_000_000.0,
            ctime_ms: meta.ctime() as f64 * 1000.0 + meta.ctime_nsec() as f64 / 1_000_000.0,
        }
    }
    fn file(file: &File) -> io::Result<Self> {
        file.metadata().map(Self::metadata)
    }
    fn path(path: &Path) -> io::Result<Self> {
        fs::metadata(path).map(Self::metadata)
    }
}

#[cfg(windows)]
impl Snapshot {
    fn file(file: &File) -> io::Result<Self> {
        use std::{mem, os::windows::io::AsRawHandle};
        use windows_sys::Win32::Storage::FileSystem::{
            FileBasicInfo, GetFileInformationByHandle, GetFileInformationByHandleEx,
            BY_HANDLE_FILE_INFORMATION, FILE_BASIC_INFO,
        };
        let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { mem::zeroed() };
        let mut basic: FILE_BASIC_INFO = unsafe { mem::zeroed() };
        let handle = file.as_raw_handle();
        if unsafe { GetFileInformationByHandle(handle, &mut info) } == 0
            || unsafe {
                GetFileInformationByHandleEx(
                    handle,
                    FileBasicInfo,
                    (&mut basic as *mut FILE_BASIC_INFO).cast(),
                    mem::size_of::<FILE_BASIC_INFO>() as u32,
                )
            } == 0
        {
            return Err(io::Error::last_os_error());
        }
        let meta = file.metadata()?;
        // FILETIME ticks start at 1601; Node's Stats timestamps use Unix ms.
        let milliseconds = |ticks: i64| (ticks - 116_444_736_000_000_000) as f64 / 10_000.0;
        Ok(Self {
            size: meta.len(),
            regular: meta.is_file(),
            device: f64::from(info.dwVolumeSerialNumber),
            inode: ((u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow)) as f64,
            mtime_ms: milliseconds(basic.LastWriteTime),
            ctime_ms: milliseconds(basic.ChangeTime),
        })
    }
    fn path(path: &Path) -> io::Result<Self> {
        use std::{fs::OpenOptions, os::windows::fs::OpenOptionsExt};
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE,
        };
        let file = OpenOptions::new()
            .access_mode(FILE_READ_ATTRIBUTES)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
            .open(path)?;
        Self::file(&file)
    }
}

#[cfg(unix)]
fn read_at(file: &File, buffer: &mut [u8], position: u64) -> io::Result<usize> {
    use std::os::unix::fs::FileExt;
    file.read_at(buffer, position)
}

#[cfg(windows)]
fn read_at(file: &File, buffer: &mut [u8], position: u64) -> io::Result<usize> {
    use std::os::windows::fs::FileExt;
    file.seek_read(buffer, position)
}

/// Not exported through N-API. Unit tests use these boundaries to mutate real
/// files deterministically; the production instantiation has an inlined no-op.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum ReadEvent {
    AfterChunk,
    BeforeVerify,
    AfterVerify,
}

pub fn read_records(
    name: &JsString,
    prefix_name: Option<&JsString>,
    limit: f64,
    consume: impl FnMut(&[u8], usize) -> Result<()>,
) -> Result<()> {
    read_records_with_observer(name, prefix_name, limit, consume, |_| {})
}

pub(crate) fn read_records_with_observer(
    name: &JsString,
    prefix_name: Option<&JsString>,
    limit: f64,
    mut consume: impl FnMut(&[u8], usize) -> Result<()>,
    mut observer: impl FnMut(ReadEvent),
) -> Result<()> {
    let filename = name.to_utf8_lossy();
    let path = Path::new(&filename);
    let file = File::open(path).map_err(|e| Failure::io(e, "open", Some(name)))?;
    let prefix = match prefix_name {
        Some(name) => {
            Some(File::open(name.to_utf8_lossy()).map_err(|e| Failure::io(e, "open", Some(name)))?)
        }
        None => None,
    };
    let initial = Snapshot::file(&file).map_err(|e| Failure::io(e, "fstat", None))?;
    if !initial.regular {
        return Err(Failure::plain("Session source is not a regular file"));
    }
    let prefix_initial = prefix
        .as_ref()
        .map(Snapshot::file)
        .transpose()
        .map_err(|e| Failure::io(e, "fstat", None))?;
    let prefix_failure =
        || Failure::plain("Live source is not an exact extension of the retained prefix");
    if let Some(stat) = prefix_initial {
        let mut last = [0];
        if stat.size == 0
            || initial.size < stat.size
            || read_at(
                prefix.as_ref().expect("prefix file"),
                &mut last,
                stat.size - 1,
            )
            .map_err(|e| Failure::io(e, "read", None))?
                != 1
            || last[0] != b'\n'
        {
            return Err(prefix_failure());
        }
    }
    let mut chunk = vec![0; CHUNK_BYTES];
    let mut comparison = vec![0; CHUNK_BYTES];
    let mut record = Vec::new();
    let mut line_number = 1;
    let mut position = 0;
    let mut hash = Sha256::new();
    while position < initial.size {
        let wanted = (initial.size - position).min(CHUNK_BYTES as u64) as usize;
        let count = read_at(&file, &mut chunk[..wanted], position)
            .map_err(|e| Failure::io(e, "read", None))?;
        if count == 0 {
            return Err(Failure::plain("Session source truncated during read"));
        }
        if let Some(stat) = prefix_initial {
            if position < stat.size {
                let length = (stat.size - position).min(count as u64) as usize;
                if read_at(
                    prefix.as_ref().expect("prefix file"),
                    &mut comparison[..length],
                    position,
                )
                .map_err(|e| Failure::io(e, "read", None))?
                    != length
                    || chunk[..length] != comparison[..length]
                {
                    return Err(prefix_failure());
                }
            }
        }
        position += count as u64;
        hash.update(&chunk[..count]);
        let mut start = 0;
        while start < count {
            let newline = memchr::memchr(b'\n', &chunk[start..count]).map(|offset| start + offset);
            let end = newline.unwrap_or(count);
            let length = record.len() + end - start;
            // Enforce BEFORE copying/decoding: an oversized discarded payload
            // must never make the accumulator grow past the caller's cap.
            if length as f64 > limit {
                return Err(Failure::invalid(
                    "retained-limit",
                    "Session raw record limit exceeded",
                ));
            }
            if newline.is_some() && record.is_empty() {
                consume(&chunk[start..end], line_number)?;
                line_number += 1;
            } else {
                record.extend_from_slice(&chunk[start..end]);
                if newline.is_some() {
                    consume(&record, line_number)?;
                    line_number += 1;
                    record.clear();
                }
            }
            start = end + 1;
        }
        observer(ReadEvent::AfterChunk);
    }
    if !record.is_empty() {
        consume(&record, line_number)?;
    }
    drop(record);
    observer(ReadEvent::BeforeVerify);
    let mut verify = Sha256::new();
    position = 0;
    while position < initial.size {
        let wanted = (initial.size - position).min(CHUNK_BYTES as u64) as usize;
        let count = read_at(&file, &mut chunk[..wanted], position)
            .map_err(|e| Failure::io(e, "read", None))?;
        if count == 0 {
            return Err(Failure::plain(
                "Session source truncated during verification",
            ));
        }
        verify.update(&chunk[..count]);
        position += count as u64;
    }
    observer(ReadEvent::AfterVerify);
    if let Some(stat) = prefix_initial {
        let final_prefix = Snapshot::file(prefix.as_ref().expect("prefix file"))
            .map_err(|e| Failure::io(e, "fstat", None))?;
        if final_prefix.size != stat.size
            || final_prefix.mtime_ms != stat.mtime_ms
            || final_prefix.ctime_ms != stat.ctime_ms
        {
            return Err(Failure::plain(
                "Retained prefix changed during verification",
            ));
        }
    }
    let final_stat = Snapshot::file(&file).map_err(|e| Failure::io(e, "fstat", None))?;
    let path_stat = Snapshot::path(path).map_err(|e| Failure::io(e, "stat", Some(name)))?;
    if final_stat.size < initial.size
        || path_stat.device != initial.device
        || path_stat.inode != initial.inode
        || hash.finalize() != verify.finalize()
        || (final_stat.size == initial.size
            && (final_stat.mtime_ms != initial.mtime_ms || final_stat.ctime_ms != initial.ctime_ms))
    {
        return Err(Failure::plain("Session source changed during read"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::Write,
        sync::atomic::{AtomicU64, Ordering},
    };
    static NEXT: AtomicU64 = AtomicU64::new(0);
    struct Fixture {
        directory: std::path::PathBuf,
        file: JsString,
    }
    impl Fixture {
        fn new(bytes: &[u8]) -> Self {
            let directory = std::env::temp_dir().join(format!(
                "remembrancer-native-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir(&directory).unwrap();
            let path = directory.join("session.jsonl");
            fs::write(&path, bytes).unwrap();
            Self {
                directory,
                file: JsString::ascii(path.to_str().unwrap()),
            }
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.directory);
        }
    }

    #[test]
    fn raw_limit_precedes_record_decoding() {
        let fixture = Fixture::new(&vec![b'x'; CHUNK_BYTES * 3]);
        let mut consumed = 0;
        let error = read_records(&fixture.file, None, 5.0, |_, _| {
            consumed += 1;
            Ok(())
        })
        .unwrap_err();
        assert_eq!(error.category, Some("retained-limit"));
        assert_eq!(consumed, 0);
    }

    #[test]
    fn raw_limit_exact_boundary_and_line_numbers() {
        let fixture = Fixture::new(b"1234\n\n5678");
        let mut lines = Vec::new();
        read_records(&fixture.file, None, 4.0, |line, number| {
            lines.push((line.to_vec(), number));
            Ok(())
        })
        .unwrap();
        assert_eq!(
            lines,
            vec![(b"1234".to_vec(), 1), (vec![], 2), (b"5678".to_vec(), 3)]
        );
    }

    #[test]
    fn accepts_append_but_reads_only_opening_extent() {
        let fixture = Fixture::new(b"old\n");
        let mut lines = Vec::new();
        let mut appended = false;
        read_records_with_observer(
            &fixture.file,
            None,
            100.0,
            |line, _| {
                lines.push(line.to_vec());
                Ok(())
            },
            |event| {
                if event == ReadEvent::AfterChunk && !appended {
                    File::options()
                        .append(true)
                        .open(fixture.file.to_utf8_lossy())
                        .unwrap()
                        .write_all(b"new\n")
                        .unwrap();
                    appended = true;
                }
            },
        )
        .unwrap();
        assert_eq!(lines, vec![b"old".to_vec()]);
    }

    #[test]
    fn detects_same_size_rewrite_even_when_file_grows() {
        let fixture = Fixture::new(b"old\n");
        let error = read_records_with_observer(
            &fixture.file,
            None,
            100.0,
            |_, _| Ok(()),
            |event| {
                if event == ReadEvent::BeforeVerify {
                    fs::write(fixture.file.to_utf8_lossy(), b"bad\nmore\n").unwrap();
                }
            },
        )
        .unwrap_err();
        assert_eq!(
            error.message.to_utf8_lossy(),
            "Session source changed during read"
        );
    }

    #[test]
    fn detects_truncate_and_path_replacement() {
        for replace in [false, true] {
            let fixture = Fixture::new(b"old\n");
            let error = read_records_with_observer(
                &fixture.file,
                None,
                100.0,
                |_, _| Ok(()),
                |event| {
                    if event == ReadEvent::BeforeVerify {
                        if replace {
                            let replacement = fixture.directory.join("replacement");
                            fs::write(&replacement, b"old\n").unwrap();
                            fs::rename(replacement, fixture.file.to_utf8_lossy()).unwrap();
                        } else {
                            fs::write(fixture.file.to_utf8_lossy(), b"").unwrap();
                        }
                    }
                },
            )
            .unwrap_err();
            assert!(error.message.to_utf8_lossy().contains(if replace {
                "changed"
            } else {
                "truncated"
            }));
        }
    }

    #[test]
    fn verifies_retained_prefix_bytes_newline_and_final_metadata() {
        let fixture = Fixture::new(b"old\nnew\n");
        let prefix = fixture.directory.join("prefix");
        let name = JsString::ascii(prefix.to_str().unwrap());
        for bytes in [b"old".as_slice(), b"bad\n", b""] {
            fs::write(&prefix, bytes).unwrap();
            assert!(read_records(&fixture.file, Some(&name), 100.0, |_, _| Ok(())).is_err());
        }
        fs::write(&prefix, b"old\n").unwrap();
        read_records(&fixture.file, Some(&name), 100.0, |_, _| Ok(())).unwrap();
        let error = read_records_with_observer(
            &fixture.file,
            Some(&name),
            100.0,
            |_, _| Ok(()),
            |event| {
                if event == ReadEvent::AfterVerify {
                    fs::write(&prefix, b"old\nextra\n").unwrap();
                }
            },
        )
        .unwrap_err();
        assert_eq!(
            error.message.to_utf8_lossy(),
            "Retained prefix changed during verification"
        );
    }

    #[test]
    fn detects_metadata_only_change_after_hash_verification() {
        let fixture = Fixture::new(b"unchanged\n");
        let file = File::options()
            .write(true)
            .open(fixture.file.to_utf8_lossy())
            .unwrap();
        let modified =
            file.metadata().unwrap().modified().unwrap() + std::time::Duration::from_secs(60);
        let error = read_records_with_observer(
            &fixture.file,
            None,
            100.0,
            |_, _| Ok(()),
            |event| {
                if event == ReadEvent::AfterVerify {
                    file.set_times(fs::FileTimes::new().set_modified(modified))
                        .unwrap();
                }
            },
        )
        .unwrap_err();
        assert_eq!(
            error.message.to_utf8_lossy(),
            "Session source changed during read"
        );
    }

    #[test]
    fn compares_prefix_beyond_first_chunk() {
        let mut bytes = vec![b'x'; CHUNK_BYTES + 128];
        bytes.push(b'\n');
        let fixture = Fixture::new(&bytes);
        let prefix = fixture.directory.join("prefix");
        let name = JsString::ascii(prefix.to_str().unwrap());
        bytes[CHUNK_BYTES + 10] = b'y';
        fs::write(prefix, bytes).unwrap();
        let error = read_records(
            &fixture.file,
            Some(&name),
            (CHUNK_BYTES * 3) as f64,
            |_, _| Ok(()),
        )
        .unwrap_err();
        assert_eq!(
            error.message.to_utf8_lossy(),
            "Live source is not an exact extension of the retained prefix"
        );
    }
}
