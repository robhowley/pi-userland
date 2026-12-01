use crate::js_string::JsString;
use std::io;

#[derive(Debug)]
pub struct Failure {
    pub message: JsString,
    pub category: Option<&'static str>,
    pub code: Option<String>,
}

pub type Result<T> = std::result::Result<T, Failure>;

impl Failure {
    pub fn plain(message: &str) -> Self {
        Self {
            message: JsString::ascii(message),
            category: None,
            code: None,
        }
    }

    pub fn invalid(category: &'static str, message: &str) -> Self {
        Self {
            message: JsString::ascii(message),
            category: Some(category),
            code: None,
        }
    }

    pub fn at(category: &'static str, before: &str, path: &JsString, after: &str) -> Self {
        let mut message = JsString::ascii(before);
        message.append(path);
        message.push_ascii(after);
        Self {
            message,
            category: Some(category),
            code: None,
        }
    }

    pub fn io(error: io::Error, operation: &str, path: Option<&JsString>) -> Self {
        let (code, description) = os_error(&error);
        let mut message = JsString::ascii(&format!("{code}: {description}, {operation}"));
        if let Some(path) = path {
            message.push_ascii(" '");
            message.append(path);
            message.push_ascii("'");
        }
        Self {
            message,
            category: None,
            code: Some(code.to_owned()),
        }
    }

    pub fn write_json(&self, out: &mut String) {
        out.push_str("{\"ok\":false,\"error\":{\"message\":");
        self.message.write_json(out);
        if let Some(category) = self.category {
            out.push_str(",\"category\":");
            JsString::ascii(category).write_json(out);
        }
        if let Some(code) = &self.code {
            out.push_str(",\"code\":");
            JsString::ascii(code).write_json(out);
        }
        out.push_str("}}");
    }
}

#[cfg(unix)]
fn os_error(error: &io::Error) -> (&'static str, &'static str) {
    let value = error.raw_os_error().unwrap_or(0);
    match value {
        libc::ENOENT => ("ENOENT", "no such file or directory"),
        libc::EACCES => ("EACCES", "permission denied"),
        libc::EPERM => ("EPERM", "operation not permitted"),
        libc::ENOTDIR => ("ENOTDIR", "not a directory"),
        libc::EISDIR => ("EISDIR", "illegal operation on a directory"),
        libc::EMFILE => ("EMFILE", "too many open files"),
        libc::ENFILE => ("ENFILE", "file table overflow"),
        libc::ELOOP => ("ELOOP", "too many symbolic links encountered"),
        libc::ENAMETOOLONG => ("ENAMETOOLONG", "name too long"),
        libc::EINVAL => ("EINVAL", "invalid argument"),
        libc::EBADF => ("EBADF", "bad file descriptor"),
        libc::EAGAIN => ("EAGAIN", "resource temporarily unavailable"),
        libc::EBUSY => ("EBUSY", "resource busy or locked"),
        libc::EINTR => ("EINTR", "interrupted system call"),
        libc::ETIMEDOUT => ("ETIMEDOUT", "connection timed out"),
        libc::EIO => ("EIO", "i/o error"),
        libc::ENOSPC => ("ENOSPC", "no space left on device"),
        libc::ENOMEM => ("ENOMEM", "not enough memory"),
        libc::EOVERFLOW => ("EOVERFLOW", "value too large for defined data type"),
        libc::ENXIO => ("ENXIO", "no such device or address"),
        libc::ENODEV => ("ENODEV", "no such device"),
        _ => kind_error(error.kind()),
    }
}

#[cfg(windows)]
fn os_error(error: &io::Error) -> (&'static str, &'static str) {
    match error.raw_os_error() {
        Some(2 | 3) => ("ENOENT", "no such file or directory"),
        Some(5) => ("EACCES", "permission denied"),
        Some(32 | 33) => ("EBUSY", "resource busy or locked"),
        Some(4) => ("EMFILE", "too many open files"),
        Some(87) => ("EINVAL", "invalid argument"),
        Some(112) => ("ENOSPC", "no space left on device"),
        Some(206) => ("ENAMETOOLONG", "name too long"),
        Some(267) => ("ENOTDIR", "not a directory"),
        _ => kind_error(error.kind()),
    }
}

fn kind_error(kind: io::ErrorKind) -> (&'static str, &'static str) {
    match kind {
        io::ErrorKind::NotFound => ("ENOENT", "no such file or directory"),
        io::ErrorKind::PermissionDenied => ("EACCES", "permission denied"),
        io::ErrorKind::InvalidInput => ("EINVAL", "invalid argument"),
        io::ErrorKind::Interrupted => ("EINTR", "interrupted system call"),
        io::ErrorKind::WouldBlock => ("EAGAIN", "resource temporarily unavailable"),
        io::ErrorKind::TimedOut => ("ETIMEDOUT", "connection timed out"),
        _ => ("UNKNOWN", "unknown error"),
    }
}

pub fn retained_text() -> Failure {
    Failure::invalid(
        "retained-limit",
        "Session retained text/metadata limit exceeded",
    )
}

pub fn metadata_limit() -> Failure {
    Failure::invalid("retained-limit", "Session metadata limit exceeded")
}
