//! Workspace actor, independent of transport. All committed state is serialized here.
use crate::{
    args::Args,
    commands::{self, CommandResult},
    framing::Protocol,
    lifecycle::{LifecycleCore, PersistFn, ProbeFn},
    presentation::PresentationCore,
    producer_status::ProducerStatus,
};
use serde_json::{json, Value};
use std::collections::{HashSet, VecDeque};

#[derive(Clone, Copy, PartialEq, Eq)]
enum CommandOwner {
    Lifecycle,
    Producer,
}

pub struct RuntimeCommand {
    pub args: Vec<String>,
    owner: CommandOwner,
}

pub struct CommandCompletion {
    owner: CommandOwner,
    result: CommandResult,
}

impl RuntimeCommand {
    pub fn complete(self, result: CommandResult) -> CommandCompletion {
        CommandCompletion {
            owner: self.owner,
            result,
        }
    }
}

pub struct RuntimeState {
    pub lifecycle: LifecycleCore,
    pub presentation: PresentationCore,
    target: Value,
    maintenance_at: f64,
    delayed_maintenance: Vec<(f64, Protocol)>,
    pending_acks: HashSet<String>,
    commands: VecDeque<Vec<String>>,
    producer_status: ProducerStatus,
    active: Option<CommandOwner>,
    last_owner: CommandOwner,
    command_now: f64,
    allow_stop: bool,
    stopping: bool,
}

impl RuntimeState {
    pub fn new(args: &Args, ledger: Option<Value>, now: f64) -> Self {
        let target = args.target();
        Self {
            lifecycle: LifecycleCore::new(target.clone(), ledger, now),
            presentation: PresentationCore::new(target.clone()),
            target,
            maintenance_at: now + 30_000.0,
            delayed_maintenance: Vec::new(),
            pending_acks: HashSet::new(),
            commands: VecDeque::new(),
            producer_status: ProducerStatus::default(),
            active: None,
            last_owner: CommandOwner::Producer,
            command_now: now,
            allow_stop: false,
            stopping: false,
        }
    }

    pub fn message(
        &mut self,
        protocol: Protocol,
        message: &Value,
        socket: &str,
        now: f64,
        probe: &ProbeFn<'_>,
        persist: &mut PersistFn<'_>,
    ) -> Option<Value> {
        if self.stopping {
            return None;
        }
        match protocol {
            Protocol::Lifecycle => {
                let result = if message["kind"] == "snapshot" {
                    self.lifecycle
                        .accept_snapshot(message, socket, now, probe, persist)
                } else {
                    self.lifecycle.goodbye(message, socket, now, persist)
                };
                let result = result.ok()?;
                if result["ok"] != true {
                    return None;
                }
                self.allow_stop = true;
                Some(crate::lifecycle_protocol::create_ack(
                    message,
                    &result["acceptedGeneration"],
                    &result["acceptedRevision"],
                ))
            }
            Protocol::Presentation => {
                self.pending_acks.insert(socket.to_string());
                let result = if message["kind"] == "snapshot" {
                    self.presentation
                        .accept_snapshot(message, socket, now, probe)
                } else {
                    self.presentation.goodbye(message, socket)
                };
                if result["ok"] == true {
                    self.producer_status
                        .reconcile(&self.presentation.blocks(), now);
                    self.allow_stop = true;
                    Some(crate::presentation_protocol::ack(
                        message,
                        result["acceptedGeneration"].as_u64().unwrap(),
                    ))
                } else {
                    Some(crate::presentation_protocol::rejection(
                        message,
                        result["reason"].as_str().unwrap_or("fenced"),
                    ))
                }
            }
        }
    }

    pub fn acknowledged(&mut self, socket: &str) {
        self.pending_acks.remove(socket);
    }

    pub fn closed(
        &mut self,
        socket: &str,
        protocol: Option<Protocol>,
        now: f64,
        probe: &ProbeFn<'_>,
        persist: &mut PersistFn<'_>,
    ) {
        self.pending_acks.remove(socket);
        if self.stopping {
            return;
        }
        match protocol {
            Some(Protocol::Lifecycle) => {
                let _ = self
                    .lifecycle
                    .connection_closed(socket, now, probe, persist);
                self.delayed_maintenance
                    .push((now + 5_000.0, Protocol::Lifecycle));
            }
            Some(Protocol::Presentation) => {
                if self.presentation.connection_closed(socket, now)["changed"] == true {
                    self.delayed_maintenance
                        .push((now + 5_000.0, Protocol::Presentation));
                }
            }
            None => {}
        }
    }

    pub fn tick(&mut self, now: f64, probe: &ProbeFn<'_>, persist: &mut PersistFn<'_>) {
        if self.stopping {
            return;
        }
        if now >= self.maintenance_at {
            self.maintenance_at = now + 30_000.0;
            if self.presentation.maintain(now, probe)["changed"] == true {
                self.producer_status
                    .reconcile(&self.presentation.blocks(), now);
            }
            if self.lifecycle.maintain(now, probe, persist).is_ok() {
                self.lifecycle.request_reconcile();
            }
        }
        let mut remaining = Vec::new();
        for (deadline, protocol) in std::mem::take(&mut self.delayed_maintenance) {
            if now < deadline {
                remaining.push((deadline, protocol));
                continue;
            }
            match protocol {
                Protocol::Lifecycle => {
                    let _ = self.lifecycle.maintain(now, probe, persist);
                }
                Protocol::Presentation => {
                    if self.presentation.maintain(now, probe)["changed"] == true {
                        self.producer_status
                            .reconcile(&self.presentation.blocks(), now);
                    }
                }
            }
        }
        self.delayed_maintenance = remaining;
    }

    pub fn collect_commands(&mut self, now: f64, persist: &mut PersistFn<'_>) {
        if self.stopping {
            return;
        }
        self.command_now = now;
        if let Ok(Some(status)) = self.lifecycle.next_publication(now, persist) {
            self.commands
                .push_back(commands::status_args(&self.target, &status));
        }
        if self.lifecycle.take_final_clear_event() {
            self.allow_stop = true;
        }
    }
    pub fn next_command(&mut self) -> Option<RuntimeCommand> {
        if self.stopping || self.active.is_some() {
            return None;
        }
        // Producer commands are constructed only at dispatch, never queued with
        // obsolete content. Alternate owners when both have work ready.
        if matches!(self.last_owner, CommandOwner::Lifecycle) || self.commands.is_empty() {
            if let Some(command) = self
                .producer_status
                .next_command(&self.target, self.command_now)
            {
                self.active = Some(CommandOwner::Producer);
                self.last_owner = CommandOwner::Producer;
                return Some(RuntimeCommand {
                    args: command,
                    owner: CommandOwner::Producer,
                });
            }
        }
        let command = self.commands.pop_front()?;
        self.active = Some(CommandOwner::Lifecycle);
        self.last_owner = CommandOwner::Lifecycle;
        Some(RuntimeCommand {
            args: command,
            owner: CommandOwner::Lifecycle,
        })
    }
    pub fn has_queued_commands(&self) -> bool {
        !self.commands.is_empty()
    }

    pub fn completed(
        &mut self,
        completion: CommandCompletion,
        now: f64,
        persist: &mut PersistFn<'_>,
    ) {
        if self.active != Some(completion.owner) {
            return;
        }
        let result = completion.result;
        match self.active.take() {
            Some(CommandOwner::Lifecycle) => {
                let _ = self
                    .lifecycle
                    .complete_publication(&result.status(), now, persist);
                if self.lifecycle.take_final_clear_event() {
                    self.allow_stop = true;
                }
            }
            Some(CommandOwner::Producer) => self.producer_status.completed(&result, now),
            None => {}
        }
    }

    pub fn should_stop(&self) -> bool {
        // Remaining producer keys are cleared by the runtime's bounded cleanup,
        // not live retries that could prevent ownerless shutdown forever.
        !self.stopping
            && self.allow_stop
            && self.lifecycle.is_quiescent()
            && self.presentation.is_quiescent()
            && self.pending_acks.is_empty()
            && !self.has_queued_commands()
            && self.active.is_none()
    }
    pub fn next_deadline(&self) -> f64 {
        let mut deadline = self.maintenance_at;
        for (time, _) in &self.delayed_maintenance {
            deadline = deadline.min(*time);
        }
        if let Some(time) = self.lifecycle.next_deadline() {
            deadline = deadline.min(time);
        }
        if self.active.is_none() {
            if let Some(time) = self.producer_status.next_deadline() {
                deadline = deadline.min(time);
            }
        }
        deadline
    }
    pub fn shutdown(&mut self, now: f64, persist: &mut PersistFn<'_>) {
        self.stopping = true;
        self.pending_acks.clear();
        self.presentation.shutdown();
        self.producer_status
            .reconcile(&self.presentation.blocks(), now);
        while self.commands.pop_front().is_some() {
            // A queued lifecycle write never ran. Do not consume the active
            // producer's completion or record an unexecuted lifecycle write.
            let _ = self.lifecycle.complete_publication(
                &json!({"ok":false,"outcome":"failed"}),
                now,
                persist,
            );
        }
    }
    pub fn cleanup_commands(&self) -> Vec<Vec<String>> {
        self.producer_status.cleanup_commands(&self.target)
    }
    pub fn diagnostics(&self) -> Value {
        json!({"lifecycle":self.lifecycle.diagnostics(),"presentation":self.presentation.diagnostics()})
    }
}
