//! A single-thread Tokio loop owns one workspace. Only bounded cmux CLI work is
//! asynchronous; sockets never spawn an additional resident helper process.
use crate::{
    args::Args,
    commands,
    framing::{Decoder, Protocol},
    process::probe_pid,
    runtime_state::{CommandKind, RuntimeState},
    storage::{private_directory, LedgerStore, WorkspaceLock},
};
use serde_json::Value;
use std::{
    collections::HashMap,
    fs, io,
    os::unix::fs::PermissionsExt,
    path::PathBuf,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    net::{UnixListener, UnixStream},
    sync::mpsc,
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
struct SocketFile(PathBuf);
impl Drop for SocketFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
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

pub async fn run(args: Args) -> io::Result<()> {
    let Some(_lock) = WorkspaceLock::acquire(&args.lock)? else {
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
    let _socket_file = SocketFile(args.listen.clone());
    fs::set_permissions(&args.listen, fs::Permissions::from_mode(0o600))?;
    let mut store = LedgerStore::new(&args.ledger);
    let mut state = RuntimeState::new(&args, store.read(), now_ms());
    let executable = commands::cmux_executable();
    let (events, mut incoming) = mpsc::channel::<Event>(64);
    let (completed, mut completion) = mpsc::channel(1);
    let mut active: Option<JoinHandle<()>> = None;
    let mut clients = HashMap::<String, Client>::new();
    let mut next_connection: u64 = 0;
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    let mut interrupt = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::interrupt())?;

    let mut shutdown_error = None;
    loop {
        let now = now_ms();
        state.tick(now, &probe_pid, &mut |ledger| store.write(ledger));
        state.collect_commands(now, &mut |ledger| store.write(ledger));
        if active.is_none() {
            if let Some(command) = state.next_command() {
                let file = executable.clone();
                let completed = completed.clone();
                active = Some(tokio::spawn(async move {
                    let result = commands::run(
                        &file,
                        &command.args,
                        command.kind == CommandKind::Description,
                    )
                    .await;
                    let _ = completed.send((command.kind, result)).await;
                }));
            }
        }
        if active.is_none() && state.should_stop(now) {
            break;
        }
        let wait = Duration::from_secs_f64(((state.next_deadline() - now).max(1.0)) / 1_000.0);
        tokio::select! {
            _ = term.recv() => break,
            _ = interrupt.recv() => break,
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
                    let response = state.message(protocol,&message,&token,now_ms(),&probe_pid,&mut |ledger| store.write(ledger));
                    if let Some(response) = response {
                        let mut bytes = serde_json::to_vec(&response).expect("serializable acknowledgement");
                        bytes.push(b'\n');
                        if let Some(client) = clients.get(&token) {
                            if client.output.send(Outgoing {bytes,presentation:protocol==Protocol::Presentation}).is_err() {
                                client.task.abort();
                                clients.remove(&token);
                                state.closed(&token,Some(protocol),now_ms(),&probe_pid,&mut |ledger| store.write(ledger));
                            }
                        }
                    }
                }
                Event::Acknowledged(token) => state.acknowledged(&token),
                Event::Closed(token,protocol) => {
                    if clients.remove(&token).is_some() {
                        state.closed(&token,protocol,now_ms(),&probe_pid,&mut |ledger| store.write(ledger));
                    }
                }
            },
            Some((kind,result)) = completion.recv() => {
                if let Some(task) = active.take() { let _ = task.await; }
                state.completed(kind,result,now_ms(),&mut |ledger| store.write(ledger));
            }
        }
    }
    drop(listener);
    for (_, client) in clients {
        client.task.abort();
    }
    state.shutdown(now_ms(), &mut |ledger| store.write(ledger));
    // Join the command already running; queued work receives no new OS effects.
    if let Some(task) = active {
        let _ = task.await;
        if let Ok((kind, result)) = completion.try_recv() {
            state.completed(kind, result, now_ms(), &mut |ledger| store.write(ledger));
        }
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
