//! "Did the agent write this?" Pure: no files, no git.
//!
//! A snapshot pair holds everyone's edits. Starting from the old content and
//! applying only the agent's own tool diffs must reproduce the new content; if
//! it does not, someone else had a hand in it (you, another agent, a formatter,
//! a script) or a diff is missing or cut. Every doubt answers "no", which only
//! leaves a file unticked, never loses one.

/// A file's git mode and bytes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Content {
    pub mode: u32,
    pub bytes: Vec<u8>,
}

const NEW_FILE_MODE: u32 = 0o100_644;

/// What the agent did to one file.
#[derive(Clone, PartialEq, Eq)]
pub enum Step {
    Edit {
        /// `None` or empty = the whole file was written.
        old_text: Option<String>,
        new_text: String,
        /// 1-based line where `old_text` starts, if known.
        old_start: Option<u32>,
    },
    Delete,
}

/// One entry of a turn's log, in call order. Paths are root-relative.
#[derive(Clone, PartialEq, Eq)]
pub enum Op {
    Change { path: String, step: Step },
    Move { from: String, to: String },
}

/// The history of the file now at `path`: the path it had when the turn began,
/// and the steps applied to it since.
pub fn lineage(ops: &[Op], path: &str) -> (String, Vec<Step>) {
    let mut name = path;
    let mut steps = Vec::new();
    for op in ops.iter().rev() {
        match op {
            Op::Move { from, to } if to == name => name = from,
            // Moved away: nothing is left under this name.
            Op::Move { from, .. } if from == name => steps.push(Step::Delete),
            Op::Change { path, step } if path == name => steps.push(step.clone()),
            _ => {}
        }
    }
    steps.reverse();
    (name.to_string(), steps)
}

/// Whether applying `steps` to `before` gives exactly `after` (`None` = no file).
pub fn explained(before: Option<&Content>, after: Option<&Content>, steps: &[Step]) -> bool {
    let mut current = before.cloned();
    for step in steps {
        match step {
            Step::Delete => current = None,
            Step::Edit {
                old_text,
                new_text,
                old_start,
            } => {
                let old = old_text.as_deref().unwrap_or_default();
                let applied = apply_edit(current, old, new_text, *old_start);
                if applied.is_none() {
                    return false;
                }
                current = applied;
            }
        }
    }
    current.as_ref() == after
}

/// `None` when the edit does not fit the content.
fn apply_edit(
    current: Option<Content>,
    old: &str,
    new: &str,
    old_start: Option<u32>,
) -> Option<Content> {
    if old.is_empty() {
        // Writing a whole file says nothing about what it overwrote.
        return current.is_none().then(|| Content {
            mode: NEW_FILE_MODE,
            bytes: new.as_bytes().to_vec(),
        });
    }
    let Content { mode, bytes } = current?;
    let text = String::from_utf8(bytes).ok()?;
    let found: Vec<usize> = text.match_indices(old).map(|(at, _)| at).collect();
    if found.is_empty() {
        return None;
    }
    let replaced = match old_start {
        Some(line) => {
            let line_of = |at: usize| 1 + text[..at].matches('\n').count();
            let at = *found
                .iter()
                .min_by_key(|at| line_of(**at).abs_diff(line as usize))?;
            format!("{}{new}{}", &text[..at], &text[at + old.len()..])
        }
        // One occurrence, or a replace-all.
        None => text.replace(old, new),
    };
    Some(Content {
        mode,
        bytes: replaced.into_bytes(),
    })
}
