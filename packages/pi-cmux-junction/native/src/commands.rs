use serde_json::Value;
use std::{ffi::CString, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    process::Command,
};

#[derive(Debug)]
pub struct CommandResult {
    pub ok: bool,
    pub outcome: &'static str,
    pub stdout: Vec<u8>,
}
impl CommandResult {
    pub fn status(&self) -> Value {
        serde_json::json!({"ok":self.ok,"outcome":self.outcome})
    }
    pub(crate) fn failed(outcome: &'static str) -> Self {
        Self {
            ok: false,
            outcome,
            stdout: Vec::new(),
        }
    }
}

pub fn cmux_executable() -> String {
    if let Some(candidate) = std::env::var_os("CMUX_BUNDLED_CLI_PATH") {
        if let Some(candidate) = candidate
            .to_str()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            if let Ok(path) = CString::new(candidate) {
                if unsafe { libc::access(path.as_ptr(), libc::X_OK) } == 0 {
                    return candidate.to_string();
                }
            }
        }
    }
    "cmux".into()
}

pub fn status_args(target: &Value, status: &Value) -> Vec<String> {
    let socket = target["socketPath"].as_str().unwrap_or_default();
    let workspace = target["workspaceId"].as_str().unwrap_or_default();
    if status["label"].is_null() {
        return [
            "--socket",
            socket,
            "clear-status",
            "pi-junction",
            "--workspace",
            workspace,
        ]
        .into_iter()
        .map(str::to_string)
        .collect();
    }
    let (icon, color, priority) = match status["state"].as_str().unwrap_or_default() {
        "idle" => ("pause.circle.fill", "#8E8E93", "0"),
        "thinking" => ("brain", "#4C8DFF", "0"),
        "tool-running" => ("wrench.fill", "#4C8DFF", "0"),
        "awaiting-input" => ("bell.fill", "#FF9F0A", "100"),
        "compacting" => ("trash.fill", "#4C8DFF", "0"),
        "error" => ("exclamationmark.triangle.fill", "#FF453A", "100"),
        _ => ("questionmark.circle", "#8E8E93", "50"),
    };
    [
        "--socket",
        socket,
        "set-status",
        "pi-junction",
        status["label"].as_str().unwrap_or_default(),
        "--workspace",
        workspace,
        "--icon",
        icon,
        "--color",
        color,
        "--priority",
        priority,
    ]
    .into_iter()
    .map(str::to_string)
    .collect()
}

async fn read_bounded(reader: impl AsyncRead + Unpin, maximum: usize) -> std::io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    reader
        .take(maximum as u64 + 1)
        .read_to_end(&mut bytes)
        .await?;
    if bytes.len() > maximum {
        return Err(std::io::Error::other("command output exceeded limit"));
    }
    Ok(bytes)
}

/// Execute one bounded, shell-free CLI command. A timed-out or oversized command
/// is killed before it is reaped, including children that ignore SIGTERM.
pub async fn run(file: &str, args: &[String]) -> CommandResult {
    // This exact actor-owned operation must bypass cmux CLI's admission retry
    // loop, not native authorization. All other commands retain the CLI runner.
    if args
        .windows(2)
        .any(|pair| pair[0] == "rpc" && pair[1] == "notification.create")
    {
        if args.len() != 6 || args[0] != "--socket" || args[2] != "rpc" {
            return CommandResult::failed("invalid-request");
        }
        let origin = match serde_json::from_str::<Value>(&args[5]) {
            Ok(Value::Null) => None,
            Ok(origin) if origin.is_object() => Some(origin),
            _ => return CommandResult::failed("invalid-request"),
        };
        return crate::notification::run(&args[1], &args[4], origin).await;
    }
    let maximum = 64 * 1024;
    let mut child = match Command::new(file)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
    {
        Ok(child) => child,
        Err(_) => return CommandResult::failed("spawn-failed"),
    };
    let stdout = child.stdout.take().expect("piped stdout");
    let stderr = child.stderr.take().expect("piped stderr");
    let result = tokio::time::timeout(Duration::from_millis(2_000), async {
        tokio::try_join!(
            read_bounded(stdout, maximum),
            read_bounded(stderr, maximum),
            child.wait()
        )
    })
    .await;
    match result {
        Ok(Ok((stdout, _, status))) => {
            if status.success() {
                CommandResult {
                    ok: true,
                    outcome: "delivered",
                    stdout,
                }
            } else {
                use std::os::unix::process::ExitStatusExt;
                CommandResult::failed(if status.signal().is_some() {
                    "signaled"
                } else {
                    "exit-failed"
                })
            }
        }
        error => {
            // B4: SIGTERM alone let an uncooperative CLI block the entire
            // workspace command queue indefinitely after its timeout.
            let _ = child.start_kill();
            let _ = child.wait().await;
            CommandResult::failed(if error.is_err() {
                "timed-out"
            } else {
                "spawn-failed"
            })
        }
    }
}
