//! `TranscriptStore::last_meta().plan` — the newest top-level plan row after the
//! newest live session break, superseded rows excluded, a clear row yielding
//! `None`. The forward fold (`forward_plan`) is the same rule
//! `vst-agents`' `build_meta_from_transcript` applies; parity is asserted on
//! every scenario.

use vst_store::transcript::open_transcript_store;
use vst_types::{
    plan_projection, NormalizedEvent, NormalizedEventKind, NormalizedEventProvider,
    PlanEntryRecord, PlanEntryState, SessionPlan,
};

const SID: &str = "plan-meta";

fn base(kind: NormalizedEventKind, id: &str, turn: &str) -> NormalizedEvent {
    let mut e = NormalizedEvent::default();
    e.id = id.into();
    e.session_id = SID.into();
    e.ts = "2026-12-03T00:00:00.000Z".into();
    e.provider = NormalizedEventProvider::Claude;
    e.kind = kind;
    e.turn_id = Some(turn.into());
    e
}

fn plan(id: &str, turn: &str, contents: &[&str]) -> NormalizedEvent {
    let mut e = base(NormalizedEventKind::Plan, id, turn);
    e.plan_entries = Some(
        contents
            .iter()
            .map(|c| PlanEntryRecord {
                content: (*c).into(),
                status: PlanEntryState::Pending,
                priority: None,
            })
            .collect(),
    );
    e
}

fn forward_plan(events: &[NormalizedEvent]) -> Option<SessionPlan> {
    let mut plan: Option<SessionPlan> = None;
    let mut turns = std::collections::HashSet::new();
    for ev in events {
        if let Some(p) = plan.as_mut() {
            if vst_types::plan_turn_counts(ev) && turns.insert(ev.turn_id.clone().unwrap()) {
                p.turns_since_plan += 1;
            }
        }
        if ev.kind == NormalizedEventKind::SessionBreak {
            plan = None;
        } else if let Some(p) = plan_projection(ev) {
            plan = p;
            turns.clear();
        }
    }
    plan
}

fn check_parity(s: &vst_store::transcript::TranscriptStore) -> Option<SessionPlan> {
    let live_rows: Vec<NormalizedEvent> = s
        .read_all()
        .into_iter()
        .filter(|e| e.superseded != Some(true))
        .collect();
    let last = s.last_meta().plan;
    assert_eq!(last, forward_plan(&live_rows), "last_meta == forward fold");
    last
}

#[test]
fn newest_top_level_plan_wins() {
    let dir = tempfile::tempdir().unwrap();
    let mut s = open_transcript_store(dir.path(), SID).unwrap();
    assert_eq!(check_parity(&s), None);
    s.append(&mut plan("p1", "t1", &["a"]));
    s.append(&mut base(NormalizedEventKind::Text, "x", "t1"));
    s.append(&mut plan("p2", "t1", &["a", "b"]));
    let got = check_parity(&s).expect("plan");
    assert_eq!(got.event_id, "p2");
    assert_eq!(got.entries.len(), 2);
}

#[test]
fn subagent_plan_rows_are_ignored() {
    let dir = tempfile::tempdir().unwrap();
    let mut s = open_transcript_store(dir.path(), SID).unwrap();
    s.append(&mut plan("top", "t1", &["a"]));
    let mut sub = plan("sub", "t1", &["sub-step"]);
    sub.parent_tool_use_id = Some("toolu_1".into());
    s.append(&mut sub);
    assert_eq!(check_parity(&s).unwrap().event_id, "top");
}

#[test]
fn a_clear_row_yields_none() {
    let dir = tempfile::tempdir().unwrap();
    let mut s = open_transcript_store(dir.path(), SID).unwrap();
    s.append(&mut plan("p1", "t1", &["a"]));
    s.append(&mut plan("clear", "t1", &[]));
    assert_eq!(check_parity(&s), None);
}

#[test]
fn no_plan_is_found_across_a_session_break() {
    let dir = tempfile::tempdir().unwrap();
    let mut s = open_transcript_store(dir.path(), SID).unwrap();
    s.append(&mut plan("old", "t1", &["a"]));
    s.append(&mut base(NormalizedEventKind::SessionBreak, "brk", "brk"));
    assert_eq!(check_parity(&s), None);
    s.append(&mut plan("new", "t2", &["z"]));
    assert_eq!(check_parity(&s).unwrap().event_id, "new");
}

#[test]
fn superseded_plan_rows_are_excluded() {
    let dir = tempfile::tempdir().unwrap();
    let mut s = open_transcript_store(dir.path(), SID).unwrap();
    s.append(&mut base(NormalizedEventKind::User, "u1", "t1"));
    s.append(&mut plan("p1", "t1", &["keep"]));
    s.append(&mut base(NormalizedEventKind::User, "u2", "t2"));
    s.append(&mut plan("p2", "t2", &["gone"]));
    let seq = s.first_seq_of_turn("t2").expect("turn t2 has rows");
    s.hide_from(seq, "r1").unwrap();
    let got = check_parity(&s).expect("older plan survives");
    assert_eq!(got.event_id, "p1");
}

#[test]
fn turns_since_plan_counts_distinct_top_level_user_turns_after_the_plan() {
    let dir = tempfile::tempdir().unwrap();
    let mut s = open_transcript_store(dir.path(), SID).unwrap();
    s.append(&mut base(NormalizedEventKind::User, "u0", "t0"));
    s.append(&mut plan("p1", "t1", &["a"]));
    assert_eq!(check_parity(&s).unwrap().turns_since_plan, 0);
    s.append(&mut base(NormalizedEventKind::User, "u1", "t1"));
    s.append(&mut base(NormalizedEventKind::User, "u1b", "t1")); // steer: same turn
    let mut silent = base(NormalizedEventKind::User, "us", "ts");
    silent.silent = Some(true);
    s.append(&mut silent);
    let mut nested = base(NormalizedEventKind::User, "un", "tn");
    nested.parent_tool_use_id = Some("toolu_1".into());
    s.append(&mut nested);
    s.append(&mut base(NormalizedEventKind::User, "u2", "t2"));
    assert_eq!(check_parity(&s).unwrap().turns_since_plan, 2);
    // A new plan row resets the count.
    s.append(&mut plan("p2", "t2", &["a", "b"]));
    assert_eq!(check_parity(&s).unwrap().turns_since_plan, 0);
}
