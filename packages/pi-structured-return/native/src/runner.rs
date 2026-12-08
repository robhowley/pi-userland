//! Run one shell command with bounded buffers and durable stdout/stderr artifacts.
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, BufRead, Write},
    path::Path,
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    thread,
    time::{Duration, Instant},
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunRequest {
    pub command: String,
    pub cwd: String,
    pub run_dir: String,
    pub run_id: String,
}

fn create(path: &Path) -> Result<File, String> {
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|e| format!("{}: {e}", path.display()))
}

#[cfg(unix)]
fn terminate_group(pid: u32, force: bool) {
    // The child is the leader of its own process group. Its descendants inherit it.
    unsafe {
        libc::kill(
            -(pid as i32),
            if force { libc::SIGKILL } else { libc::SIGTERM },
        );
    }
}

struct ChildGuard {
    child: Child,
    armed: bool,
}
impl Drop for ChildGuard {
    fn drop(&mut self) {
        if self.armed {
            terminate_group(self.child.id(), true);
            let _ = self.child.wait();
        }
    }
}
#[cfg(windows)]
fn terminate_group(pid: u32, force: bool) {
    let mut taskkill = Command::new("taskkill");
    taskkill.args(["/PID", &pid.to_string(), "/T"]);
    if force {
        taskkill.arg("/F");
    }
    let _ = taskkill
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

pub fn run(request: RunRequest) -> Result<Value, String> {
    let result = run_command(&request);
    result.map_err(|mut error| {
        // Setup or capture may fail after creating some artifacts. Keep recovery paths.
        for stream in ["stdout", "stderr", "combined"] {
            let path = Path::new(&request.run_dir).join(format!("{}.{stream}.log", request.run_id));
            if path.is_file() {
                error.push_str(&format!(
                    "\n{stream} log (may be incomplete): {}",
                    path.display()
                ));
            }
        }
        error
    })
}

fn run_command(request: &RunRequest) -> Result<Value, String> {
    if request.run_id.is_empty()
        || !request
            .run_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-')
    {
        return Err("runId must contain only ASCII letters, digits and hyphens".into());
    }
    fs::create_dir_all(&request.run_dir).map_err(|e| e.to_string())?;
    let dir = Path::new(&request.run_dir);
    let stdout_path = dir.join(format!("{}.stdout.log", request.run_id));
    let stderr_path = dir.join(format!("{}.stderr.log", request.run_id));
    let log_path = dir.join(format!("{}.combined.log", request.run_id));
    let mut stdout_file = create(&stdout_path)?;
    let mut stderr_file = create(&stderr_path)?;
    let mut combined = create(&log_path)?;
    #[cfg(unix)]
    let mut command = {
        let mut c = Command::new("/bin/sh");
        // EOF on this private gate prevents command side effects if the helper dies
        // before the parent can receive the command's process-group ID.
        c.args([
            "-c",
            "read -r _sr_start && exec /bin/sh -c \"$1\" </dev/null",
            "structured-return",
            &request.command,
        ]);
        c
    };
    #[cfg(windows)]
    let mut command = {
        let mut c = Command::new(std::env::var_os("COMSPEC").unwrap_or_else(|| "cmd.exe".into()));
        c.args(["/d", "/s", "/c", &request.command]);
        c
    };
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    let child = command
        .current_dir(&request.cwd)
        .stdin(if cfg!(unix) {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;
    let mut guard = ChildGuard { child, armed: true };
    let pid = guard.child.id();
    {
        let mut output = io::stdout().lock();
        writeln!(
            output,
            "{}",
            crate::message(json!({"event":"started", "pid":pid}))
        )
        .map_err(|e| e.to_string())?;
        output.flush().map_err(|e| e.to_string())?;
    }
    #[cfg(unix)]
    guard
        .child
        .stdin
        .take()
        .ok_or("launch gate unavailable")?
        .write_all(b"\n")
        .map_err(|e| e.to_string())?;
    let mut stdout = guard.child.stdout.take().ok_or("stdout unavailable")?;
    let mut stderr = guard.child.stderr.take().ok_or("stderr unavailable")?;
    let cancelled = Arc::new(AtomicBool::new(false));
    let out_cancel = cancelled.clone();
    let err_cancel = cancelled.clone();
    let out_thread = thread::spawn(move || {
        let result = io::copy(&mut stdout, &mut stdout_file);
        if result.is_err() {
            out_cancel.store(true, Ordering::Relaxed);
        }
        result
    });
    let err_thread = thread::spawn(move || {
        let result = io::copy(&mut stderr, &mut stderr_file);
        if result.is_err() {
            err_cancel.store(true, Ordering::Relaxed);
        }
        result
    });
    let cancel_control = cancelled.clone();
    // A closed parent pipe also cancels the run, so an exited Pi process cannot orphan work.
    thread::spawn(move || {
        let mut input = io::stdin().lock();
        let mut line = String::new();
        loop {
            match input.read_line(&mut line) {
                Ok(0) | Err(_) => {
                    cancel_control.store(true, Ordering::Relaxed);
                    break;
                }
                Ok(_) if line.trim() == "cancel" => {
                    cancel_control.store(true, Ordering::Relaxed);
                    break;
                }
                Ok(_) => line.clear(),
            }
        }
    });
    let mut exit = None;
    let mut cancel_started = None;
    let mut killed = false;
    loop {
        if cancelled.load(Ordering::Relaxed) && cancel_started.is_none() {
            terminate_group(pid, false);
            cancel_started = Some(Instant::now());
        }
        if cancel_started.is_some_and(|t| t.elapsed() >= Duration::from_millis(500)) && !killed {
            terminate_group(pid, true);
            killed = true;
        }
        if exit.is_none() {
            exit = guard.child.try_wait().map_err(|e| e.to_string())?;
        }
        if exit.is_some() && out_thread.is_finished() && err_thread.is_finished() {
            // Commands cannot leave background work running after the captured operation ends.
            terminate_group(pid, true);
            break;
        }
        thread::sleep(Duration::from_millis(10));
    }
    let out_bytes = out_thread
        .join()
        .map_err(|_| "stdout capture thread panicked")?
        .map_err(|e| e.to_string())?;
    let err_bytes = err_thread
        .join()
        .map_err(|_| "stderr capture thread panicked")?
        .map_err(|e| e.to_string())?;
    io::copy(
        &mut File::open(&stdout_path).map_err(|e| e.to_string())?,
        &mut combined,
    )
    .map_err(|e| e.to_string())?;
    if out_bytes > 0 && err_bytes > 0 {
        combined.write_all(b"\n").map_err(|e| e.to_string())?;
    }
    io::copy(
        &mut File::open(&stderr_path).map_err(|e| e.to_string())?,
        &mut combined,
    )
    .map_err(|e| e.to_string())?;
    combined.flush().map_err(|e| e.to_string())?;
    let cancelled = cancel_started.is_some();
    let exit = exit.ok_or("command exit status unavailable")?;
    #[cfg(unix)]
    let termination_signal = {
        use std::os::unix::process::ExitStatusExt;
        exit.signal()
    };
    #[cfg(not(unix))]
    let termination_signal: Option<i32> = None;
    // Keep the conventional numeric code for callers, but also return the
    // observed signal. Cancellation need not change an already observed exit.
    let exit_code = exit
        .code()
        .unwrap_or_else(|| 128 + termination_signal.unwrap_or(0));
    guard.armed = false;
    Ok(
        json!({"stdoutPath":stdout_path,"stderrPath":stderr_path,"logPath":log_path,
        "exitCode":exit_code,"cancelled":cancelled,"terminationSignal":termination_signal}),
    )
}
