//! GitLab MR state → shared `PrData` mapping.

use crate::outcome::{AccountMergedOutcome, PrData};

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
    let merged = mr.state == "merged";
    let state = if mr.state == "opened" {
        "open"
    } else {
        "closed"
    };
    Some(AccountMergedOutcome::Pr(PrData {
        number: mr.iid,
        url: mr.web_url.clone(),
        title: mr.title.clone(),
        state: state.to_string(),
        merged,
        draft: mr.draft,
    }))
}
