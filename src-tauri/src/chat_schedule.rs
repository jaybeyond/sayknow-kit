//! Scheduled chat ledger: the durable source of truth and clock for
//! user-created follow-up schedules. The main window's webview is only the
//! executor: it learns about due schedules from the `chat-schedule:due` event
//! (or `reconcile`), claims an occurrence under a lease, and reports back with
//! `ack` or `release`.
//!
//! There is no memory cache. Every command and tick takes the process lock,
//! reads the file, mutates, and writes it back atomically (temp + rename), so
//! an edit made between two commands survives the next save. Debug builds use
//! their own file so a dev build never runs or cancels an installed build's
//! schedules. Every time-dependent function takes `now` as an argument.
//!
//! The ledger holds no secrets and no response text: ids, timestamps, the
//! user's own schedule prompt, and short outcome reason codes.

use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Write;
use std::num::NonZeroU32;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager};

pub const DUE_EVENT: &str = "chat-schedule:due";

const TICK: Duration = Duration::from_secs(30);
/// Lease = run timeout + 60 s (chat 180 s, coding 600 s). Never renewed.
const CHAT_LEASE_MS: u64 = 240_000;
const CODING_LEASE_MS: u64 = 660_000;
/// Unclaimed this long past the baseline → one bodyless stall alert.
const STALL_MS: u64 = 120_000;
/// Three model runs plus one report-only attempt per occurrence.
const RUN_ATTEMPTS: u32 = 3;
const MAX_ATTEMPT: u32 = RUN_ATTEMPTS + 1;
/// Recurring schedules pause after this many failed occurrences in a row.
const PAUSE_AFTER_FAILURES: u32 = 3;
const NOTIFIED_RING: usize = 500;
const MAX_PROMPT_CHARS: usize = 8_000;
const MAX_TOKEN_CHARS: usize = 200;
const MAX_REASON_CHARS: usize = 64;
const MAX_TITLE_CHARS: usize = 200;
/// Timestamps cross into JS as numbers; keep them exact there.
const MAX_SAFE_MS: u64 = (1 << 53) - 1;
/// A confirm card may sit open a while; a first run slightly in the past
/// simply runs at once.
const CREATE_PAST_SLACK_MS: u64 = 5 * 60_000;
const MINUTE_MS: u64 = 60_000;
const DAY_MS: u64 = 86_400_000;
const SUPERSEDED: &str = "superseded";
const EXHAUSTED: &str = "exhausted";
const FALLBACK_TITLE: &str = "SayKnow Kit";

// ---------------------------------------------------------------- types

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Mode {
    Chat,
    Coding,
}

impl Mode {
    const ALL: [Mode; 2] = [Mode::Chat, Mode::Coding];

    fn lease_ms(self) -> u64 {
        match self {
            Mode::Chat => CHAT_LEASE_MS,
            Mode::Coding => CODING_LEASE_MS,
        }
    }
}

/// Times are local wall-clock values; the webview computes the occurrence
/// grid (DST included) and hands the next one back through `ack`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Recurrence {
    Once,
    Daily {
        hour: u8,
        minute: u8,
    },
    /// `weekday`: 0 = Sunday … 6 = Saturday.
    Weekly {
        weekday: u8,
        hour: u8,
        minute: u8,
    },
    EveryMinutes {
        minutes: NonZeroU32,
    },
}

impl Recurrence {
    fn validate(&self) -> Result<(), String> {
        let clock_ok = |hour: u8, minute: u8| hour < 24 && minute < 60;
        let ok = match *self {
            Recurrence::Once | Recurrence::EveryMinutes { .. } => true,
            Recurrence::Daily { hour, minute } => clock_ok(hour, minute),
            Recurrence::Weekly {
                weekday,
                hour,
                minute,
            } => weekday < 7 && clock_ok(hour, minute),
        };
        if ok {
            Ok(())
        } else {
            Err("invalid recurrence".to_string())
        }
    }

    fn is_recurring(&self) -> bool {
        !matches!(self, Recurrence::Once)
    }

    /// Next occurrence after `occurrence_ts` when Rust has to close an
    /// occurrence without the webview's grid (exhausted attempts).
    // ponytail: daily/weekly add a fixed 24 h / 7 d, so across a DST switch the
    // estimate is 1 h off and one occurrence can be missed or alert early;
    // move the local-time grid into Rust if that matters.
    fn approx_next(&self, occurrence_ts: u64) -> Option<u64> {
        match *self {
            Recurrence::Once => None,
            Recurrence::Daily { .. } => Some(occurrence_ts + DAY_MS),
            Recurrence::Weekly { .. } => Some(occurrence_ts + 7 * DAY_MS),
            Recurrence::EveryMinutes { minutes } => {
                Some(occurrence_ts + u64::from(minutes.get()) * MINUTE_MS)
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Status {
    Active,
    Paused,
    Cancelled,
    Done,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum OutcomeKind {
    /// Result message stored.
    Ok,
    /// One failure-reason message stored (none when the reason is `superseded`).
    Failed,
    /// Nothing could be stored.
    Undelivered,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Outcome {
    pub occurrence_ts: u64,
    pub kind: OutcomeKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// The lease on one occurrence. It stays after the lease ends — `attempt`
/// keeps counting until the occurrence closes, and `lease_until_ms` records
/// when the lease actually ended (the stall baseline). An inflight whose
/// `occurrence_ts <= last_fired_ts` belongs to a closed occurrence.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Inflight {
    pub occurrence_ts: u64,
    pub owner: String,
    pub attempt: u32,
    pub lease_until_ms: u64,
}

/// The one Orca terminal a run may read (see `orca_terminal`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalWatch {
    pub handle: String,
    /// Its title when the schedule was made, for display only.
    pub title: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Schedule {
    pub id: String,
    pub mode: Mode,
    pub conversation_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal: Option<TerminalWatch>,
    pub prompt: String,
    pub recurrence: Recurrence,
    pub status: Status,
    /// Oldest unprocessed occurrence. Moves only when an occurrence closes.
    pub next_due_ms: u64,
    #[serde(default)]
    pub last_fired_ts: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_outcome: Option<Outcome>,
    #[serde(default)]
    pub consecutive_failures: u32,
    #[serde(default)]
    pub target_missing: bool,
    /// Stall baseline already alerted for.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stall_notified_ts: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inflight: Option<Inflight>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotifyStrings {
    pub stall_title: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Ledger {
    #[serde(default)]
    pub schedules: Vec<Schedule>,
    /// Message ids already notified, oldest first.
    #[serde(default)]
    pub notified: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notify_strings: Option<NotifyStrings>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recovered_at_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateInput {
    pub mode: Mode,
    pub conversation_id: String,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub terminal: Option<TerminalWatch>,
    pub prompt: String,
    pub recurrence: Recurrence,
    pub first_due_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AckOutcome {
    pub kind: OutcomeKind,
    #[serde(default)]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ClaimAction {
    Run,
    /// Store the failure reason only; no model call.
    ReportOnly,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ClaimReject {
    NotFound,
    Leased,
    Inactive,
    NotDue,
    Fired,
    Stale,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum ClaimResult {
    #[serde(rename_all = "camelCase")]
    Granted {
        attempt: u32,
        action: ClaimAction,
        lease_until_ms: u64,
    },
    Rejected {
        reason: ClaimReject,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Fence {
    Accepted,
    /// Same occurrence and outcome acked again — harmless.
    Duplicate,
    Stale,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleList {
    pub schedules: Vec<Schedule>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recovered_at_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Reconcile {
    pub due: Vec<Schedule>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recovered_at_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TickReport {
    pub due: Vec<Schedule>,
    pub stalled: Vec<String>,
    pub stall_title: String,
}

// ---------------------------------------------------------------- validation

fn check_token(what: &str, value: &str) -> Result<(), String> {
    if value.trim().is_empty()
        || value.chars().count() > MAX_TOKEN_CHARS
        || value.chars().any(char::is_control)
    {
        return Err(format!("invalid {what}"));
    }
    Ok(())
}

fn check_reason(reason: Option<&str>) -> Result<(), String> {
    let Some(reason) = reason else { return Ok(()) };
    let ok = !reason.is_empty()
        && reason.len() <= MAX_REASON_CHARS
        && reason
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b':' | b'.'));
    if ok {
        Ok(())
    } else {
        Err("invalid outcome reason".to_string())
    }
}

fn check_ts(what: &str, value: u64) -> Result<(), String> {
    if value == 0 || value > MAX_SAFE_MS {
        return Err(format!("invalid {what}"));
    }
    Ok(())
}

// ---------------------------------------------------------------- state machine

impl Inflight {
    fn matches(&self, occurrence_ts: u64, owner: &str, attempt: u32) -> bool {
        self.occurrence_ts == occurrence_ts && self.owner == owner && self.attempt == attempt
    }
}

impl Schedule {
    /// The inflight of an occurrence that has not closed yet.
    fn open_inflight(&self) -> Option<&Inflight> {
        self.inflight
            .as_ref()
            .filter(|f| f.occurrence_ts > self.last_fired_ts)
    }

    fn open_inflight_mut(&mut self) -> Option<&mut Inflight> {
        let last = self.last_fired_ts;
        self.inflight.as_mut().filter(|f| f.occurrence_ts > last)
    }

    fn lease_live(&self, now: u64) -> bool {
        self.open_inflight().is_some_and(|f| f.lease_until_ms > now)
    }

    fn is_due(&self, now: u64) -> bool {
        self.status == Status::Active && self.next_due_ms <= now && !self.lease_live(now)
    }

    fn owns_lease(&self, occurrence_ts: u64, owner: &str, attempt: u32, now: u64) -> bool {
        self.status == Status::Active
            && self.open_inflight().is_some_and(|f| {
                f.matches(occurrence_ts, owner, attempt) && f.lease_until_ms > now
            })
    }

    /// `max(nextDueMs, end of this schedule's last lease)`; the 60 s claim and
    /// 120 s stall windows count from here.
    fn stall_baseline(&self) -> u64 {
        let lease_end = self.inflight.as_ref().map_or(0, |f| f.lease_until_ms);
        self.next_due_ms.max(lease_end)
    }

    /// Close an occurrence. `next_due_ms == None` finishes the schedule.
    fn settle(
        &mut self,
        occurrence_ts: u64,
        kind: OutcomeKind,
        reason: Option<String>,
        next_due_ms: Option<u64>,
    ) {
        self.last_fired_ts = occurrence_ts;
        self.last_outcome = Some(Outcome {
            occurrence_ts,
            kind,
            reason,
        });
        self.consecutive_failures = match kind {
            OutcomeKind::Ok => 0,
            OutcomeKind::Failed | OutcomeKind::Undelivered => {
                self.consecutive_failures.saturating_add(1)
            }
        };
        if let Some(next) = next_due_ms {
            self.next_due_ms = next;
        }
        if self.status != Status::Active {
            return;
        }
        if next_due_ms.is_none() {
            self.status = Status::Done;
        } else if self.recurrence.is_recurring()
            && self.consecutive_failures >= PAUSE_AFTER_FAILURES
        {
            self.status = Status::Paused;
            log::info!("chat schedule: paused id={}", self.id);
        }
    }

    /// Attempt 4 (report-only) let its lease run out: Rust closes the
    /// occurrence as `undelivered`. Closed occurrences are never touched.
    fn close_exhausted(&mut self, now: u64) -> bool {
        let Some(f) = self.open_inflight() else {
            return false;
        };
        if f.attempt < MAX_ATTEMPT || f.lease_until_ms > now {
            return false;
        }
        let occurrence_ts = f.occurrence_ts;
        let next = self.recurrence.approx_next(occurrence_ts);
        self.settle(
            occurrence_ts,
            OutcomeKind::Undelivered,
            Some(EXHAUSTED.to_string()),
            next,
        );
        log::info!(
            "chat schedule: acked(undelivered) id={} occ={occurrence_ts}",
            self.id
        );
        true
    }
}

impl Ledger {
    fn find_mut(&mut self, id: &str) -> Option<&mut Schedule> {
        self.schedules.iter_mut().find(|s| s.id == id)
    }

    fn find_mut_or_err(&mut self, id: &str) -> Result<&mut Schedule, String> {
        self.find_mut(id)
            .ok_or_else(|| "schedule not found".to_string())
    }

    pub fn create(&mut self, input: CreateInput, id: String, now: u64) -> Result<Schedule, String> {
        check_token("conversation id", &input.conversation_id)?;
        let prompt = input.prompt.trim();
        if prompt.is_empty() || prompt.chars().count() > MAX_PROMPT_CHARS {
            return Err("invalid prompt".to_string());
        }
        let cwd = match (input.mode, input.cwd) {
            (Mode::Coding, Some(cwd)) if Path::new(&cwd).is_absolute() => {
                check_token("cwd", &cwd)?;
                Some(cwd)
            }
            (Mode::Chat, None) => None,
            _ => return Err("invalid cwd".to_string()),
        };
        if let Some(t) = &input.terminal {
            if !crate::orca_terminal::valid_handle(&t.handle)
                || t.title.chars().count() > MAX_TITLE_CHARS
                || t.title.chars().any(char::is_control)
            {
                return Err("invalid terminal".to_string());
            }
        }
        input.recurrence.validate()?;
        check_ts("first due time", input.first_due_ms)?;
        if input.first_due_ms < now.saturating_sub(CREATE_PAST_SLACK_MS) {
            return Err("first due time is in the past".to_string());
        }
        let schedule = Schedule {
            id,
            mode: input.mode,
            conversation_id: input.conversation_id,
            cwd,
            terminal: input.terminal,
            prompt: prompt.to_string(),
            recurrence: input.recurrence,
            status: Status::Active,
            next_due_ms: input.first_due_ms,
            last_fired_ts: 0,
            last_outcome: None,
            consecutive_failures: 0,
            target_missing: false,
            stall_notified_ts: None,
            inflight: None,
        };
        self.schedules.push(schedule.clone());
        log::info!("chat schedule: created id={}", schedule.id);
        Ok(schedule)
    }

    pub fn cancel(&mut self, id: &str) -> Result<Schedule, String> {
        let s = self.find_mut_or_err(id)?;
        match s.status {
            Status::Active | Status::Paused => {
                s.status = Status::Cancelled;
                log::info!("chat schedule: cancelled id={id}");
            }
            Status::Cancelled => {}
            Status::Done => return Err("schedule already finished".to_string()),
        }
        Ok(s.clone())
    }

    /// Removes a schedule for good, whatever its status. False when it was
    /// already gone. A run holding a live lease has to finish (or be
    /// cancelled) first, so its ack never lands on a missing schedule.
    pub fn delete(&mut self, id: &str, now: u64) -> Result<bool, String> {
        let Some(i) = self.schedules.iter().position(|s| s.id == id) else {
            return Ok(false);
        };
        if self.schedules[i].lease_live(now) {
            return Err("schedule is running".to_string());
        }
        self.schedules.remove(i);
        log::info!("chat schedule: deleted id={id}");
        Ok(true)
    }

    /// Drops every finished (done or cancelled) schedule that no run still
    /// holds. Returns the removed ids.
    pub fn clear_finished(&mut self, now: u64) -> Vec<String> {
        let mut removed = Vec::new();
        self.schedules.retain(|s| {
            let keep = matches!(s.status, Status::Active | Status::Paused) || s.lease_live(now);
            if !keep {
                removed.push(s.id.clone());
            }
            keep
        });
        if !removed.is_empty() {
            log::info!("chat schedule: cleared {} finished", removed.len());
        }
        removed
    }

    /// Explicit conversation delete in the UI. Returns the ids it cancelled.
    pub fn cancel_for_conversation(&mut self, mode: Mode, conversation_id: &str) -> Vec<String> {
        let mut cancelled = Vec::new();
        for s in &mut self.schedules {
            if s.mode == mode
                && s.conversation_id == conversation_id
                && matches!(s.status, Status::Active | Status::Paused)
            {
                s.status = Status::Cancelled;
                log::info!("chat schedule: cancelled id={}", s.id);
                cancelled.push(s.id.clone());
            }
        }
        cancelled
    }

    /// `next_due_ms`: the occurrence to resume from (the webview's grid).
    /// Without it the old one stays and the latest occurrence runs once.
    pub fn resume(
        &mut self,
        id: &str,
        next_due_ms: Option<u64>,
        now: u64,
    ) -> Result<Schedule, String> {
        let s = self.find_mut_or_err(id)?;
        match s.status {
            Status::Paused => {}
            Status::Active => return Ok(s.clone()),
            Status::Cancelled | Status::Done => {
                return Err("schedule cannot be resumed".to_string())
            }
        }
        if let Some(next) = next_due_ms {
            check_ts("next due time", next)?;
            if next <= s.last_fired_ts {
                return Err("next due time already fired".to_string());
            }
            s.next_due_ms = next;
        }
        s.status = Status::Active;
        s.consecutive_failures = 0;
        // A baseline long past would alert on the very next tick, before the
        // executor has seen the due event.
        let baseline = s.stall_baseline();
        if baseline + STALL_MS <= now {
            s.stall_notified_ts = Some(baseline);
        }
        Ok(s.clone())
    }

    /// The executor could not find the target conversation. Display only:
    /// status, `lastFiredTs` and attempts stay; due events keep coming.
    pub fn mark_missing(&mut self, id: &str) -> Result<Schedule, String> {
        let s = self.find_mut_or_err(id)?;
        if !s.target_missing {
            s.target_missing = true;
            log::info!("chat schedule: target-missing id={id}");
        }
        Ok(s.clone())
    }

    pub fn due(&self, now: u64) -> Vec<Schedule> {
        self.schedules
            .iter()
            .filter(|s| s.is_due(now))
            .cloned()
            .collect()
    }

    pub fn claim(&mut self, id: &str, occurrence_ts: u64, owner: &str, now: u64) -> ClaimResult {
        let reject = |reason| ClaimResult::Rejected { reason };
        let Some(s) = self.find_mut(id) else {
            return reject(ClaimReject::NotFound);
        };
        if occurrence_ts > now {
            return reject(ClaimReject::NotDue);
        }
        if occurrence_ts <= s.last_fired_ts {
            return reject(ClaimReject::Fired);
        }
        // C5: a live lease blocks everything, cleanup included.
        if s.lease_live(now) {
            return reject(ClaimReject::Leased);
        }
        s.close_exhausted(now);
        if occurrence_ts <= s.last_fired_ts {
            return reject(ClaimReject::Fired);
        }
        if occurrence_ts < s.next_due_ms {
            return reject(ClaimReject::NotDue);
        }
        // C1: a newer occurrence replaces the open one before the status check.
        if let Some(open) = s.open_inflight().cloned() {
            if occurrence_ts < open.occurrence_ts {
                return reject(ClaimReject::Stale);
            }
            if occurrence_ts > open.occurrence_ts {
                if open.attempt >= 1 {
                    s.settle(
                        open.occurrence_ts,
                        OutcomeKind::Failed,
                        Some(SUPERSEDED.to_string()),
                        Some(occurrence_ts),
                    );
                    log::info!(
                        "chat schedule: acked(failed) id={id} occ={} reason={SUPERSEDED}",
                        open.occurrence_ts
                    );
                } else {
                    // Only uncounted releases: not a failure, just replaced.
                    s.inflight = None;
                }
            }
        }
        if s.status != Status::Active {
            return reject(ClaimReject::Inactive);
        }
        let attempt = match s.open_inflight() {
            Some(f) if f.occurrence_ts == occurrence_ts => {
                log::info!("chat schedule: lease-expired id={id} occ={occurrence_ts}");
                f.attempt + 1
            }
            _ => 1,
        };
        let lease_until_ms = now + s.mode.lease_ms();
        s.inflight = Some(Inflight {
            occurrence_ts,
            owner: owner.to_string(),
            attempt,
            lease_until_ms,
        });
        s.target_missing = false;
        log::info!("chat schedule: claimed id={id} occ={occurrence_ts} attempt={attempt}");
        ClaimResult::Granted {
            attempt,
            action: if attempt > RUN_ATTEMPTS {
                ClaimAction::ReportOnly
            } else {
                ClaimAction::Run
            },
            lease_until_ms,
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn ack(
        &mut self,
        id: &str,
        occurrence_ts: u64,
        owner: &str,
        attempt: u32,
        outcome: AckOutcome,
        next_due_ms: Option<u64>,
        now: u64,
    ) -> Result<Fence, String> {
        check_reason(outcome.reason.as_deref())?;
        let s = self.find_mut_or_err(id)?;
        if let Some(next) = next_due_ms {
            check_ts("next due time", next)?;
            if next <= occurrence_ts {
                return Err("next due time must follow the occurrence".to_string());
            }
            if !s.recurrence.is_recurring() {
                return Err("a one-off schedule has no next occurrence".to_string());
            }
        }
        if occurrence_ts <= s.last_fired_ts {
            let same = s.last_outcome.as_ref().is_some_and(|o| {
                o.occurrence_ts == occurrence_ts
                    && o.kind == outcome.kind
                    && o.reason == outcome.reason
            });
            return Ok(if same { Fence::Duplicate } else { Fence::Stale });
        }
        // An expired but untaken lease still belongs to this attempt.
        match s.open_inflight_mut() {
            Some(f) if f.matches(occurrence_ts, owner, attempt) => {
                f.lease_until_ms = f.lease_until_ms.min(now);
            }
            _ => return Ok(Fence::Stale),
        }
        let kind = outcome.kind;
        s.settle(occurrence_ts, kind, outcome.reason, next_due_ms);
        log::info!("chat schedule: acked({kind:?}) id={id} occ={occurrence_ts}");
        Ok(Fence::Accepted)
    }

    /// `count_attempt`: true for a retryable failure, false for preemption or
    /// busy (the attempt is refunded). Only a live lease can be released.
    pub fn release(
        &mut self,
        id: &str,
        occurrence_ts: u64,
        owner: &str,
        attempt: u32,
        count_attempt: bool,
        now: u64,
    ) -> Result<Fence, String> {
        let s = self.find_mut_or_err(id)?;
        match s.open_inflight_mut() {
            Some(f) if f.matches(occurrence_ts, owner, attempt) && f.lease_until_ms > now => {
                f.lease_until_ms = now;
                if !count_attempt {
                    f.attempt -= 1;
                    log::info!("chat schedule: preempted id={id} occ={occurrence_ts}");
                }
                Ok(Fence::Accepted)
            }
            _ => Ok(Fence::Stale),
        }
    }

    /// A new page load took over as the executor: every other owner's live
    /// lease ends now (the attempt counts).
    pub fn reconcile(
        &mut self,
        owner: &str,
        notify_strings: Option<NotifyStrings>,
        now: u64,
    ) -> Reconcile {
        for s in &mut self.schedules {
            let schedule_id = s.id.clone();
            if let Some(f) = s.open_inflight_mut() {
                if f.owner != owner && f.lease_until_ms > now {
                    f.lease_until_ms = now;
                    log::info!("chat schedule: lease-takeover id={schedule_id}");
                }
            }
            s.close_exhausted(now);
        }
        if let Some(strings) = notify_strings {
            self.notify_strings = Some(strings);
        }
        Reconcile {
            due: self.due(now),
            recovered_at_ms: self.recovered_at_ms,
        }
    }

    /// Pure scheduling step over every schedule — the simulation the tests
    /// drive. Production goes through `native_tick`.
    #[cfg(test)]
    fn tick(&mut self, now: u64) -> TickReport {
        self.tick_where(now, |_| true)
    }

    /// `tick` restricted to schedules whose mode passes `enabled`; the rest
    /// are left untouched — not settled, not due, never alerted.
    fn tick_where(&mut self, now: u64, enabled: impl Fn(Mode) -> bool) -> TickReport {
        let mut stalled = Vec::new();
        for s in &mut self.schedules {
            if !enabled(s.mode) {
                continue;
            }
            s.close_exhausted(now);
            if s.status != Status::Active || s.target_missing || s.lease_live(now) {
                continue;
            }
            let baseline = s.stall_baseline();
            if now >= baseline.saturating_add(STALL_MS) && s.stall_notified_ts != Some(baseline) {
                s.stall_notified_ts = Some(baseline);
                log::info!("chat schedule: unclaimed id={}", s.id);
                stalled.push(s.id.clone());
            }
        }
        let stall_title = self
            .notify_strings
            .as_ref()
            .map(|n| n.stall_title.trim())
            .filter(|t| !t.is_empty())
            .unwrap_or(FALLBACK_TITLE)
            .chars()
            .take(MAX_TITLE_CHARS)
            .collect();
        TickReport {
            due: self.due(now).into_iter().filter(|s| enabled(s.mode)).collect(),
            stalled,
            stall_title,
        }
    }

    /// Durable "notify at most once" for a message key. True the first time.
    pub fn record_notified(&mut self, key: &str) -> bool {
        if self.notified.iter().any(|k| k == key) {
            return false;
        }
        self.notified.push(key.to_string());
        if self.notified.len() > NOTIFIED_RING {
            let excess = self.notified.len() - NOTIFIED_RING;
            self.notified.drain(..excess);
        }
        true
    }

    /// Hands the recovery notice out once.
    pub fn take_list(&mut self) -> ScheduleList {
        ScheduleList {
            schedules: self.schedules.clone(),
            recovered_at_ms: self.recovered_at_ms.take(),
        }
    }
}

// ---------------------------------------------------------------- persistence

static LEDGER_LOCK: Mutex<()> = Mutex::new(());

pub fn ledger_file_name(debug: bool) -> &'static str {
    if debug {
        "chat-schedules.dev.json"
    } else {
        "chat-schedules.json"
    }
}

fn ledger_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("app data dir unavailable: {e}"))?;
    Ok(dir.join(ledger_file_name(cfg!(debug_assertions))))
}

fn sibling(path: &Path, suffix: &str) -> PathBuf {
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    path.with_file_name(format!("{name}{suffix}"))
}

struct Loaded {
    ledger: Ledger,
    on_disk: bool,
    recovered: bool,
}

/// A missing file is an empty ledger. A read error is an error — never a
/// reason to start over. An unparsable file is moved aside first.
fn load(path: &Path, now: u64) -> Result<Loaded, String> {
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(Loaded {
                ledger: Ledger::default(),
                on_disk: false,
                recovered: false,
            })
        }
        Err(e) => return Err(format!("schedule ledger unreadable: {e}")),
    };
    match serde_json::from_slice::<Ledger>(&bytes) {
        Ok(ledger) => Ok(Loaded {
            ledger,
            on_disk: true,
            recovered: false,
        }),
        Err(_) => {
            let backup = sibling(path, &format!(".corrupt-{now}"));
            fs::rename(path, &backup)
                .map_err(|e| format!("corrupt schedule ledger not backed up: {e}"))?;
            log::warn!("chat schedule: ledger-recovered");
            Ok(Loaded {
                ledger: Ledger {
                    recovered_at_ms: Some(now),
                    ..Ledger::default()
                },
                on_disk: true,
                recovered: true,
            })
        }
    }
}

fn save(path: &Path, ledger: &Ledger) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| format!("schedule ledger dir: {e}"))?;
    }
    let bytes =
        serde_json::to_vec_pretty(ledger).map_err(|e| format!("schedule ledger encode: {e}"))?;
    let tmp = sibling(path, &format!(".tmp-{}", std::process::id()));
    let written = fs::File::create(&tmp).and_then(|mut f| {
        f.write_all(&bytes)?;
        f.sync_all()
    });
    if let Err(e) = written.and_then(|()| fs::rename(&tmp, path)) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("schedule ledger not saved: {e}"));
    }
    Ok(())
}

/// Lock → read → mutate → atomic write. The file is written only when the
/// ledger changed, and never created for a ledger with nothing to keep.
pub(crate) fn with_ledger<R>(
    path: &Path,
    now: u64,
    mutate: impl FnOnce(&mut Ledger) -> R,
) -> Result<R, String> {
    let _guard = LEDGER_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let Loaded {
        mut ledger,
        on_disk,
        recovered,
    } = load(path, now)?;
    let before = ledger.clone();
    let out = mutate(&mut ledger);
    let worth_keeping = on_disk || !ledger.schedules.is_empty() || !ledger.notified.is_empty();
    if worth_keeping && (recovered || ledger != before) {
        save(path, &ledger)?;
    }
    Ok(out)
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn run<R>(app: &AppHandle, mutate: impl FnOnce(&mut Ledger, u64) -> R) -> Result<R, String> {
    let path = ledger_path(app)?;
    let now = now_ms();
    with_ledger(&path, now, |ledger| mutate(ledger, now))
}

/// Durable dedup for message notifications: true the first time `key` is
/// seen (show it), false afterwards. Recorded before showing, so a crash
/// between the two loses the alert rather than repeating it.
pub fn record_notification(app: &AppHandle, key: &str) -> Result<bool, String> {
    check_token("notification key", key)?;
    run(app, |ledger, _| ledger.record_notified(key))
}

// ---------------------------------------------------------------- commands

// Registration stays closed at the native boundary until N1 (both modes enabled
// together), N4 (locked-screen verification for both modes), and N5 (G1/G2, OS
// notifications, recovery, and final review) all pass.
fn require_executor(mode: Mode) -> Result<(), String> {
    match mode {
        Mode::Chat | Mode::Coding => Err("schedule executor unavailable".into()),
    }
}

/// Executor gate for commands that act on an existing schedule. An unknown id
/// passes so the ledger call reports it in its own shape.
fn require_executor_for(ledger: &Ledger, id: &str) -> Result<(), String> {
    ledger
        .schedules
        .iter()
        .find(|s| s.id == id)
        .map_or(Ok(()), |s| require_executor(s.mode))
}

/// Executor gate for commands that act on every schedule at once.
fn require_any_executor() -> Result<(), String> {
    if native_timer_enabled() {
        return Ok(());
    }
    Err("schedule executor unavailable".into())
}

#[tauri::command]
pub async fn chat_schedule_create(app: AppHandle, input: CreateInput) -> Result<Schedule, String> {
    require_executor(input.mode)?;
    let id = uuid::Uuid::new_v4().to_string();
    run(&app, |ledger, now| ledger.create(input, id, now))?
}

#[tauri::command]
pub async fn chat_schedule_list(app: AppHandle) -> Result<ScheduleList, String> {
    run(&app, |ledger, _| ledger.take_list())
}

#[tauri::command]
pub async fn chat_schedule_cancel(app: AppHandle, id: String) -> Result<Schedule, String> {
    run(&app, |ledger, _| ledger.cancel(&id))?
}

#[tauri::command]
pub async fn chat_schedule_delete(app: AppHandle, id: String) -> Result<bool, String> {
    run(&app, |ledger, now| ledger.delete(&id, now))?
}

#[tauri::command]
pub async fn chat_schedule_clear_finished(app: AppHandle) -> Result<Vec<String>, String> {
    run(&app, |ledger, now| ledger.clear_finished(now))
}

#[tauri::command]
pub async fn chat_schedule_resume(
    app: AppHandle,
    id: String,
    next_due_ms: Option<u64>,
) -> Result<Schedule, String> {
    run(&app, |ledger, now| {
        require_executor_for(ledger, &id)?;
        ledger.resume(&id, next_due_ms, now)
    })?
}

#[tauri::command]
pub async fn chat_schedule_cancel_for_conversation(
    app: AppHandle,
    mode: Mode,
    conversation_id: String,
) -> Result<Vec<String>, String> {
    run(&app, |ledger, _| {
        ledger.cancel_for_conversation(mode, &conversation_id)
    })
}

#[tauri::command]
pub async fn chat_schedule_mark_missing(app: AppHandle, id: String) -> Result<Schedule, String> {
    run(&app, |ledger, _| {
        require_executor_for(ledger, &id)?;
        ledger.mark_missing(&id)
    })?
}

#[tauri::command]
pub async fn chat_schedule_due(app: AppHandle) -> Result<Vec<Schedule>, String> {
    require_any_executor()?;
    run(&app, |ledger, now| ledger.due(now))
}

#[tauri::command]
pub async fn chat_schedule_reconcile(
    app: AppHandle,
    owner: String,
    notify_strings: Option<NotifyStrings>,
) -> Result<Reconcile, String> {
    require_any_executor()?;
    check_token("owner", &owner)?;
    run(&app, |ledger, now| {
        ledger.reconcile(&owner, notify_strings, now)
    })
}

#[tauri::command]
pub async fn chat_schedule_claim(
    app: AppHandle,
    id: String,
    occurrence_ts: u64,
    owner: String,
) -> Result<ClaimResult, String> {
    check_token("owner", &owner)?;
    run(&app, |ledger, now| {
        require_executor_for(ledger, &id)?;
        Ok(ledger.claim(&id, occurrence_ts, &owner, now))
    })?
}

/// Check for cancellation, lease expiry or takeover immediately before delivery.
#[tauri::command]
pub async fn chat_schedule_check_lease(
    app: AppHandle,
    id: String,
    occurrence_ts: u64,
    owner: String,
    attempt: u32,
) -> Result<bool, String> {
    run(&app, |ledger, now| {
        ledger
            .find_mut(&id)
            .is_some_and(|s| s.owns_lease(occurrence_ts, &owner, attempt, now))
    })
}
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn chat_schedule_ack(
    app: AppHandle,
    id: String,
    occurrence_ts: u64,
    owner: String,
    attempt: u32,
    outcome: AckOutcome,
    next_due_ms: Option<u64>,
) -> Result<Fence, String> {
    run(&app, |ledger, now| {
        require_executor_for(ledger, &id)?;
        ledger.ack(
            &id,
            occurrence_ts,
            &owner,
            attempt,
            outcome,
            next_due_ms,
            now,
        )
    })?
}

#[tauri::command]
pub async fn chat_schedule_release(
    app: AppHandle,
    id: String,
    occurrence_ts: u64,
    owner: String,
    attempt: u32,
    count_attempt: bool,
) -> Result<Fence, String> {
    run(&app, |ledger, now| {
        require_executor_for(ledger, &id)?;
        ledger.release(&id, occurrence_ts, &owner, attempt, count_attempt, now)
    })?
}

// ---------------------------------------------------------------- tick

fn executor_enabled(mode: Mode) -> bool {
    require_executor(mode).is_ok()
}

/// The native timer runs only while at least one mode has an executor.
fn native_timer_enabled() -> bool {
    Mode::ALL.into_iter().any(executor_enabled)
}

/// Production tick: only modes the native executor gate admits.
fn native_tick(ledger: &mut Ledger, now: u64) -> TickReport {
    ledger.tick_where(now, executor_enabled)
}

fn run_tick(app: &AppHandle, path: &Path) {
    let now = now_ms();
    let report = match with_ledger(path, now, |ledger| native_tick(ledger, now)) {
        Ok(report) => report,
        // Nothing was recorded, so nothing is announced.
        Err(e) => return log::warn!("chat schedule: tick failed: {e}"),
    };
    if !report.due.is_empty() {
        for s in &report.due {
            log::info!("chat schedule: due id={}", s.id);
        }
        if let Err(e) = app.emit_to("main", DUE_EVENT, &report.due) {
            log::warn!("chat schedule: due event not sent: {e}");
        }
    }
    for id in report.stalled {
        match crate::send_chat_notification(app, &report.stall_title) {
            Ok(()) => log::info!("chat schedule: notify(shown) stalled id={id}"),
            Err(_) => log::warn!("chat schedule: notify(error) stalled id={id}"),
        }
    }
}

/// Start the 30 s tick. Idle — no file read or created — until a schedule
/// or notification record exists. Not started at all while no mode has an
/// executor, so a seeded ledger is never read, settled or alerted on.
pub fn start(app: AppHandle) {
    if !native_timer_enabled() {
        return log::info!("chat schedule: tick not started (no executor enabled)");
    }
    let path = match ledger_path(&app) {
        Ok(path) => path,
        Err(e) => return log::warn!("chat schedule: not started: {e}"),
    };
    let spawned = std::thread::Builder::new()
        .name("chat-schedule".to_string())
        .spawn(move || loop {
            std::thread::sleep(TICK);
            if path.exists() {
                run_tick(&app, &path);
            }
        });
    if let Err(e) = spawned {
        log::error!("chat schedule: thread not started: {e}");
    }
}

#[cfg(test)]
mod tests;
