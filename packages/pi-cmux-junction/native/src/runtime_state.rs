//! Workspace actor, independent of transport. All committed state is serialized here.
use crate::{
    args::Args,
    commands::{self, CommandResult},
    lifecycle::{LifecycleCore, PersistFn, ProbeFn},
};
use serde_json::{json, Value};
use std::collections::VecDeque;

pub struct RuntimeState {
    pub lifecycle: LifecycleCore,
    target: Value,
    maintenance_at: f64,
    delayed_maintenance: Vec<f64>,
    commands: VecDeque<Vec<String>>,
    allow_stop: bool,
    stopping: bool,
}

impl RuntimeState {
    pub fn new(args: &Args, ledger: Option<Value>, now: f64) -> Self {
        let target = args.target();
        Self {
            lifecycle: LifecycleCore::new(target.clone(), ledger, now),
            target,
            maintenance_at: now + 30_000.0,
            delayed_maintenance: Vec::new(),
            commands: VecDeque::new(),
            allow_stop: false,
            stopping: false,
        }
    }

    pub fn message(
        &mut self,
        message: &Value,
        socket: &str,
        now: f64,
        probe: &ProbeFn<'_>,
        persist: &mut PersistFn<'_>,
    ) -> Option<Value> {
        if self.stopping {
            return None;
        }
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

    pub fn closed(
        &mut self,
        socket: &str,
        now: f64,
        probe: &ProbeFn<'_>,
        persist: &mut PersistFn<'_>,
    ) {
        if self.stopping {
            return;
        }
        let _ = self
            .lifecycle
            .connection_closed(socket, now, probe, persist);
        self.delayed_maintenance.push(now + 5_000.0);
    }

    pub fn tick(&mut self, now: f64, probe: &ProbeFn<'_>, persist: &mut PersistFn<'_>) {
        if self.stopping {
            return;
        }
        if now >= self.maintenance_at {
            self.maintenance_at = now + 30_000.0;
            if self.lifecycle.maintain(now, probe, persist).is_ok() {
                self.lifecycle.request_reconcile();
            }
        }
        let mut remaining = Vec::new();
        for deadline in std::mem::take(&mut self.delayed_maintenance) {
            if now < deadline {
                remaining.push(deadline);
            } else {
                let _ = self.lifecycle.maintain(now, probe, persist);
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
            && !self.has_queued_commands()
    }
    pub fn next_deadline(&self) -> f64 {
        let mut deadline = self.maintenance_at;
        for time in &self.delayed_maintenance {
            deadline = deadline.min(*time);
        }
        if let Some(time) = self.lifecycle.next_deadline() {
            deadline = deadline.min(time);
        }
        deadline
    }
    pub fn shutdown(&mut self, now: f64, persist: &mut PersistFn<'_>) {
        self.stopping = true;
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
        json!({"lifecycle":self.lifecycle.diagnostics()})
    }
}
