//! One bounded local notification attempt. No retry, reconnect or target fallback.
use crate::commands::CommandResult;
use serde_json::{json, Value};
use std::{collections::HashMap, io::Read, os::unix::fs::OpenOptionsExt, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::UnixStream,
};

pub const MAX_PENDING: usize = 1024;

pub struct PendingNotification {
    pub source_id: String,
    pub generation: u64,
    pub surface: String,
    pub request: Value,
    pub automation_origin: Option<Value>,
}

pub fn notification_args(target: &Value, pending: &PendingNotification) -> Vec<String> {
    let mut params = pending.request.clone();
    let params = params.as_object_mut().unwrap();
    params.remove("producer");
    params.insert("workspace_id".into(), target["workspaceId"].clone());
    params.insert("surface_id".into(), json!(pending.surface));
    vec![
        "--socket".into(),
        target["socketPath"].as_str().unwrap().into(),
        "rpc".into(),
        "notification.create".into(),
        Value::Object(params.clone()).to_string(),
        pending
            .automation_origin
            .as_ref()
            .unwrap_or(&Value::Null)
            .to_string(),
    ]
}

/// Bearer credentials are inherited by the coordinator, never publisher controlled.
/// Automation origin comes from the emitting Pi process's trusted environment.
/// Missing credentials leave native authorization in force; denial is terminal.
#[derive(Default, Clone)]
pub struct Authorization {
    pub capability: Option<String>,
    pub password: Option<String>,
    pub automation_origin: Option<Value>,
}
impl Authorization {
    pub fn from_environment(
        env: &HashMap<String, String>,
        password_file: Option<&str>,
    ) -> Result<Self, &'static str> {
        let capability = env
            .get("CMUX_SOCKET_CAPABILITY")
            .filter(|s| !s.is_empty())
            .cloned();
        if capability
            .as_ref()
            .is_some_and(|s| s.chars().any(char::is_whitespace) || s.contains('\0'))
        {
            return Err("invalid-authorization");
        }
        // Same current password precedence as cmux 0.65.2: environment, shared
        // state file. Legacy keychain-only configurations fail closed natively.
        let password = env
            .get("CMUX_SOCKET_PASSWORD")
            .and_then(|s| normalize_password(s))
            .or_else(|| password_file.and_then(normalize_password));
        if password
            .as_ref()
            .is_some_and(|s| s.contains(['\n', '\r', '\0', '\u{85}', '\u{2028}', '\u{2029}']))
        {
            return Err("invalid-authorization");
        }
        let automation_origin = env
            .get("CMUX_AUTOMATION_RULE_ID")
            .filter(|s| !s.is_empty())
            .map(|rule| {
                let raw = env.get("CMUX_AUTOMATION_CHAIN").unwrap_or(rule);
                let mut chain = serde_json::from_str::<Vec<String>>(raw)
                    .unwrap_or_else(|_| raw.split(',').map(str::to_owned).collect());
                chain.retain(|s| !s.is_empty());
                if chain.is_empty() {
                    chain.push(rule.clone());
                }
                json!({"rule_id":rule,"chain":chain})
            });
        Ok(Self {
            capability,
            password,
            automation_origin,
        })
    }
    fn wrap(&self, command: String) -> String {
        let command = if let Some(origin) = &self.automation_origin {
            format!(
                "__cmux_automation_origin {} {command}",
                base64(origin.to_string().as_bytes())
            )
        } else {
            command
        };
        if let Some(capability) = &self.capability {
            format!("_cmux_capability_v1 {capability} {command}")
        } else {
            command
        }
    }
}
fn normalize_password(s: &str) -> Option<String> {
    let s = s.trim_matches(['\n', '\r', '\u{85}', '\u{2028}', '\u{2029}']);
    (!s.is_empty()).then(|| s.to_owned())
}
fn base64(bytes: &[u8]) -> String {
    const TABLE: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for chunk in bytes.chunks(3) {
        let n = ((chunk[0] as u32) << 16)
            | ((chunk.get(1).copied().unwrap_or(0) as u32) << 8)
            | chunk.get(2).copied().unwrap_or(0) as u32;
        for i in 0..4 {
            out.push(if i > chunk.len() {
                '='
            } else {
                TABLE[((n >> (18 - 6 * i)) & 63) as usize] as char
            });
        }
    }
    out
}
async fn exchange(
    stream: &mut BufReader<UnixStream>,
    line: String,
) -> Result<Vec<u8>, &'static str> {
    if line.len() > 64 * 1024 || line.contains(['\n', '\r', '\0', '\u{85}', '\u{2028}', '\u{2029}'])
    {
        return Err("invalid-request");
    }
    stream
        .get_mut()
        .write_all(format!("{line}\n").as_bytes())
        .await
        .map_err(|_| "write-failed")?;
    let mut reply = Vec::new();
    (&mut *stream)
        .take(64 * 1024 + 1)
        .read_until(b'\n', &mut reply)
        .await
        .map_err(|_| "read-failed")?;
    if reply.len() > 64 * 1024 || !reply.ends_with(b"\n") {
        return Err("invalid-response");
    }
    Ok(reply)
}

/// Used by the existing serialized command runner, not the CLI's retrying RPC.
pub async fn run(socket: &str, params: &str, origin: Option<Value>) -> CommandResult {
    let mut env = HashMap::new();
    for key in ["CMUX_SOCKET_CAPABILITY", "CMUX_SOCKET_PASSWORD"] {
        match std::env::var(key) {
            Ok(value) => {
                env.insert(key.into(), value);
            }
            Err(std::env::VarError::NotPresent) => {}
            Err(_) => return CommandResult::failed("invalid-authorization"),
        }
    }
    run_with_discovery(socket, params, env, origin, discover_password).await
}

// A detached OS thread cannot hold Tokio shutdown open. Only one discovery may
// run at a time, so a stuck account/filesystem lookup cannot accumulate threads.
static DISCOVERING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

pub async fn run_with_discovery(
    socket: &str,
    params: &str,
    env: HashMap<String, String>,
    origin: Option<Value>,
    discover: impl FnOnce() -> Option<String> + Send + 'static,
) -> CommandResult {
    let outcome = tokio::time::timeout(Duration::from_secs(2), async {
        let mut auth = Authorization::from_environment(&env, None)?;
        if auth.password.is_none() {
            use std::sync::atomic::Ordering;
            DISCOVERING
                .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                .map_err(|_| "credential-lookup-busy")?;
            let (send, receive) = tokio::sync::oneshot::channel();
            if std::thread::Builder::new()
                .name("junction-credentials".into())
                .spawn(move || {
                    struct Release;
                    impl Drop for Release {
                        fn drop(&mut self) {
                            DISCOVERING.store(false, Ordering::Release);
                        }
                    }
                    let release = Release;
                    let password = discover();
                    drop(release);
                    let _ = send.send(password);
                })
                .is_err()
            {
                DISCOVERING.store(false, Ordering::Release);
                return Err("credential-lookup-failed");
            }
            let password = receive.await.map_err(|_| "credential-lookup-failed")?;
            auth = Authorization::from_environment(&env, password.as_deref())?;
        }
        auth.automation_origin = origin;
        attempt(socket, params, &auth).await
    })
    .await;
    command_result(outcome)
}

fn discover_password() -> Option<String> {
    // cmux uses the account home, not HOME or XDG_STATE_HOME.
    let home = account_home()?;
    let mut bytes = Vec::new();
    let file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NONBLOCK)
        .open(format!("{home}/.local/state/cmux/socket-control-password"))
        .ok()?;
    if !file.metadata().ok()?.is_file() {
        return None;
    }
    file.take(64 * 1024 + 1).read_to_end(&mut bytes).ok()?;
    (bytes.len() <= 64 * 1024)
        .then(|| String::from_utf8(bytes).ok())
        .flatten()
}

fn account_home() -> Option<String> {
    let mut buffer = vec![0u8; 1024];
    loop {
        let mut entry = std::mem::MaybeUninit::<libc::passwd>::uninit();
        let mut result = std::ptr::null_mut();
        let code = unsafe {
            libc::getpwuid_r(
                libc::geteuid(),
                entry.as_mut_ptr(),
                buffer.as_mut_ptr().cast(),
                buffer.len(),
                &mut result,
            )
        };
        if code == libc::ERANGE && buffer.len() < 1024 * 1024 {
            buffer.resize(buffer.len() * 2, 0);
            continue;
        }
        if code != 0 || result.is_null() {
            return None;
        }
        let entry = unsafe { entry.assume_init() };
        if entry.pw_dir.is_null() {
            return None;
        }
        return unsafe { std::ffi::CStr::from_ptr(entry.pw_dir) }
            .to_str()
            .ok()
            .map(str::to_owned);
    }
}

pub async fn run_with_authorization(
    socket: &str,
    params: &str,
    auth: &Authorization,
) -> CommandResult {
    command_result(
        tokio::time::timeout(Duration::from_secs(2), attempt(socket, params, auth)).await,
    )
}

async fn attempt(
    socket: &str,
    params: &str,
    auth: &Authorization,
) -> Result<Vec<u8>, &'static str> {
    let params: Value = serde_json::from_str(params).map_err(|_| "invalid-request")?;
    static NEXT_ID: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let id = format!(
        "junction-{}-{}",
        std::process::id(),
        NEXT_ID.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    );
    let mut request = json!({"id":id,"method":"notification.create","params":params});
    if let Some(origin) = &auth.automation_origin {
        request["automation_origin"] = origin.clone();
    }
    let stream = UnixStream::connect(socket)
        .await
        .map_err(|_| "connect-failed")?;
    let mut stream = BufReader::new(stream);
    if let Some(password) = &auth.password {
        let reply = exchange(&mut stream, auth.wrap(format!("auth {password}"))).await?;
        if std::str::from_utf8(&reply).ok().map(str::trim) != Some("OK") {
            return Err("authorization-failed");
        }
    }
    let reply = exchange(&mut stream, auth.wrap(request.to_string())).await?;
    let response: Value = serde_json::from_slice(&reply).map_err(|_| "invalid-response")?;
    if response["id"] != request["id"] || response["ok"] != true || !response["result"].is_object()
    {
        return Err("notification-failed");
    }
    Ok(reply)
}

fn command_result(
    outcome: Result<Result<Vec<u8>, &'static str>, tokio::time::error::Elapsed>,
) -> CommandResult {
    match outcome {
        Ok(Ok(stdout)) => CommandResult {
            ok: true,
            outcome: "delivered",
            stdout,
        },
        Ok(Err(reason)) => CommandResult::failed(reason),
        Err(_) => CommandResult::failed("timed-out"),
    }
}
