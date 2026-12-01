//! Process identity checks use the operating system directly; never spawn ps.
use std::io;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Probe {
    Match,
    Missing,
    Reused,
    Unverifiable,
}

impl Probe {
    pub fn from_name(value: &str) -> Self {
        match value {
            "match" => Self::Match,
            "missing" => Self::Missing,
            "reused" => Self::Reused,
            _ => Self::Unverifiable,
        }
    }
}

pub fn probe_pid(pid: i32, expected_started_at: f64) -> Probe {
    // Never pass a nonpositive ID to kill: those denote process groups.
    if pid <= 0 || !expected_started_at.is_finite() || expected_started_at < 0.0 {
        return Probe::Unverifiable;
    }
    if unsafe { libc::kill(pid, 0) } != 0 {
        return if io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH) {
            Probe::Missing
        } else {
            Probe::Unverifiable
        };
    }
    match process_start_ms(pid) {
        Some(observed) if (observed - expected_started_at).abs() <= 1_500.0 => Probe::Match,
        Some(_) => Probe::Reused,
        None => Probe::Unverifiable,
    }
}

#[cfg(target_os = "macos")]
pub fn process_start_ms(pid: i32) -> Option<f64> {
    // Apple proc_info.h, PROC_PIDTBSDINFO. Preserve the legacy 1500 ms
    // tolerance because existing Pi clients send ps timestamps at second precision.
    #[repr(C)]
    struct BsdInfo {
        flags: u32,
        status: u32,
        xstatus: u32,
        pid: u32,
        ppid: u32,
        uid: u32,
        gid: u32,
        ruid: u32,
        rgid: u32,
        svuid: u32,
        svgid: u32,
        reserved: u32,
        comm: [u8; 16],
        name: [u8; 32],
        nfiles: u32,
        pgid: u32,
        pjobc: u32,
        tdev: u32,
        tpgid: u32,
        nice: i32,
        start_sec: u64,
        start_usec: u64,
    }
    extern "C" {
        fn proc_pidinfo(
            pid: libc::c_int,
            flavor: libc::c_int,
            arg: u64,
            buffer: *mut libc::c_void,
            size: libc::c_int,
        ) -> libc::c_int;
    }
    if pid <= 0 {
        return None;
    }
    let mut info = std::mem::MaybeUninit::<BsdInfo>::uninit();
    let size = std::mem::size_of::<BsdInfo>();
    let count = unsafe { proc_pidinfo(pid, 3, 0, info.as_mut_ptr().cast(), size as i32) };
    if count != size as i32 {
        return None;
    }
    let info = unsafe { info.assume_init() };
    Some(info.start_sec as f64 * 1_000.0 + info.start_usec as f64 / 1_000.0)
}

#[cfg(target_os = "linux")]
pub fn process_start_ms(pid: i32) -> Option<f64> {
    use std::{fs, sync::OnceLock};
    static CLOCK: OnceLock<Option<(f64, f64)>> = OnceLock::new();
    if pid <= 0 {
        return None;
    }
    let (boot, ticks) = (*CLOCK.get_or_init(|| {
        let boot = fs::read_to_string("/proc/stat")
            .ok()?
            .lines()
            .find_map(|line| line.strip_prefix("btime "))?
            .parse::<f64>()
            .ok()?;
        let ticks = unsafe { libc::sysconf(libc::_SC_CLK_TCK) };
        (ticks > 0).then_some((boot * 1_000.0, ticks as f64))
    }))?;
    let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    // comm is parenthesized and may itself contain spaces and parentheses.
    let tail = &stat[stat.rfind(')')? + 1..];
    let started_ticks = tail.split_whitespace().nth(19)?.parse::<f64>().ok()?;
    Some(boot + started_ticks / ticks * 1_000.0)
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
pub fn process_start_ms(_pid: i32) -> Option<f64> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn identifies_current_process_and_reuse_without_ps() {
        let pid = std::process::id() as i32;
        let started = process_start_ms(pid).expect("process start time");
        assert_eq!(probe_pid(pid, started), Probe::Match);
        assert_eq!(probe_pid(pid, started.floor() + 1_500.0), Probe::Match);
        assert_eq!(probe_pid(pid, started + 1_501.0), Probe::Reused);
    }
    #[test]
    fn rejects_group_ids_without_signaling_them() {
        assert_eq!(probe_pid(0, 0.0), Probe::Unverifiable);
        assert_eq!(probe_pid(-1, 0.0), Probe::Unverifiable);
    }
}
