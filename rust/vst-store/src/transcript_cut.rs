//! Pure chooser for the first row of a cut transcript page.
//!
//! Shared contract with the web and mobile clients
//! (`tests/fixtures/transcript_cut_cases.json`). It works on indices, so it
//! knows nothing about seqs or bytes.

use std::collections::HashMap;

use vst_types::{NormalizedEvent, NormalizedEventKind};

/// The fields of one live row that decide where a page may start.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CutRow {
    pub kind: NormalizedEventKind,
    pub turn_id: Option<String>,
    pub tool_id: Option<String>,
    pub parent_tool_use_id: Option<String>,
    pub silent: bool,
}

impl CutRow {
    /// A row that matches no rule and is not content (e.g. a malformed payload),
    /// kept so indices stay aligned with the stored rows.
    #[must_use]
    pub fn opaque() -> Self {
        Self {
            kind: NormalizedEventKind::Status,
            turn_id: None,
            tool_id: None,
            parent_tool_use_id: None,
            silent: false,
        }
    }
}

impl From<&NormalizedEvent> for CutRow {
    fn from(ev: &NormalizedEvent) -> Self {
        Self {
            kind: ev.kind,
            turn_id: ev.turn_id.clone(),
            tool_id: ev.tool_id.clone(),
            parent_tool_use_id: ev.parent_tool_use_id.clone(),
            silent: ev.silent == Some(true),
        }
    }
}

fn is_content(kind: NormalizedEventKind) -> bool {
    use NormalizedEventKind as K;
    matches!(
        kind,
        K::User | K::Text | K::Thinking | K::ToolUse | K::ToolResult | K::Error | K::SessionBreak
    )
}

/// The index in `f..=h` where the page should start. `rows` is ascending and
/// ends at the page end; rows before `f` are context only.
///
/// Precondition: `f <= h < rows.len()`. Order: lowest non-silent `user` row;
/// else lowest top-level text-run start that splits no tool pair; else lowest
/// top-level `tool_use` that splits no tool pair; else `f`.
#[must_use]
pub fn choose_cut_start(rows: &[CutRow], f: usize, h: usize) -> usize {
    // Nearest earlier content row of each index.
    let mut prev_content = Vec::with_capacity(rows.len());
    let mut last_content = None;
    // For each `tool_result`: index of its `tool_use`, `None` when unknown.
    let mut tool_uses: HashMap<&str, usize> = HashMap::new();
    let mut result_use: Vec<Option<Option<usize>>> = Vec::with_capacity(rows.len());
    for (i, row) in rows.iter().enumerate() {
        prev_content.push(last_content);
        if is_content(row.kind) {
            last_content = Some(i);
        }
        let mut paired = None;
        if let Some(id) = row.tool_id.as_deref() {
            match row.kind {
                NormalizedEventKind::ToolUse => {
                    tool_uses.insert(id, i);
                }
                NormalizedEventKind::ToolResult => paired = Some(tool_uses.get(id).copied()),
                _ => {}
            }
        }
        result_use.push(paired);
    }

    // split[c]: some result at or after `c` has its `tool_use` before `c`.
    let mut split = vec![false; rows.len()];
    // Lowest `tool_use` index of any result at or after `c`; unknown sorts lowest.
    let mut min_use: Option<Option<usize>> = None;
    for c in (0..rows.len()).rev() {
        if let Some(used) = result_use[c] {
            min_use = Some(min_use.map_or(used, |m| m.min(used)));
        }
        // `None` (unknown `tool_use`) orders below every `Some`.
        split[c] = min_use.is_some_and(|m| m < Some(c));
    }

    let zone = || f..=h.min(rows.len().saturating_sub(1));
    let user = zone().find(|&c| rows[c].kind == NormalizedEventKind::User && !rows[c].silent);
    let text_start = || {
        zone().find(|&c| {
            let row = &rows[c];
            row.kind == NormalizedEventKind::Text
                && row.parent_tool_use_id.is_none()
                && !split[c]
                && prev_content[c].is_some_and(|p| {
                    rows[p].kind != NormalizedEventKind::Text || rows[p].turn_id != row.turn_id
                })
        })
    };
    let tool_use = || {
        zone().find(|&c| {
            rows[c].kind == NormalizedEventKind::ToolUse
                && rows[c].parent_tool_use_id.is_none()
                && !split[c]
        })
    };
    user.or_else(text_start).or_else(tool_use).unwrap_or(f)
}
