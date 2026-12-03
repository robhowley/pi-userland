//! Workspace actor, independent of transport. All committed state is serialized here.
use crate::{
    args::Args,
    commands::{self, CommandResult},
    framing::Protocol,
    lifecycle::{LifecycleCore, PersistFn, ProbeFn},
    presentation::PresentationCore,
};
use serde_json::{json, Value};
use std::collections::{HashSet, VecDeque};

pub struct RuntimeState {
    pub lifecycle: LifecycleCore,
    pub presentation: PresentationCore,
    target: Value,
    maintenance_at: f64,
    delayed_maintenance: Vec<(f64, Protocol)>,
    pending_acks: HashSet<String>,
    commands: VecDeque<Vec<String>>,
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
                }
            }
        }
        self.delayed_maintenance = remaining;
    }

    pub fn collect_commands(&mut self, now: f64, persist: &mut PersistFn<'_>) {
        if self.stopping {
            return;
        }
        if let Ok(Some(status)) = self.lifecycle.next_publication(now, persist) {
            self.commands
                .push_back(commands::status_args(&self.target, &status));
        }
        if self.lifecycle.take_final_clear_event() {
            self.allow_stop = true;
        }
    }
    pub fn next_command(&mut self) -> Option<Vec<String>> {
        self.commands.pop_front()
    }
    pub fn has_queued_commands(&self) -> bool {
        !self.commands.is_empty()
    }

    pub fn completed(&mut self, result: CommandResult, now: f64, persist: &mut PersistFn<'_>) {
        let _ = self
            .lifecycle
            .complete_publication(&result.status(), now, persist);
        if self.lifecycle.take_final_clear_event() {
            self.allow_stop = true;
        }
    }

    pub fn should_stop(&self) -> bool {
        !self.stopping
            && self.allow_stop
            && self.lifecycle.is_quiescent()
            && self.presentation.is_quiescent()
            && self.pending_acks.is_empty()
            && !self.has_queued_commands()
    }
    pub fn next_deadline(&self) -> f64 {
        let mut deadline = self.maintenance_at;
        for (time, _) in &self.delayed_maintenance {
            deadline = deadline.min(*time);
        }
        if let Some(time) = self.lifecycle.next_deadline() {
            deadline = deadline.min(time);
        }
        deadline
    }
    pub fn shutdown(&mut self, now: f64, persist: &mut PersistFn<'_>) {
        self.stopping = true;
        self.pending_acks.clear();
        self.presentation.shutdown();
        while self.commands.pop_front().is_some() {
            self.completed(
                CommandResult {
                    ok: false,
                    outcome: "failed",
                    stdout: Vec::new(),
                },
                now,
                persist,
            );
        }
    }
    pub fn diagnostics(&self) -> Value {
        json!({"lifecycle":self.lifecycle.diagnostics(),"presentation":self.presentation.diagnostics()})
    }
}
