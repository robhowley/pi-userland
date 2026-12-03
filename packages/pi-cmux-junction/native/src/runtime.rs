//! One serialized state owner serves a workspace. Durable state operations run
//! off the Tokio thread so sockets, command deadlines and signals remain runnable.
use crate::{
    args::Args,
    commands,
    framing::{Decoder, Protocol},
    process::probe_pid,
    runtime_state::RuntimeState,
    storage::{private_directory, LedgerStore, WorkspaceLock},
};
use serde_json::Value;
use std::{
    collections::HashMap,
    fs, io,
    os::unix::fs::PermissionsExt,
    path::PathBuf,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    net::{UnixListener, UnixStream},
    sync::{mpsc, watch},
    task::JoinHandle,
};

pub fn now_ms() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs_f64()
        * 1_000.0
}

enum Event {
    Message(String, Protocol, Value),
    Acknowledged(String),
    Closed(String, Option<Protocol>),
}
struct Outgoing {
    bytes: Vec<u8>,
    presentation: bool,
}
struct Client {
    output: mpsc::UnboundedSender<Outgoing>,
    task: JoinHandle<()>,
}
// Keep cleanup and the lock inseparable, including while a blocking write owns
// them. Drop attempts unlink before its lock field is dropped.
struct SocketFile {
    path: PathBuf,
    _lock: WorkspaceLock,
}
impl Drop for SocketFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

async fn connection(
    stream: UnixStream,
    token: String,
    target: Value,
    events: mpsc::Sender<Event>,
    output: mpsc::UnboundedReceiver<Outgoing>,
) {
    let (reader, writer) = stream.into_split();
    connection_io(reader, writer, token, target, events, output).await;
}

// Keep the production socket loop testable with Tokio's in-memory byte stream
// on hosts that prohibit creating Unix sockets.
async fn connection_io<R: AsyncRead + Unpin, W: AsyncWrite + Unpin>(
    mut reader: R,
    mut writer: W,
    token: String,
    target: Value,
    events: mpsc::Sender<Event>,
    mut output: mpsc::UnboundedReceiver<Outgoing>,
) {
    let mut decoder = Decoder::new(target);
    let mut buffer = [0u8; 8_192];
    loop {
        tokio::select! {
            // Drain queued replies before reading another chunk. The actor must
            // accept pipelined lifecycle frames even if one chunk needs >8 ACKs.
            biased;
            outgoing = output.recv() => {
                let Some(outgoing) = outgoing else { break; };
                if writer.write_all(&outgoing.bytes).await.is_err() { break; }
                if outgoing.presentation {
                    decoder.acknowledged();
                    if events.send(Event::Acknowledged(token.clone())).await.is_err() { break; }
                }
            }
            read = reader.read(&mut buffer) => {
                let Ok(count) = read else { break; };
                if count == 0 { break; }
                for frame in decoder.feed(&buffer[..count]) {
                    if events.send(Event::Message(token.clone(),frame.protocol,frame.message)).await.is_err() { return; }
                }
                if decoder.closed() { break; }
            }
        }
    }
    let _ = events.send(Event::Closed(token, decoder.protocol())).await;
}

// Move state, writer and socket ownership together. Await every operation before
// issuing another; cancellation cannot unlink or unlock while a write survives.
struct StateStore<P> {
    owned: Option<(RuntimeState, P, SocketFile)>,
}
impl<P: FnMut(&Value) -> Result<(), String> + Send + 'static> StateStore<P> {
    fn state(&mut self) -> &mut RuntimeState {
        &mut self.owned.as_mut().expect("state operation finished").0
    }

    async fn apply<R: Send + 'static>(
        &mut self,
        operation: impl FnOnce(&mut RuntimeState, &mut P) -> R + Send + 'static,
    ) -> R {
        let (mut state, mut persist, socket) =
            self.owned.take().expect("one state operation at a time");
        let (owned, result) = tokio::task::spawn_blocking(move || {
            let result = operation(&mut state, &mut persist);
            ((state, persist, socket), result)
        })
        .await
        .expect("state operation panicked");
        self.owned = Some(owned);
        result
    }
}

pub async fn run(args: Args) -> io::Result<()> {
    let Some(lock) = WorkspaceLock::acquire(&args.lock)? else {
        return Ok(());
    };
    if let Some(directory) = args.listen.parent() {
        private_directory(directory)?;
    }
    match fs::remove_file(&args.listen) {
        Ok(()) => {}
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => return Err(e),
    }
    let listener = UnixListener::bind(&args.listen)?;
    let socket_file = SocketFile {
        path: args.listen.clone(),
        _lock: lock,
    };
    fs::set_permissions(&args.listen, fs::Permissions::from_mode(0o600))?;
    let mut store = LedgerStore::new(&args.ledger);
    let state = StateStore {
        owned: Some((
            RuntimeState::new(&args, store.read(), now_ms()),
            move |ledger: &Value| store.write(ledger),
            socket_file,
        )),
    };
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    let mut interrupt = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::interrupt())?;
    let (shutdown, stopping) = watch::channel(false);
    let coordinator = coordinate(
        &args,
        listener,
        state,
        commands::cmux_executable(),
        stopping,
    );
    tokio::pin!(coordinator);
    tokio::select! {
        result = &mut coordinator => result,
        _ = async { tokio::select! { _ = term.recv() => {}, _ = interrupt.recv() => {} } } => {
            // Do not cancel an in-flight durable operation or release the lock
            // while it still owns state. A stuck filesystem can delay exit, but
            // not signal intake or the running command's timeout/kill path.
            let _ = shutdown.send(true);
            coordinator.await
        }
    }
}

async fn coordinate<P: FnMut(&Value) -> Result<(), String> + Send + 'static>(
    args: &Args,
    listener: UnixListener,
    mut state: StateStore<P>,
    executable: String,
    mut stopping: watch::Receiver<bool>,
) -> io::Result<()> {
    let (events, mut incoming) = mpsc::channel::<Event>(64);
    let (completed, mut completion) = mpsc::channel(1);
    let mut active: Option<JoinHandle<()>> = None;
    let mut clients = HashMap::<String, Client>::new();
    let mut next_connection: u64 = 0;
    let mut shutdown_error = None;
    loop {
        if *stopping.borrow() {
            break;
        }
        state
            .apply(|state, persist| {
                let now = now_ms();
                state.tick(now, &probe_pid, persist);
                state.collect_commands(now, persist);
            })
            .await;
        if *stopping.borrow() {
            break;
        }
        let now = now_ms();
        if active.is_none() && state.state().should_stop() {
            break;
        }
        if active.is_none() {
            if let Some(command) = state.state().next_command() {
                let file = executable.clone();
                let completed = completed.clone();
                active = Some(tokio::spawn(async move {
                    let result = commands::run(&file, &command.args).await;
                    let _ = completed.send(command.complete(result)).await;
                }));
            }
        }
        let wait =
            Duration::from_secs_f64(((state.state().next_deadline() - now).max(1.0)) / 1_000.0);
        tokio::select! {
            _ = stopping.changed() => break,
            _ = tokio::time::sleep(wait) => {},
            connection_result = listener.accept() => {
                let (stream,_) = match connection_result {
                    Ok(pair) => pair,
                    Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                    Err(error) => { shutdown_error = Some(error); break; }
                };
                next_connection += 1;
                let token = format!("{}-{next_connection}",std::process::id());
                let (output,receiver) = mpsc::unbounded_channel();
                let task = tokio::spawn(connection(stream,token.clone(),args.target(),events.clone(),receiver));
                clients.insert(token,Client {output,task});
            }
            Some(event) = incoming.recv() => match event {
                Event::Message(token,protocol,message) => {
                    if !clients.contains_key(&token) { continue; }
                    let socket = token.clone();
                    let response = state.apply(move |state, persist| {
                        state.message(protocol,&message,&socket,now_ms(),&probe_pid,persist)
                    }).await;
                    if let Some(response) = response {
                        let mut bytes = serde_json::to_vec(&response).expect("serializable acknowledgement");
                        bytes.push(b'\n');
                        if let Some(client) = clients.get(&token) {
                            if client.output.send(Outgoing {bytes,presentation:protocol==Protocol::Presentation}).is_err() {
                                client.task.abort();
                                clients.remove(&token);
                                state.apply(move |state, persist| {
                                    state.closed(&token,Some(protocol),now_ms(),&probe_pid,persist);
                                }).await;
                            }
                        }
                    }
                }
                Event::Acknowledged(token) => state.state().acknowledged(&token),
                Event::Closed(token,protocol) => {
                    if clients.remove(&token).is_some() {
                        state.apply(move |state, persist| {
                            state.closed(&token,protocol,now_ms(),&probe_pid,persist);
                        }).await;
                    }
                }
            },
            Some(result) = completion.recv() => {
                if let Some(task) = active.take() { let _ = task.await; }
                state.apply(move |state, persist| state.completed(result,now_ms(),persist)).await;
            }
        }
    }
    // Five seconds total for joining the active command and best-effort
    // producer cleanup. Each command keeps the runner's full two-second bound.
    let cleanup_until = Instant::now() + Duration::from_secs(5);
    drop(listener);
    for (_, client) in clients {
        client.task.abort();
    }
    state
        .apply(|state, persist| state.shutdown(now_ms(), persist))
        .await;
    // Join the command already running; queued work receives no new OS effects.
    if let Some(task) = active {
        let _ = task.await;
        if let Ok(result) = completion.try_recv() {
            state
                .apply(move |state, persist| state.completed(result, now_ms(), persist))
                .await;
        }
    }
    for command in state.state().cleanup_commands() {
        if cleanup_until.saturating_duration_since(Instant::now()) < Duration::from_millis(2_100) {
            break;
        }
        let _ = commands::run(&executable, &command).await;
    }
    match shutdown_error {
        Some(error) => Err(error),
        None => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tokio::io::{AsyncBufReadExt, BufReader};

    fn fixtures() -> Value {
        serde_json::from_str(include_str!(
            "../../extensions/cmux-junction/wire-fixtures/v1.json"
        ))
        .unwrap()
    }

    fn fixture_args() -> Args {
        let target = fixtures()["target"].clone();
        Args {
            lock: "/unused/lock".into(),
            listen: "/unused/socket".into(),
            ledger: "/unused/ledger".into(),
            cmux_socket: target["socketPath"].as_str().unwrap().into(),
            workspace: target["workspaceId"].as_str().unwrap().into(),
        }
    }

    fn fixture_socket(name: &str) -> SocketFile {
        let directory =
            std::env::temp_dir().join(format!("junction-{name}-{}", std::process::id()));
        SocketFile {
            path: directory.join("socket"),
            _lock: WorkspaceLock::acquire(&directory.join("lock"))
                .unwrap()
                .unwrap(),
        }
    }

    fn wire_line(value: &Value) -> Vec<u8> {
        let mut bytes = serde_json::to_vec(value).unwrap();
        bytes.push(b'\n');
        bytes
    }

    #[tokio::test(flavor = "current_thread")]
    async fn held_persistence_keeps_command_timeout_and_transport_runnable_without_early_ack() {
        use std::sync::{mpsc as blocking, Arc, Mutex};
        use tokio::sync::oneshot;

        let args = fixture_args();
        let now = fixtures()["valid"][0]["message"]["sentAt"]
            .as_f64()
            .unwrap();
        let (held, entered) = oneshot::channel();
        let (release, resume) = blocking::channel();
        let committed = Arc::new(Mutex::new(Vec::<Value>::new()));
        let writes = committed.clone();
        let mut held = Some(held);
        let mut owner = StateStore {
            owned: Some((
                RuntimeState::new(&args, None, now),
                move |ledger: &Value| {
                    if let Some(held) = held.take() {
                        held.send(()).unwrap();
                        // A watchdog bounds failures even if apply regresses to a
                        // blocking call on this current-thread executor.
                        resume
                            .recv_timeout(Duration::from_secs(8))
                            .expect("release held write");
                    }
                    writes.lock().unwrap().push(ledger.clone());
                    Ok(())
                },
                fixture_socket("held-persistence"),
            )),
        };

        let command_args = vec!["30".into()];
        let command = commands::run("/bin/sleep", &command_args);
        tokio::pin!(command);
        // Poll the real runner through spawn and into its timed wait before
        // allowing persistence to start. No timing sleep or fake command timer.
        tokio::select! {
            biased;
            _ = &mut command => panic!("command must be active"),
            _ = std::future::ready(()) => {},
        }

        let (client, server) = tokio::io::duplex(32 * 1024);
        let (reader, writer) = tokio::io::split(server);
        let (events, mut incoming) = mpsc::channel(64);
        let (output, outgoing) = mpsc::unbounded_channel();
        let socket = tokio::spawn(connection_io(
            reader,
            writer,
            "owner".into(),
            args.target(),
            events,
            outgoing,
        ));
        let actor = tokio::spawn(async move {
            for _ in 0..2 {
                let Some(Event::Message(token, protocol, message)) = incoming.recv().await else {
                    panic!("expected lifecycle message");
                };
                let ack = owner
                    .apply(move |state, persist| {
                        state.message(
                            protocol,
                            &message,
                            &token,
                            now,
                            &|_, _| crate::process::Probe::Match,
                            persist,
                        )
                    })
                    .await
                    .expect("durable acceptance");
                output
                    .send(Outgoing {
                        bytes: wire_line(&ack),
                        presentation: false,
                    })
                    .unwrap();
            }
            owner.state().lifecycle.ledger().clone()
        });
        let (reader, mut writer) = tokio::io::split(client);
        let mut reader = BufReader::new(reader);
        let mut snapshot = fixtures()["valid"][0]["message"].clone();
        writer.write_all(&wire_line(&snapshot)).await.unwrap();
        entered.await.unwrap();
        snapshot["ownerGeneration"] = json!(1);
        snapshot["revision"] = json!(1);
        writer.write_all(&wire_line(&snapshot)).await.unwrap();

        // A second production transport task must read and write while the
        // first message owns the state/store, not merely buffer bytes in the OS.
        let (mut peer, server) = tokio::io::duplex(8 * 1024);
        let (reader2, writer2) = tokio::io::split(server);
        let (events2, mut incoming2) = mpsc::channel(1);
        let (output2, outgoing2) = mpsc::unbounded_channel();
        let socket2 = tokio::spawn(connection_io(
            reader2,
            writer2,
            "independent".into(),
            args.target(),
            events2,
            outgoing2,
        ));
        peer.write_all(&wire_line(&snapshot)).await.unwrap();
        assert!(matches!(
            tokio::time::timeout(Duration::from_secs(1), incoming2.recv())
                .await
                .unwrap(),
            Some(Event::Message(_, Protocol::Lifecycle, _))
        ));
        output2
            .send(Outgoing {
                bytes: b"progress\n".to_vec(),
                presentation: false,
            })
            .unwrap();
        let mut progress = [0; 9];
        tokio::time::timeout(Duration::from_secs(1), peer.read_exact(&mut progress))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(&progress, b"progress\n");

        let result = tokio::time::timeout(Duration::from_secs(4), &mut command)
            .await
            .expect("command timeout must run during held persistence");
        assert_eq!(result.outcome, "timed-out"); // run has killed and reaped the child.
        assert!(!result.ok);
        assert!(!actor.is_finished());
        assert!(committed.lock().unwrap().is_empty());
        let mut line = String::new();
        tokio::select! {
            biased;
            _ = reader.read_line(&mut line) => panic!("ACK preceded durable commit"),
            _ = std::future::ready(()) => {},
        }
        release.send(()).unwrap();
        for revision in 0..2 {
            line.clear();
            tokio::time::timeout(Duration::from_secs(2), reader.read_line(&mut line))
                .await
                .unwrap()
                .unwrap();
            let ack: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(ack["acceptedGeneration"], 1);
            assert_eq!(ack["acceptedRevision"], revision);
        }
        let ledger = actor.await.unwrap();
        assert_eq!(ledger["owners"][0]["acceptedRevision"], 1);
        let revisions: Vec<Value> = committed
            .lock()
            .unwrap()
            .iter()
            .map(|ledger| ledger["owners"][0]["acceptedRevision"].clone())
            .collect();
        assert_eq!(revisions, vec![json!(0), json!(1)]);
        socket.abort();
        socket2.abort();
    }

    #[tokio::test(flavor = "current_thread")]
    async fn offloaded_write_failure_returns_state_without_commit_or_ack_and_can_retry() {
        let args = fixture_args();
        let message = fixtures()["valid"][0]["message"].clone();
        let now = message["sentAt"].as_f64().unwrap();
        let mut fail = true;
        let mut owner = StateStore {
            owned: Some((
                RuntimeState::new(&args, None, now),
                move |_: &Value| {
                    if std::mem::take(&mut fail) {
                        Err("disk full".into())
                    } else {
                        Ok(())
                    }
                },
                fixture_socket("write-retry"),
            )),
        };
        for expected in [None, Some(json!(1))] {
            let message = message.clone();
            let ack = owner
                .apply(move |state, persist| {
                    state.message(
                        Protocol::Lifecycle,
                        &message,
                        "owner",
                        now,
                        &|_, _| crate::process::Probe::Match,
                        persist,
                    )
                })
                .await;
            assert_eq!(ack.map(|ack| ack["acceptedGeneration"].clone()), expected);
            assert_eq!(
                owner.state().lifecycle.ledger()["owners"]
                    .as_array()
                    .unwrap()
                    .len(),
                usize::from(expected.is_some())
            );
        }
    }

    #[tokio::test(flavor = "current_thread")]
    async fn shutdown_waits_for_held_write_then_discards_later_messages() {
        use std::sync::{mpsc as blocking, Arc, Mutex};
        use tokio::sync::oneshot;
        let path = PathBuf::from("target").join(format!(
            "junction-held-shutdown-{}.sock",
            std::process::id()
        ));
        let listener = match UnixListener::bind(&path) {
            Ok(listener) => listener,
            Err(error) if error.kind() == io::ErrorKind::PermissionDenied => {
                eprintln!("SKIP real Unix shutdown test: {error}");
                return;
            }
            Err(error) => panic!("bind shutdown test: {error}"),
        };
        let lock_path = std::env::temp_dir().join(format!(
            "junction-held-shutdown-{}/lock",
            std::process::id()
        ));
        let socket_file = SocketFile {
            path: path.clone(),
            _lock: WorkspaceLock::acquire(&lock_path).unwrap().unwrap(),
        };
        let args = fixture_args();
        let mut message = fixtures()["valid"][0]["message"].clone();
        let now = now_ms();
        message["pid"] = json!(std::process::id());
        message["processStartedAt"] =
            json!(crate::process::process_start_ms(std::process::id() as i32).unwrap());
        message["sentAt"] = json!(now);
        message["transitionAt"] = json!(now);
        let (held, entered) = oneshot::channel();
        let (release, resume) = blocking::channel();
        let writes = Arc::new(Mutex::new(Vec::new()));
        let committed = writes.clone();
        let mut held = Some(held);
        let owner = StateStore {
            owned: Some((
                RuntimeState::new(&args, None, now),
                move |ledger: &Value| {
                    if let Some(held) = held.take() {
                        held.send(()).unwrap();
                        resume
                            .recv_timeout(Duration::from_secs(8))
                            .expect("release shutdown write");
                    }
                    committed.lock().unwrap().push(ledger.clone());
                    Ok(())
                },
                socket_file,
            )),
        };
        let (shutdown, stopping) = watch::channel(false);
        let coordinator = tokio::spawn(async move {
            // This must never spawn: shutdown arrives during snapshot persistence.
            coordinate(&args, listener, owner, "/no/such/command".into(), stopping).await
        });
        let mut client = UnixStream::connect(&path).await.unwrap();
        client.write_all(&wire_line(&message)).await.unwrap();
        entered.await.unwrap();
        message["ownerGeneration"] = json!(1);
        message["revision"] = json!(1);
        client.write_all(&wire_line(&message)).await.unwrap();
        shutdown.send(true).unwrap();
        assert!(
            !coordinator.is_finished(),
            "cannot drop an in-flight durable operation"
        );
        assert!(writes.lock().unwrap().is_empty());
        assert!(WorkspaceLock::acquire(&lock_path).unwrap().is_none());
        assert!(path.exists());
        release.send(()).unwrap();
        tokio::time::timeout(Duration::from_secs(2), coordinator)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let replacement = WorkspaceLock::acquire(&lock_path).unwrap().unwrap();
        assert!(
            !path.exists(),
            "normal shutdown must unlink before unlocking"
        );
        let writes = writes.lock().unwrap();
        assert_eq!(writes.len(), 1);
        assert_eq!(writes[0]["owners"][0]["acceptedRevision"], 0);
        assert!(writes[0]["applied"]["state"].is_null());
        drop(replacement);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn panicking_state_operation_cleans_up_its_socket_and_lock() {
        let args = fixture_args();
        let socket = fixture_socket("panicking-operation");
        let path = socket.path.clone();
        let lock_path = path.parent().unwrap().join("lock");
        let listener = UnixListener::bind(&path).unwrap();
        let mut owner = StateStore {
            owned: Some((
                RuntimeState::new(&args, None, now_ms()),
                |_: &Value| -> Result<(), String> { panic!("persistence panic") },
                socket,
            )),
        };
        let operation =
            tokio::spawn(async move { owner.apply(|_, persist| persist(&json!({}))).await });
        assert!(operation.await.unwrap_err().is_panic());
        let replacement = WorkspaceLock::acquire(&lock_path).unwrap().unwrap();
        assert!(
            !path.exists(),
            "panic must unlink before releasing the lock"
        );
        drop(listener);
        let replacement_listener = UnixListener::bind(&path).unwrap();
        drop(replacement_listener);
        fs::remove_file(&path).unwrap();
        drop(replacement);
        fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[tokio::test(flavor = "current_thread")]
    async fn cancelled_coordinator_holds_workspace_lock_until_blocking_write_finishes() {
        use std::sync::mpsc as blocking;
        use tokio::sync::oneshot;

        let directory = PathBuf::from("target")
            .join(format!("junction-cancelled-write-{}", std::process::id()));
        let mut args = fixture_args();
        args.lock = directory.join("lock");
        args.listen = directory.join("socket");
        args.ledger = directory.join("ledger");
        let lock = WorkspaceLock::acquire(&args.lock).unwrap().unwrap();
        let listener = UnixListener::bind(&args.listen).unwrap();
        let socket_file = SocketFile {
            path: args.listen.clone(),
            _lock: lock,
        };
        let mut message = fixtures()["valid"][0]["message"].clone();
        let now = now_ms();
        message["pid"] = json!(std::process::id());
        message["processStartedAt"] =
            json!(crate::process::process_start_ms(std::process::id() as i32).unwrap());
        message["sentAt"] = json!(now);
        message["transitionAt"] = json!(now);
        let (held, entered) = oneshot::channel();
        let (release, resume) = blocking::channel();
        let mut held = Some(held);
        let mut ledger = LedgerStore::new(&args.ledger);
        let owner = StateStore {
            owned: Some((
                RuntimeState::new(&args, None, now),
                move |value: &Value| {
                    if let Some(held) = held.take() {
                        held.send(()).unwrap();
                        resume
                            .recv_timeout(Duration::from_secs(8))
                            .expect("release cancelled coordinator write");
                    }
                    ledger.write(value)
                },
                socket_file,
            )),
        };
        let (_shutdown, stopping) = watch::channel(false);
        let coordination_args = args.clone();
        let coordinator = tokio::spawn(async move {
            coordinate(
                &coordination_args,
                listener,
                owner,
                "/no/such/command".into(),
                stopping,
            )
            .await
        });
        let mut client = UnixStream::connect(&args.listen).await.unwrap();
        client.write_all(&wire_line(&message)).await.unwrap();
        tokio::time::timeout(Duration::from_secs(2), entered)
            .await
            .unwrap()
            .unwrap();
        assert!(WorkspaceLock::acquire(&args.lock).unwrap().is_none());
        coordinator.abort();
        assert!(coordinator.await.unwrap_err().is_cancelled());
        assert!(
            WorkspaceLock::acquire(&args.lock).unwrap().is_none(),
            "cancelled coordinator released lock before its write finished"
        );
        assert!(!args.ledger.exists(), "write must still be held");
        assert!(args.listen.exists(), "held write must still own its socket");
        release.send(()).unwrap();
        // Acquiring the real lock also synchronizes with completion of the
        // blocking operation, not just the writer returning before lock drop.
        let replacement = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if let Some(lock) = WorkspaceLock::acquire(&args.lock).unwrap() {
                    break lock;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("lock must be released after cancelled write completes");
        assert!(
            !args.listen.exists(),
            "socket must already be unlinked when the replacement acquires the lock"
        );
        let replacement_listener = UnixListener::bind(&args.listen).unwrap();
        let ledger = LedgerStore::new(&args.ledger).read().unwrap();
        assert_eq!(ledger["owners"][0]["acceptedRevision"], 0);
        assert!(WorkspaceLock::acquire(&args.lock).unwrap().is_none());
        drop(client);
        assert!(args.listen.exists(), "replacement socket must survive");
        drop(replacement_listener);
        fs::remove_file(&args.listen).unwrap();
        drop(replacement);
        fs::remove_dir_all(directory).unwrap();
    }

    #[tokio::test(flavor = "current_thread")]
    async fn production_io_loop_delivers_all_twenty_four_pipelined_acknowledgements() {
        tokio::time::timeout(Duration::from_secs(2), async {
            let fixtures = fixtures();
            let (client, server) = tokio::io::duplex(32 * 1024);
            let (reader, writer) = tokio::io::split(server);
            let (events, mut incoming) = mpsc::channel(64);
            let (output, outgoing) = mpsc::unbounded_channel();
            let server_task = tokio::spawn(connection_io(
                reader,
                writer,
                "socket-a".into(),
                fixtures["target"].clone(),
                events,
                outgoing,
            ));
            let actor_task = tokio::spawn(async move {
                let mut revisions = Vec::new();
                while let Some(event) = incoming.recv().await {
                    match event {
                        Event::Message(_, Protocol::Lifecycle, message) => {
                            revisions.push(message["revision"].as_u64().unwrap());
                            let ack = crate::lifecycle_protocol::create_ack(
                                &message,
                                &json!(1),
                                &message["revision"],
                            );
                            let mut bytes = serde_json::to_vec(&ack).unwrap();
                            bytes.push(b'\n');
                            assert!(output
                                .send(Outgoing {
                                    bytes,
                                    presentation: false
                                })
                                .is_ok());
                        }
                        Event::Closed(_, Some(Protocol::Lifecycle)) => break,
                        _ => panic!("unexpected connection event"),
                    }
                }
                revisions
            });
            let (client_reader, mut client_writer) = tokio::io::split(client);
            let mut client_reader = BufReader::new(client_reader);
            let mut burst = Vec::new();
            for revision in 0..24 {
                let mut message = fixtures["valid"][0]["message"].clone();
                message["revision"] = json!(revision);
                burst.extend(serde_json::to_vec(&message).unwrap());
                burst.push(b'\n');
            }
            client_writer.write_all(&burst).await.unwrap();
            for revision in 0..24 {
                let mut line = String::new();
                assert!(client_reader.read_line(&mut line).await.unwrap() > 0);
                let response: Value = serde_json::from_str(&line).unwrap();
                assert_eq!(response["acceptedRevision"], revision);
            }
            drop(client_writer);
            drop(client_reader);
            server_task.await.unwrap();
            assert_eq!(actor_task.await.unwrap(), (0..24).collect::<Vec<_>>());
        })
        .await
        .expect("pipelined ACKs must finish without a full reply-queue deadlock");
    }

    #[tokio::test(flavor = "current_thread")]
    async fn production_io_loop_closes_before_a_frame_after_three_malformed_lines() {
        tokio::time::timeout(Duration::from_secs(2), async {
            let fixtures = fixtures();
            let (mut client, server) = tokio::io::duplex(8 * 1024);
            let (reader, writer) = tokio::io::split(server);
            let (events, mut incoming) = mpsc::channel(64);
            let (_output, outgoing) = mpsc::unbounded_channel();
            let task = tokio::spawn(connection_io(
                reader,
                writer,
                "socket-a".into(),
                fixtures["target"].clone(),
                events,
                outgoing,
            ));
            let mut burst = b"invalid\ninvalid\ninvalid\n".to_vec();
            burst.extend(serde_json::to_vec(&fixtures["valid"][0]["message"]).unwrap());
            burst.push(b'\n');
            client.write_all(&burst).await.unwrap();
            assert!(matches!(
                incoming.recv().await,
                Some(Event::Closed(_, None))
            ));
            assert!(incoming.recv().await.is_none());
            assert_eq!(client.read(&mut [0u8; 1]).await.unwrap(), 0);
            task.await.unwrap();
        })
        .await
        .expect("malformed connection must close promptly");
    }
}
