//! Workspace actor, independent of transport. All committed state is serialized here.
use crate::{
    args::Args,
    commands::{self, CommandResult},
    framing::Protocol,
    lifecycle::{LifecycleCore, PersistFn, ProbeFn},
    notification::{self, PendingNotification},
    presentation::PresentationCore,
    producer_status::ProducerStatus,
};
use serde_json::{json, Value};
use std::collections::{HashSet, VecDeque};

#[derive(Clone, Copy, PartialEq, Eq)]
enum CommandOwner {
    Lifecycle,
    Producer,
    Notification,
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
    notifications: VecDeque<PendingNotification>,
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
            notifications: VecDeque::new(),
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
                // Reclaim retired work before rejecting at capacity, without
                // probing every other source on ordinary notification intake.
                if message["kind"] == "notify"
                    && self.notifications.len() >= notification::MAX_PENDING
                    && self.presentation.maintain(now, probe)["changed"] == true
                {
                    self.producer_status
                        .reconcile(&self.presentation.blocks(), now);
                }
                self.purge_notifications();
                let result = match message["kind"].as_str() {
                    Some("snapshot") => self
                        .presentation
                        .accept_snapshot(message, socket, now, probe),
                    Some("notify") if self.notifications.len() >= notification::MAX_PENDING => {
                        json!({"ok":false,"reason":"notification-capacity"})
                    }
                    Some("notify") => self
                        .presentation
                        .accept_notification(message, socket, now, probe),
                    _ => self.presentation.goodbye(message, socket),
                };
                if result["ok"] == true && message["kind"] == "notify" {
                    let (source_id, generation) =
                        self.presentation.notification_identity(message).unwrap();
                    self.notifications.push_back(PendingNotification {
                        source_id,
                        generation,
                        surface: message["surfaceId"].as_str().unwrap().into(),
                        request: message["notification"].clone(),
                        automation_origin: message.get("automationOrigin").cloned(),
                    });
                }
                self.purge_notifications();
                if result["ok"] == true {
                    if message["kind"] != "notify" {
                        self.producer_status
                            .reconcile(&self.presentation.blocks(), now);
                    }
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
        self.purge_notifications();
    }

    fn purge_notifications(&mut self) {
        self.notifications.retain(|n| {
            self.presentation
                .notification_source_live(&n.source_id, n.generation)
        });
    }

    pub fn tick(&mut self, now: f64, probe: &ProbeFn<'_>, persist: &mut PersistFn<'_>) {
        if self.stopping {
            return;
        }
        let scheduled = now >= self.maintenance_at;
        let mut presentation_due =
            scheduled || (self.active.is_none() && !self.notifications.is_empty());
        let mut lifecycle_due = scheduled;
        self.delayed_maintenance.retain(|(deadline, protocol)| {
            if now < *deadline {
                return true;
            }
            match protocol {
                Protocol::Lifecycle => lifecycle_due = true,
                Protocol::Presentation => presentation_due = true,
            }
            false
        });
        if scheduled {
            self.maintenance_at = now + 30_000.0;
        }
        if presentation_due && self.presentation.maintain(now, probe)["changed"] == true {
            self.producer_status
                .reconcile(&self.presentation.blocks(), now);
        }
        if lifecycle_due && self.lifecycle.maintain(now, probe, persist).is_ok() && scheduled {
            self.lifecycle.request_reconcile();
        }
        self.purge_notifications();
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
        self.purge_notifications();
        // Three-owner round robin. Construct latest producer content only at
        // dispatch; notifications preserve accepted arrival order.
        let owners = match self.last_owner {
            CommandOwner::Lifecycle => [
                CommandOwner::Producer,
                CommandOwner::Notification,
                CommandOwner::Lifecycle,
            ],
            CommandOwner::Producer => [
                CommandOwner::Notification,
                CommandOwner::Lifecycle,
                CommandOwner::Producer,
            ],
            CommandOwner::Notification => [
                CommandOwner::Lifecycle,
                CommandOwner::Producer,
                CommandOwner::Notification,
            ],
        };
        for owner in owners {
            let command = match owner {
                CommandOwner::Lifecycle => self.commands.pop_front(),
                CommandOwner::Producer => self
                    .producer_status
                    .next_command(&self.target, self.command_now),
                CommandOwner::Notification => self
                    .notifications
                    .pop_front()
                    .map(|n| notification::notification_args(&self.target, &n)),
            };
            if let Some(args) = command {
                self.active = Some(owner);
                self.last_owner = owner;
                return Some(RuntimeCommand { args, owner });
            }
        }
        None
    }
    pub fn has_queued_commands(&self) -> bool {
        !self.commands.is_empty() || !self.notifications.is_empty()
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
            // Delivered, denied, malformed, timeout and ambiguous EOF all consume
            // this one attempt. Never feed notification failures to status retry.
            Some(CommandOwner::Notification) => {}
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
        if self.active.is_none() && !self.notifications.is_empty() {
            deadline = deadline.min(self.command_now);
        }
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
        self.notifications.clear();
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
        json!({"lifecycle":self.lifecycle.diagnostics(),"presentation":self.presentation.diagnostics(),"pendingNotifications":self.notifications.len(),"activeNotification":self.active == Some(CommandOwner::Notification)})
    }
}
