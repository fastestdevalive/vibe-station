//! GitLab MR state → shared `PrData` mapping.

use crate::outcome::{AccountMergedOutcome, ForgePrState, PrData};

#[derive(serde::Deserialize)]
pub struct RestMr {
    pub iid: i64,
    #[serde(default)]
    pub title: String,
    pub state: String,
    #[serde(default)]
    pub draft: bool,
    // Required per row: a row without its link is malformed and skipped.
    pub web_url: String,
    // Required per row: a row missing project ids is malformed and skipped
    // by the caller instead of silently bypassing the fork check.
    pub source_project_id: i64,
    pub target_project_id: i64,
}

pub fn map_mr(mr: &RestMr) -> Option<AccountMergedOutcome> {
    // Fork MRs (source project differs from target) are not this repo's MR.
    if mr.source_project_id != 0 && mr.source_project_id != mr.target_project_id {
        return None;
    }
    // `locked` is the short window while a merge is being performed.
    let state = match mr.state.as_str() {
        "merged" => ForgePrState::Merged,
        "opened" | "locked" => ForgePrState::Open,
        _ => ForgePrState::Closed,
    };
    Some(AccountMergedOutcome::Pr(PrData {
        number: mr.iid,
        url: mr.web_url.clone(),
        title: mr.title.clone(),
        state,
        draft: mr.draft,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mr_states_map_to_forge_states() {
        for (state, expected) in [
            ("merged", ForgePrState::Merged),
            ("opened", ForgePrState::Open),
            ("locked", ForgePrState::Open),
            ("closed", ForgePrState::Closed),
            ("something-new", ForgePrState::Closed),
        ] {
            let mr = RestMr {
                iid: 1,
                title: String::new(),
                state: state.into(),
                draft: true,
                web_url: "https://gitlab.com/a/b/-/merge_requests/1".into(),
                source_project_id: 1,
                target_project_id: 1,
            };
            match map_mr(&mr) {
                Some(AccountMergedOutcome::Pr(data)) => {
                    assert_eq!(data.state, expected, "{state}");
                    assert!(data.draft);
                }
                other => panic!("expected Pr, got {other:?}"),
            }
        }
    }
}
