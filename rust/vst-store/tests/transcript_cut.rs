//! Every case of the shared fixture for the page-start chooser (also run by the
//! web and mobile implementations).

use serde::Deserialize;
use vst_store::transcript_cut::{choose_cut_start, CutRow};
use vst_types::NormalizedEventKind;

#[derive(Deserialize)]
struct Fixture {
    cases: Vec<Case>,
}

#[derive(Deserialize)]
struct Case {
    name: String,
    rows: Vec<FixtureRow>,
    f: i64,
    h: i64,
    expected: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FixtureRow {
    log_seq: i64,
    kind: NormalizedEventKind,
    turn_id: Option<String>,
    tool_id: Option<String>,
    parent_tool_use_id: Option<String>,
    #[serde(default)]
    silent: bool,
}

#[test]
fn shared_cut_cases() {
    let fixture: Fixture =
        serde_json::from_str(include_str!("fixtures/transcript_cut_cases.json")).unwrap();
    assert!(!fixture.cases.is_empty());
    for case in fixture.cases {
        let index = |seq: i64| {
            case.rows
                .iter()
                .position(|r| r.log_seq == seq)
                .unwrap_or_else(|| panic!("{}: no row with logSeq {seq}", case.name))
        };
        let rows: Vec<CutRow> = case
            .rows
            .iter()
            .map(|r| CutRow {
                kind: r.kind,
                turn_id: r.turn_id.clone(),
                tool_id: r.tool_id.clone(),
                parent_tool_use_id: r.parent_tool_use_id.clone(),
                silent: r.silent,
            })
            .collect();
        let chosen = choose_cut_start(&rows, index(case.f), index(case.h));
        assert_eq!(case.rows[chosen].log_seq, case.expected, "{}", case.name);
    }
}
