//! Workspace actor, independent of transport. All committed state is serialized here.
use crate::{
    args::Args,
    commands::{self, CommandResult},
    description::DescriptionPublisher,
    framing::Protocol,
    lifecycle::{LifecycleCore, PersistFn, ProbeFn},
    presentation::PresentationCore,
};
use serde_json::{json, Value};
use std::collections::{HashSet, VecDeque};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CommandKind {
    Status,
    Description,
}
#[derive(Debug)]
pub struct PendingCommand {
    pub kind: CommandKind,
    pub args: Vec<String>,
}

pub struct RuntimeState {
    pub lifecycle: LifecycleCore,
    pub presentation: PresentationCore,
    pub description: DescriptionPublisher,
    target: Value,
    projection_revision: u64,
    maintenance_at: f64,
    delayed_maintenance: Vec<(f64, Protocol)>,
    pending_acks: HashSet<String>,
    commands: VecDeque<PendingCommand>,
    allow_stop: bool,
    stopping: bool,
    clear_attempts: usize,
    clear_retry_at: Option<f64>,
}

impl RuntimeState {
    pub fn new(args: &Args, ledger: Option<Value>, now: f64) -> Self {
        let target = args.target();
        Self {
            lifecycle: LifecycleCore::new(target.clone(), ledger, now),
            presentation: PresentationCore::new(target.clone()),
            description: DescriptionPublisher::new(
                args.description_reservation.clone(),
                &args.workspace,
            ),
            target,
            projection_revision: 0,
            maintenance_at: now + 30_000.0,
            delayed_maintenance: Vec::new(),
            pending_acks: HashSet::new(),
            commands: VecDeque::new(),
            allow_stop: false,
            stopping: false,
            clear_attempts: 0,
            clear_retry_at: None,
        }
    }

    fn projection_changed(&mut self) {
        let revision = self.presentation.projection_revision();
        if revision == self.projection_revision {
            return;
        }
        self.projection_revision = revision;
        if self
            .description
            .set_desired(&self.presentation.projection())
        {
            self.clear_attempts = 0;
            self.clear_retry_at = None;
            self.description.reconcile();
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
                self.projection_changed();
                if result["ok"] == true {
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
            self.presentation.maintain(now, probe);
            self.projection_changed();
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
                    self.presentation.maintain(now, probe);
                    self.projection_changed();
                }
            }
        }
        self.delayed_maintenance = remaining;
        if self.clear_retry_at.is_some_and(|deadline| now >= deadline) {
            self.clear_retry_at = None;
            if self.quiescent() && self.description.needs_clear_retry() {
                self.clear_attempts += 1;
                self.description.reconcile();
            }
        }
    }

    pub fn collect_commands(&mut self, now: f64, persist: &mut PersistFn<'_>) {
        if self.stopping {
            return;
        }
        if let Ok(Some(status)) = self.lifecycle.next_publication(now, persist) {
            self.commands.push_back(PendingCommand {
                kind: CommandKind::Status,
                args: commands::status_args(&self.target, &status),
            });
        }
        if self.lifecycle.take_final_clear_event() {
            self.allow_stop = true;
        }
        if let Some(args) = self.description.next_command() {
            self.commands.push_back(PendingCommand {
                kind: CommandKind::Description,
                args,
            });
        }
    }
    pub fn next_command(&mut self) -> Option<PendingCommand> {
        self.commands.pop_front()
    }
    pub fn has_queued_commands(&self) -> bool {
        !self.commands.is_empty()
    }

    pub fn completed(
        &mut self,
        kind: CommandKind,
        result: CommandResult,
        now: f64,
        persist: &mut PersistFn<'_>,
    ) {
        match kind {
            CommandKind::Status => {
                let _ = self
                    .lifecycle
                    .complete_publication(&result.status(), now, persist);
            }
            CommandKind::Description => self.description.complete(result.ok, &result.stdout),
        }
        if self.lifecycle.take_final_clear_event() {
            self.allow_stop = true;
        }
        if self.stopping {
            self.settle_stopped_description();
        }
    }

    fn quiescent(&self) -> bool {
        self.lifecycle.is_quiescent()
            && self.presentation.is_quiescent()
            && self.description.is_idle()
            && self.pending_acks.is_empty()
    }
    pub fn should_stop(&mut self, now: f64) -> bool {
        if self.stopping || !self.allow_stop || !self.quiescent() || self.has_queued_commands() {
            return false;
        }
        if !self.description.needs_clear_retry() {
            return true;
        }
        if self.clear_attempts == 0 {
            self.clear_attempts = 1;
        }
        if self.clear_attempts >= 3 {
            return true;
        }
        if self.clear_retry_at.is_none() {
            self.clear_retry_at = Some(
                now + if self.clear_attempts == 1 {
                    500.0
                } else {
                    1000.0
                },
            );
        }
        false
    }
    pub fn next_deadline(&self) -> f64 {
        let mut deadline = self.maintenance_at;
        for (time, _) in &self.delayed_maintenance {
            deadline = deadline.min(*time);
        }
        if let Some(time) = self.lifecycle.next_deadline() {
            deadline = deadline.min(time);
        }
        if let Some(time) = self.clear_retry_at {
            deadline = deadline.min(time);
        }
        deadline
    }
    fn settle_stopped_description(&mut self) {
        // JavaScript's serialized command tail resolves queued work as failed
        // after shutdown. Finish those phases locally without another process.
        // A command still running returns None and is completed by the runtime.
        while self.description.next_command().is_some() {
            self.description.complete(false, &[]);
        }
    }
    pub fn shutdown(&mut self, now: f64, persist: &mut PersistFn<'_>) {
        self.stopping = true;
        self.description.shutdown();
        while let Some(command) = self.commands.pop_front() {
            self.completed(
                command.kind,
                CommandResult {
                    ok: false,
                    outcome: "failed",
                    stdout: Vec::new(),
                },
                now,
                persist,
            );
        }
        self.settle_stopped_description();
    }
    pub fn diagnostics(&self) -> Value {
        json!({"lifecycle":self.lifecycle.diagnostics(),"presentation":self.presentation.diagnostics(),
               "description":self.description.diagnostics()})
    }
}
