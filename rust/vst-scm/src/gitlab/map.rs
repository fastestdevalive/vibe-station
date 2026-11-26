//! GitLab MR state → shared `PrData` mapping.

use crate::github::{AccountMergedOutcome, PrData};

#[derive(serde::Deserialize)]
pub struct RestMr {
    pub iid: i64,
    pub title: String,
    pub state: String,
    pub draft: bool,
    pub web_url: String,
    pub source_project_id: i64,
    pub target_project_id: i64,
}

pub fn map_mr(mr: &RestMr, skip_forks: bool) -> Option<AccountMergedOutcome> {
    if skip_forks
        && mr.source_project_id != 0
        && mr.source_project_id != mr.target_project_id
    {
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