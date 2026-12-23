use super::*;

const T0: u64 = 1_790_000_000_000;
const MIN: u64 = 60_000;
const OWNER: &str = "owner-a";
const OTHER: &str = "owner-b";

/// An absolute path on the platform under test; `/work/repo` is not one on Windows.
const REPO: &str = if cfg!(windows) { r"C:\work\repo" } else { "/work/repo" };

fn input(recurrence: Recurrence) -> CreateInput {
    CreateInput {
        mode: Mode::Chat,
        conversation_id: "conv-1".to_string(),
        cwd: None,
        terminal: None,
        prompt: "check the repo".to_string(),
        recurrence,
        first_due_ms: T0,
    }
}

fn every(minutes: u32) -> Recurrence {
    Recurrence::EveryMinutes {
        minutes: NonZeroU32::new(minutes).unwrap(),
    }
}

fn ledger_with(recurrence: Recurrence) -> Ledger {
    let mut ledger = Ledger::default();
    ledger
        .create(input(recurrence), "s1".to_string(), T0)
        .unwrap();
    ledger
}

fn get(ledger: &Ledger) -> &Schedule {
    &ledger.schedules[0]
}

fn granted(result: ClaimResult) -> (u32, ClaimAction) {
    match result {
        ClaimResult::Granted {
            attempt, action, ..
        } => (attempt, action),
        other => panic!("expected grant, got {other:?}"),
    }
}

fn rejected(result: ClaimResult) -> ClaimReject {
    match result {
        ClaimResult::Rejected { reason } => reason,
        other => panic!("expected rejection, got {other:?}"),
    }
}

fn outcome(kind: OutcomeKind) -> AckOutcome {
    AckOutcome { kind, reason: None }
}

fn temp_ledger_path() -> PathBuf {
    let dir = std::env::temp_dir().join(format!("chat-schedule-test-{}", uuid::Uuid::new_v4()));
    dir.join(ledger_file_name(true))
}

// ---- create / recurrence

#[test]
fn create_validates_interval_and_inputs() {
    let mut ledger = Ledger::default();
    let zero: Result<CreateInput, _> = serde_json::from_value(serde_json::json!({
        "mode": "chat", "conversationId": "c", "prompt": "p",
        "recurrence": { "kind": "everyMinutes", "minutes": 0 }, "firstDueMs": T0
    }));
    assert!(zero.is_err(), "0 minutes must not deserialize");
    for bad in [-1.0, 1.5] {
        let parsed: Result<CreateInput, _> = serde_json::from_value(serde_json::json!({
            "mode": "chat", "conversationId": "c", "prompt": "p",
            "recurrence": { "kind": "everyMinutes", "minutes": bad }, "firstDueMs": T0
        }));
        assert!(parsed.is_err(), "{bad} minutes must not deserialize");
    }
    assert!(ledger.create(input(every(1)), "a".into(), T0).is_ok());

    let mut blank = input(every(1));
    blank.prompt = "   ".into();
    assert!(ledger.create(blank, "b".into(), T0).is_err());
    let mut chat_cwd = input(every(1));
    chat_cwd.cwd = Some("/tmp".into());
    assert!(ledger.create(chat_cwd, "b".into(), T0).is_err());
    let mut coding = input(every(1));
    coding.mode = Mode::Coding;
    assert!(
        ledger.create(coding.clone(), "b".into(), T0).is_err(),
        "coding needs cwd"
    );
    coding.cwd = Some("relative/dir".into());
    assert!(ledger.create(coding.clone(), "b".into(), T0).is_err());
    coding.cwd = Some(REPO.into());
    assert!(ledger.create(coding, "b".into(), T0).is_ok());
    assert!(ledger
        .create(
            input(Recurrence::Daily {
                hour: 24,
                minute: 0
            }),
            "c".into(),
            T0
        )
        .is_err());
    assert!(ledger
        .create(
            input(Recurrence::Weekly {
                weekday: 7,
                hour: 1,
                minute: 0
            }),
            "c".into(),
            T0
        )
        .is_err());
    let mut past = input(Recurrence::Once);
    past.first_due_ms = T0 - 10 * MIN;
    assert!(ledger.create(past, "c".into(), T0).is_err());
    assert_eq!(ledger.schedules.len(), 2);
}

#[test]
fn wire_shape_is_camel_case() {
    let ledger = ledger_with(every(5));
    let json = serde_json::to_value(get(&ledger)).unwrap();
    assert_eq!(json["conversationId"], "conv-1");
    assert_eq!(
        json["recurrence"],
        serde_json::json!({ "kind": "everyMinutes", "minutes": 5 })
    );
    assert_eq!(json["status"], "active");
    assert!(json.get("inflight").is_none());
    let claim = serde_json::to_value(ClaimResult::Granted {
        attempt: 1,
        action: ClaimAction::ReportOnly,
        lease_until_ms: 7,
    })
    .unwrap();
    assert_eq!(
        claim,
        serde_json::json!({ "status": "granted", "attempt": 1, "action": "reportOnly", "leaseUntilMs": 7 })
    );
}

// ---- claim acceptance

#[test]
fn executor_gate_refuses_claim_for_both_modes_without_touching_ledger() {
    let mut ledger = ledger_with(every(1));
    let mut coding = input(every(1));
    coding.mode = Mode::Coding;
    coding.cwd = Some(REPO.into());
    ledger.create(coding, "s2".into(), T0).unwrap();
    let before = ledger.clone();
    for id in ["s1", "s2"] {
        assert_eq!(
            require_executor_for(&ledger, id),
            Err("schedule executor unavailable".to_string())
        );
    }
    assert_eq!(ledger, before);
    assert!(ledger.schedules.iter().all(|s| s.status == Status::Active && s.inflight.is_none()));
    // Unknown ids fall through to the ledger's own not-found shape.
    assert_eq!(require_executor_for(&ledger, "missing"), Ok(()));
}

#[test]
fn executor_gate_stays_in_sync_across_all_modes() {
    let states: Vec<bool> = Mode::ALL.iter().map(|m| require_executor(*m).is_ok()).collect();
    assert!(states.windows(2).all(|w| w[0] == w[1]), "modes must open together: {states:?}");
    assert!(states.iter().all(|enabled| !enabled), "gates remain closed in this delta");
    assert!(require_any_executor().is_err());
}

#[test]
fn claim_rejections() {
    let mut ledger = ledger_with(every(10));
    assert_eq!(
        rejected(ledger.claim("s1", T0 + MIN, OWNER, T0)),
        ClaimReject::NotDue,
        "future"
    );
    assert_eq!(
        rejected(ledger.claim("s1", T0 - MIN, OWNER, T0)),
        ClaimReject::NotDue,
        "before nextDue"
    );
    assert_eq!(
        rejected(ledger.claim("nope", T0, OWNER, T0)),
        ClaimReject::NotFound
    );

    granted(ledger.claim("s1", T0, OWNER, T0));
    assert_eq!(
        rejected(ledger.claim("s1", T0, OTHER, T0 + 1)),
        ClaimReject::Leased,
        "live lease"
    );
    let fence = ledger
        .ack(
            "s1",
            T0,
            OWNER,
            1,
            outcome(OutcomeKind::Ok),
            Some(T0 + 10 * MIN),
            T0 + 2,
        )
        .unwrap();
    assert_eq!(fence, Fence::Accepted);
    assert_eq!(
        rejected(ledger.claim("s1", T0, OWNER, T0 + 11 * MIN)),
        ClaimReject::Fired
    );

    ledger.cancel("s1").unwrap();
    assert_eq!(
        rejected(ledger.claim("s1", T0 + 10 * MIN, OWNER, T0 + 11 * MIN)),
        ClaimReject::Inactive
    );
}

#[test]
fn only_the_current_live_attempt_can_deliver() {
    let mut ledger = ledger_with(Recurrence::Once);
    granted(ledger.claim("s1", T0, OWNER, T0));
    let s = &ledger.schedules[0];
    assert!(s.owns_lease(T0, OWNER, 1, T0));
    assert!(!s.owns_lease(T0, OTHER, 1, T0));
    assert!(!s.owns_lease(T0, OWNER, 2, T0));
    assert!(!s.owns_lease(T0 + 1, OWNER, 1, T0));
    let expires = s.inflight.as_ref().unwrap().lease_until_ms;
    assert!(!s.owns_lease(T0, OWNER, 1, expires));
    ledger.cancel("s1").unwrap();
    assert!(!ledger.schedules[0].owns_lease(T0, OWNER, 1, T0));
}
#[test]
fn expired_lease_regrants_same_occurrence_with_next_attempt() {
    let mut ledger = ledger_with(Recurrence::Once);
    let mut now = T0;
    for expected in 1..=3 {
        assert_eq!(
            granted(ledger.claim("s1", T0, OWNER, now)),
            (expected, ClaimAction::Run)
        );
        now += CHAT_LEASE_MS;
    }
    assert_eq!(
        granted(ledger.claim("s1", T0, OWNER, now)),
        (4, ClaimAction::ReportOnly)
    );
    now += CHAT_LEASE_MS;
    let report = ledger.tick(now);
    let s = get(&ledger);
    assert_eq!(
        s.last_outcome.as_ref().unwrap().kind,
        OutcomeKind::Undelivered
    );
    assert_eq!(s.status, Status::Done);
    assert_eq!(s.consecutive_failures, 1);
    assert!(report.due.is_empty());
}

#[test]
fn ack_fencing() {
    let mut ledger = ledger_with(every(10));
    granted(ledger.claim("s1", T0, OWNER, T0));
    let next = Some(T0 + 10 * MIN);
    let ok = || outcome(OutcomeKind::Ok);
    assert_eq!(
        ledger.ack("s1", T0, OTHER, 1, ok(), next, T0).unwrap(),
        Fence::Stale,
        "owner"
    );
    assert_eq!(
        ledger.ack("s1", T0, OWNER, 2, ok(), next, T0).unwrap(),
        Fence::Stale,
        "attempt"
    );
    assert_eq!(
        ledger.ack("s1", T0 - 1, OWNER, 1, ok(), next, T0).unwrap(),
        Fence::Stale,
        "occurrence"
    );
    assert!(
        ledger.ack("s1", T0, OWNER, 1, ok(), Some(T0), T0).is_err(),
        "next must follow"
    );
    assert_eq!(
        ledger.ack("s1", T0, OWNER, 1, ok(), next, T0 + 5).unwrap(),
        Fence::Accepted
    );
    let after = ledger.clone();
    assert_eq!(
        ledger.ack("s1", T0, OWNER, 1, ok(), next, T0 + 9).unwrap(),
        Fence::Duplicate
    );
    assert_eq!(ledger, after, "repeat ack is harmless");
    let failed = outcome(OutcomeKind::Failed);
    assert_eq!(
        ledger
            .ack("s1", T0, OWNER, 1, failed, next, T0 + 9)
            .unwrap(),
        Fence::Stale
    );
    let s = get(&ledger);
    assert_eq!((s.last_fired_ts, s.next_due_ms), (T0, T0 + 10 * MIN));
    assert_eq!(
        s.inflight.as_ref().unwrap().lease_until_ms,
        T0 + 5,
        "lease end recorded"
    );
}

#[test]
fn ack_without_next_finishes_and_once_rejects_next() {
    let mut ledger = ledger_with(Recurrence::Once);
    granted(ledger.claim("s1", T0, OWNER, T0));
    assert!(ledger
        .ack(
            "s1",
            T0,
            OWNER,
            1,
            outcome(OutcomeKind::Ok),
            Some(T0 + 1),
            T0
        )
        .is_err());
    ledger
        .ack("s1", T0, OWNER, 1, outcome(OutcomeKind::Ok), None, T0)
        .unwrap();
    assert_eq!(get(&ledger).status, Status::Done);
    assert!(ledger
        .ack(
            "s1",
            T0,
            OWNER,
            1,
            AckOutcome {
                kind: OutcomeKind::Ok,
                reason: Some("no spaces".into())
            },
            None,
            T0
        )
        .is_err());
}

#[test]
fn release_without_count_refunds_attempt() {
    let mut ledger = ledger_with(Recurrence::Once);
    granted(ledger.claim("s1", T0, OWNER, T0));
    assert_eq!(
        ledger.release("s1", T0, OWNER, 1, false, T0 + 1).unwrap(),
        Fence::Accepted
    );
    assert_eq!(
        ledger.release("s1", T0, OWNER, 0, false, T0 + 2).unwrap(),
        Fence::Stale,
        "lease over"
    );
    assert_eq!(granted(ledger.claim("s1", T0, OWNER, T0 + 3)).0, 1);
    assert_eq!(
        ledger.release("s1", T0, OWNER, 1, true, T0 + 4).unwrap(),
        Fence::Accepted
    );
    assert_eq!(granted(ledger.claim("s1", T0, OWNER, T0 + 5)).0, 2);
}

#[test]
fn newer_occurrence_replaces_uncounted_attempts_without_failure() {
    let mut ledger = ledger_with(every(1));
    granted(ledger.claim("s1", T0, OWNER, T0));
    ledger.release("s1", T0, OWNER, 1, false, T0 + 1).unwrap();
    assert_eq!(granted(ledger.claim("s1", T0 + MIN, OWNER, T0 + MIN)).0, 1);
    let s = get(&ledger);
    assert_eq!(s.consecutive_failures, 0);
    assert_eq!(s.last_fired_ts, 0);
    assert!(s.last_outcome.is_none());
}

#[test]
fn missed_unclaimed_occurrences_do_not_count() {
    let mut ledger = ledger_with(every(1));
    // Executor asleep for ten occurrences, then claims the latest one only.
    assert_eq!(
        granted(ledger.claim("s1", T0 + 10 * MIN, OWNER, T0 + 10 * MIN + 5)).0,
        1
    );
    assert_eq!(get(&ledger).consecutive_failures, 0);
}

// ---- C1 / C5 supersede

#[test]
fn third_supersede_pauses_and_rejects_claim() {
    let mut ledger = ledger_with(every(1));
    let mut now = T0;
    let mut occ = T0;
    for _ in 0..2 {
        granted(ledger.claim("s1", occ, OWNER, now));
        now += CHAT_LEASE_MS;
        occ = now;
    }
    granted(ledger.claim("s1", occ, OWNER, now));
    assert_eq!(get(&ledger).consecutive_failures, 2);
    now += CHAT_LEASE_MS;
    let result = ledger.claim("s1", now, OWNER, now);
    assert_eq!(rejected(result), ClaimReject::Inactive);
    let s = get(&ledger);
    assert_eq!((s.status, s.consecutive_failures), (Status::Paused, 3));
    assert!(s.open_inflight().is_none());

    // ok resets the streak after resume.
    let resumed = ledger.resume("s1", Some(now + MIN), now).unwrap();
    assert_eq!(
        (resumed.status, resumed.consecutive_failures),
        (Status::Active, 0)
    );
    granted(ledger.claim("s1", now + MIN, OWNER, now + MIN));
    ledger
        .ack(
            "s1",
            now + MIN,
            OWNER,
            1,
            outcome(OutcomeKind::Ok),
            Some(now + 2 * MIN),
            now + MIN,
        )
        .unwrap();
    assert_eq!(get(&ledger).consecutive_failures, 0);
}

#[test]
fn live_lease_blocks_newer_claim_without_cleanup() {
    let mut ledger = ledger_with(every(1));
    granted(ledger.claim("s1", T0, OWNER, T0));
    let before = ledger.clone();
    assert_eq!(
        rejected(ledger.claim("s1", T0 + 2 * MIN, OTHER, T0 + 2 * MIN)),
        ClaimReject::Leased
    );
    assert_eq!(ledger, before);
}

#[test]
fn ok_closed_inflight_is_not_superseded() {
    let mut ledger = ledger_with(every(1));
    granted(ledger.claim("s1", T0, OWNER, T0));
    ledger
        .ack(
            "s1",
            T0,
            OWNER,
            1,
            outcome(OutcomeKind::Ok),
            Some(T0 + MIN),
            T0 + 150_000,
        )
        .unwrap();
    assert_eq!(
        granted(ledger.claim("s1", T0 + 2 * MIN, OWNER, T0 + 150_001)).0,
        1
    );
    let s = get(&ledger);
    assert_eq!(s.consecutive_failures, 0);
    assert_eq!(s.last_outcome.as_ref().unwrap().kind, OutcomeKind::Ok);
}

// ---- U2 overlap

#[test]
fn one_minute_overlap_runs_latest_once() {
    let mut ledger = ledger_with(every(1));
    granted(ledger.claim("s1", T0, OWNER, T0));
    let before = ledger.clone();
    assert_eq!(
        rejected(ledger.claim("s1", T0 + MIN, OWNER, T0 + MIN)),
        ClaimReject::Leased
    );
    assert_eq!(ledger, before);
    let end = T0 + 150_000;
    ledger
        .ack(
            "s1",
            T0,
            OWNER,
            1,
            outcome(OutcomeKind::Ok),
            Some(T0 + MIN),
            end,
        )
        .unwrap();
    assert_eq!(
        granted(ledger.claim("s1", T0 + 2 * MIN, OWNER, end + 1)).0,
        1
    );
    ledger
        .ack(
            "s1",
            T0 + 2 * MIN,
            OWNER,
            1,
            outcome(OutcomeKind::Ok),
            Some(T0 + 3 * MIN),
            end + 2,
        )
        .unwrap();
    assert_eq!(
        rejected(ledger.claim("s1", T0 + MIN, OWNER, end + 3)),
        ClaimReject::Fired
    );
    assert_eq!(get(&ledger).consecutive_failures, 0);
}

// ---- reconcile

#[test]
fn reconcile_takes_over_other_leases() {
    let mut ledger = ledger_with(Recurrence::Once);
    granted(ledger.claim("s1", T0, OTHER, T0));
    let r = ledger.reconcile(
        OWNER,
        Some(NotifyStrings {
            stall_title: "late".into(),
        }),
        T0 + 10,
    );
    assert_eq!(r.due.len(), 1, "taken-over schedule is due again");
    assert_eq!(
        get(&ledger).inflight.as_ref().unwrap().lease_until_ms,
        T0 + 10
    );
    assert_eq!(
        ledger.release("s1", T0, OTHER, 1, false, T0 + 11).unwrap(),
        Fence::Stale,
        "dead owner"
    );
    assert_eq!(
        granted(ledger.claim("s1", T0, OWNER, T0 + 12)).0,
        2,
        "takeover counts the attempt"
    );
    assert_eq!(ledger.tick(T0 + 13).stall_title, "late");
}

#[test]
fn reconcile_keeps_own_lease() {
    let mut ledger = ledger_with(Recurrence::Once);
    granted(ledger.claim("s1", T0, OWNER, T0));
    let before = ledger.clone();
    let r = ledger.reconcile(OWNER, None, T0 + 1);
    assert!(r.due.is_empty());
    assert_eq!(ledger, before);
}

// ---- C8 closed inflight

#[test]
fn closed_attempt_four_is_left_alone() {
    let mut ledger = ledger_with(every(10));
    let mut now = T0;
    for _ in 0..3 {
        granted(ledger.claim("s1", T0, OWNER, now));
        now += CHAT_LEASE_MS;
    }
    assert_eq!(
        granted(ledger.claim("s1", T0, OWNER, now)).1,
        ClaimAction::ReportOnly
    );
    ledger
        .ack(
            "s1",
            T0,
            OWNER,
            4,
            outcome(OutcomeKind::Failed),
            Some(T0 + 10 * MIN),
            now + 1,
        )
        .unwrap();
    let snapshot = get(&ledger).clone();
    ledger.tick(now + CHAT_LEASE_MS + 1);
    ledger.reconcile(OTHER, None, now + CHAT_LEASE_MS + 2);
    assert_eq!(
        ledger.release("s1", T0, OWNER, 4, true, now + 2).unwrap(),
        Fence::Stale
    );
    let s = get(&ledger);
    assert_eq!(s.last_outcome, snapshot.last_outcome);
    assert_eq!(s.consecutive_failures, 1);
    assert_eq!(s.inflight.as_ref().unwrap().lease_until_ms, now + 1);
}

// ---- cancel / missing

#[test]
fn cancel_and_conversation_cascade_block_claims() {
    let mut ledger = ledger_with(Recurrence::Once);
    let mut other = input(Recurrence::Once);
    other.conversation_id = "conv-2".into();
    ledger.create(other, "s2".into(), T0).unwrap();
    assert_eq!(
        ledger.cancel_for_conversation(Mode::Coding, "conv-1"),
        Vec::<String>::new()
    );
    assert_eq!(
        ledger.cancel_for_conversation(Mode::Chat, "conv-1"),
        vec!["s1".to_string()]
    );
    assert_eq!(
        rejected(ledger.claim("s1", T0, OWNER, T0)),
        ClaimReject::Inactive
    );
    ledger.cancel("s2").unwrap();
    assert_eq!(
        rejected(ledger.claim("s2", T0, OWNER, T0)),
        ClaimReject::Inactive
    );
    assert!(ledger.due(T0).is_empty());
    assert!(ledger.resume("s2", None, T0).is_err());
}

#[test]
fn delete_waits_for_a_live_run_and_clear_keeps_upcoming() {
    let mut ledger = ledger_with(every(5));
    for id in ["s2", "s3", "s4"] {
        ledger.create(input(Recurrence::Once), id.into(), T0).unwrap();
    }
    granted(ledger.claim("s1", T0, OWNER, T0));
    assert!(ledger.delete("s1", T0 + 1).is_err(), "a live lease keeps the schedule");
    ledger.release("s1", T0, OWNER, 1, true, T0 + 1).unwrap();
    assert_eq!(ledger.delete("s1", T0 + 2), Ok(true));
    assert_eq!(ledger.delete("s1", T0 + 2), Ok(false), "deleting twice is harmless");
    assert!(ledger.due(T0 + 2).iter().all(|s| s.id != "s1"));

    granted(ledger.claim("s3", T0, OWNER, T0 + 2));
    ledger.cancel("s2").unwrap();
    ledger.cancel("s3").unwrap();
    assert_eq!(ledger.clear_finished(T0 + 3), vec!["s2".to_string()], "a held run survives the sweep");
    let left: Vec<_> = ledger.schedules.iter().map(|s| s.id.as_str()).collect();
    assert_eq!(left, ["s3", "s4"]);
}

#[test]
fn mark_missing_is_non_destructive_and_cleared_by_claim() {
    let mut ledger = ledger_with(every(1));
    granted(ledger.claim("s1", T0, OWNER, T0));
    ledger.release("s1", T0, OWNER, 1, true, T0 + 1).unwrap();
    let before = get(&ledger).clone();
    ledger.mark_missing("s1").unwrap();
    ledger.mark_missing("s1").unwrap();
    let s = get(&ledger);
    assert!(s.target_missing);
    assert_eq!(
        (s.status, s.last_fired_ts),
        (before.status, before.last_fired_ts)
    );
    assert_eq!(s.inflight, before.inflight, "attempts unchanged");
    assert_eq!(ledger.due(T0 + 2).len(), 1, "still due while missing");
    let report = ledger.tick(T0 + 1 + 10 * STALL_MS);
    assert!(report.stalled.is_empty(), "no stall alert while missing");
    granted(ledger.claim("s1", T0 + 30 * MIN, OWNER, T0 + 30 * MIN));
    assert!(!get(&ledger).target_missing);
}

// ---- C7 / U3 stall

#[test]
fn stall_counts_from_actual_lease_end() {
    let mut ledger = ledger_with(every(10));
    granted(ledger.claim("s1", T0, OWNER, T0));
    // Lease live: no alert even far past nextDue + 120 s.
    assert!(ledger.tick(T0 + CHAT_LEASE_MS - 1).stalled.is_empty());
    // Ended early by ack with nextDue already past.
    let end = T0 + 200_000;
    ledger
        .ack(
            "s1",
            T0,
            OWNER,
            1,
            outcome(OutcomeKind::Ok),
            Some(T0 + MIN),
            end,
        )
        .unwrap();
    assert!(ledger.tick(end + STALL_MS - 1).stalled.is_empty());
    assert_eq!(ledger.tick(end + STALL_MS).stalled, vec!["s1".to_string()]);
    assert!(ledger.tick(end + STALL_MS + 30_000).stalled.is_empty());
}

#[test]
fn stall_after_release_and_reconcile() {
    for end_by_reconcile in [false, true] {
        let mut ledger = ledger_with(every(10));
        granted(ledger.claim("s1", T0, OWNER, T0));
        let end = T0 + 50_000;
        if end_by_reconcile {
            ledger.reconcile(OTHER, None, end);
        } else {
            ledger.release("s1", T0, OWNER, 1, true, end).unwrap();
        }
        assert!(ledger.tick(end + STALL_MS - 1).stalled.is_empty());
        assert_eq!(ledger.tick(end + STALL_MS).stalled.len(), 1);
    }
}

#[test]
fn one_minute_schedule_without_executor_alerts_once() {
    let mut ledger = ledger_with(every(1));
    let mut alerts = Vec::new();
    let mut now = T0;
    while now <= T0 + 10 * MIN {
        if !ledger.tick(now).stalled.is_empty() {
            alerts.push(now);
        }
        now += 30_000;
    }
    assert_eq!(alerts, vec![T0 + STALL_MS]);
}

#[test]
fn resume_does_not_alert_for_old_baseline() {
    let mut ledger = ledger_with(every(1));
    let mut now = T0;
    for _ in 0..3 {
        granted(ledger.claim("s1", now, OWNER, now));
        now += CHAT_LEASE_MS;
    }
    assert_eq!(
        rejected(ledger.claim("s1", now, OWNER, now)),
        ClaimReject::Inactive
    );
    let later = now + 60 * MIN;
    ledger.resume("s1", None, later).unwrap();
    assert!(ledger.tick(later).stalled.is_empty());
    assert_eq!(ledger.tick(later).due.len(), 1);
}

#[test]
fn clock_running_backwards_changes_nothing() {
    let mut ledger = ledger_with(every(1));
    granted(ledger.claim("s1", T0, OWNER, T0));
    ledger
        .ack(
            "s1",
            T0,
            OWNER,
            1,
            outcome(OutcomeKind::Ok),
            Some(T0 + MIN),
            T0 + 1,
        )
        .unwrap();
    let before = ledger.clone();
    let past = T0 - 60 * MIN;
    let report = ledger.tick(past);
    assert!(report.due.is_empty() && report.stalled.is_empty());
    assert_eq!(
        rejected(ledger.claim("s1", T0, OWNER, past)),
        ClaimReject::NotDue
    );
    assert_eq!(ledger, before);
}

// ---- native gate

fn seeded_both_modes() -> Ledger {
    let mut ledger = ledger_with(every(1));
    let mut coding = input(every(1));
    coding.mode = Mode::Coding;
    coding.cwd = Some(REPO.into());
    ledger.create(coding, "s2".into(), T0).unwrap();
    ledger
}

#[test]
fn disabled_native_tick_is_inert_while_simulation_fires() {
    // Both executors are closed, so the production timer never starts.
    assert!(!native_timer_enabled());
    let path = temp_ledger_path();
    with_ledger(&path, T0, |l| *l = seeded_both_modes()).unwrap();
    let bytes = fs::read(&path).unwrap();
    let late = T0 + 10 * STALL_MS;

    let report = with_ledger(&path, late, |l| native_tick(l, late)).unwrap();
    assert!(report.due.is_empty() && report.stalled.is_empty());
    assert_eq!(fs::read(&path).unwrap(), bytes, "ledger not mutated");

    // The same seeded ledger under the ungated simulation is due and alerts.
    let report = with_ledger(&path, late, |l| l.tick(late)).unwrap();
    assert_eq!(report.due.len(), 2);
    assert_eq!(report.stalled, vec!["s1".to_string(), "s2".to_string()]);
    assert_ne!(fs::read(&path).unwrap(), bytes);
    let _ = fs::remove_dir_all(path.parent().unwrap());
}

#[test]
fn mixed_enablement_ticks_only_enabled_mode() {
    let mut ledger = seeded_both_modes();
    let coding_before = ledger.schedules[1].clone();
    let late = T0 + 10 * STALL_MS;
    let report = ledger.tick_where(late, |m| m == Mode::Chat);
    assert_eq!(report.due.iter().map(|s| s.id.as_str()).collect::<Vec<_>>(), ["s1"]);
    assert_eq!(report.stalled, vec!["s1".to_string()]);
    assert_eq!(ledger.schedules[1], coding_before);
}

// ---- notification ring

#[test]
fn notification_ring_records_once_and_is_bounded() {
    let mut ledger = Ledger::default();
    assert!(ledger.record_notified("m-0"));
    assert!(!ledger.record_notified("m-0"));
    for i in 1..=NOTIFIED_RING {
        assert!(ledger.record_notified(&format!("m-{i}")));
    }
    assert_eq!(ledger.notified.len(), NOTIFIED_RING);
    assert_eq!(ledger.notified[0], "m-1", "oldest dropped");
    assert!(!ledger.record_notified(&format!("m-{NOTIFIED_RING}")));
}

// ---- persistence

#[test]
fn debug_and_release_files_differ() {
    assert_ne!(ledger_file_name(true), ledger_file_name(false));
    assert_eq!(ledger_file_name(false), "chat-schedules.json");
}

#[test]
fn empty_ledger_is_never_created() {
    let path = temp_ledger_path();
    with_ledger(&path, T0, |l| {
        l.reconcile(
            OWNER,
            Some(NotifyStrings {
                stall_title: "x".into(),
            }),
            T0,
        )
    })
    .unwrap();
    with_ledger(&path, T0, |l| l.take_list()).unwrap();
    with_ledger(&path, T0, |l| l.tick(T0)).unwrap();
    assert!(!path.exists());
    assert!(with_ledger(&path, T0, |l| l.record_notified("m-1")).unwrap());
    assert!(path.exists());
    // A replay after reopening the file must not send the same notification.
    assert!(!with_ledger(&path, T0 + 1, |l| l.record_notified("m-1")).unwrap());
    let _ = fs::remove_dir_all(path.parent().unwrap());
}

#[test]
fn outside_edit_between_commands_survives_next_save() {
    let path = temp_ledger_path();
    with_ledger(&path, T0, |l| {
        l.create(input(Recurrence::Once), "s1".into(), T0)
    })
    .unwrap()
    .unwrap();
    // Another handle (another process) adds a schedule directly on disk.
    let mut outside: Ledger = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    outside.create(input(every(5)), "s2".into(), T0).unwrap();
    save(&path, &outside).unwrap();
    with_ledger(&path, T0, |l| l.cancel("s1")).unwrap().unwrap();
    let on_disk: Ledger = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(on_disk.schedules.len(), 2);
    assert_eq!(on_disk.schedules[0].status, Status::Cancelled);
    assert_eq!(on_disk.schedules[1].id, "s2");
    let _ = fs::remove_dir_all(path.parent().unwrap());
}

#[test]
fn crash_points_reload_from_disk() {
    let path = temp_ledger_path();
    with_ledger(&path, T0, |l| l.create(input(every(10)), "s1".into(), T0))
        .unwrap()
        .unwrap();
    // Claimed, then the process dies before storing a message.
    granted(with_ledger(&path, T0, |l| l.claim("s1", T0, OWNER, T0)).unwrap());
    let after_lease = T0 + CHAT_LEASE_MS;
    let regrant = with_ledger(&path, after_lease, |l| {
        l.claim("s1", T0, OTHER, after_lease)
    })
    .unwrap();
    assert_eq!(granted(regrant).0, 2);
    // Stored, then dies before ack: the new owner acks without a model call.
    let fence = with_ledger(&path, after_lease, |l| {
        l.ack(
            "s1",
            T0,
            OTHER,
            2,
            outcome(OutcomeKind::Ok),
            Some(T0 + 10 * MIN),
            after_lease + 1,
        )
    })
    .unwrap()
    .unwrap();
    assert_eq!(fence, Fence::Accepted);
    // After ack: the same occurrence never runs again.
    let again = with_ledger(&path, after_lease, |l| {
        l.claim("s1", T0, OWNER, after_lease + 2)
    })
    .unwrap();
    assert_eq!(rejected(again), ClaimReject::Fired);
    let _ = fs::remove_dir_all(path.parent().unwrap());
}

#[test]
fn corrupt_file_is_backed_up_and_reported_once() {
    let path = temp_ledger_path();
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(&path, b"{ not json").unwrap();
    let list = with_ledger(&path, T0, |l| l.take_list()).unwrap();
    assert_eq!(list.recovered_at_ms, Some(T0));
    assert!(list.schedules.is_empty());
    assert!(sibling(&path, &format!(".corrupt-{T0}")).exists());
    assert_eq!(
        with_ledger(&path, T0 + 1, |l| l.take_list())
            .unwrap()
            .recovered_at_ms,
        None
    );
    let _ = fs::remove_dir_all(path.parent().unwrap());
}

#[test]
fn create_keeps_a_valid_terminal_and_refuses_a_forged_one() {
    let watch = |handle: &str, title: &str| CreateInput {
        terminal: Some(TerminalWatch {
            handle: handle.to_string(),
            title: title.to_string(),
        }),
        ..input(every(5))
    };
    let mut ledger = Ledger::default();
    let made = ledger
        .create(watch("term_671df007-ee60", "SKC: X"), "s1".into(), T0)
        .unwrap();
    assert_eq!(made.terminal.unwrap().handle, "term_671df007-ee60");
    for bad in [
        watch("--screen", "x"),
        watch("term_ab;id", "x"),
        watch("term_ab", "a\nb"),
    ] {
        assert_eq!(
            ledger.create(bad, "s2".into(), T0),
            Err("invalid terminal".to_string())
        );
    }
}
