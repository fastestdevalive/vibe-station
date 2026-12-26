//! The one-line preview of the agent's latest message (`lastLine`).
//!
//! Pure. [`LineBuffer`] puts the message back together from its stream deltas
//! and [`plain_line`] turns it into a line of plain text. The text is the
//! agent's own reply: never log it.

use vst_types::NormalizedEvent;

/// How much of a message is kept; the line is its first visible one.
const BUF_MAX: usize = 4 * 1024;
const LINE_MAX_CHARS: usize = 200;

/// The head of the message currently streaming.
#[derive(Default)]
pub(super) struct LineBuffer {
    turn_id: Option<String>,
    message_id: Option<String>,
    /// A tool call, thinking, plan or steer followed the buffered text.
    broken: bool,
    buf: String,
}

impl LineBuffer {
    /// A tool call, thinking, plan or steer: without message ids, the next
    /// text is a new message.
    pub(super) fn break_message(&mut self) {
        self.broken = true;
    }

    /// Take one assistant text delta. Returns the line to report, if any.
    pub(super) fn push(&mut self, ev: &NormalizedEvent) -> Option<String> {
        let same_turn = self.turn_id == ev.turn_id;
        let continues = match (&self.message_id, &ev.native_message_id) {
            (Some(a), Some(b)) => a == b,
            // This adapter ids its messages, so id-less text is a notice.
            (Some(_), None) => return None,
            (None, Some(_)) => false,
            (None, None) => same_turn && !self.broken,
        };
        if !continues {
            self.buf.clear();
            self.message_id.clone_from(&ev.native_message_id);
            self.broken = false;
        }
        self.turn_id.clone_from(&ev.turn_id);
        let text = ev.text.as_deref().unwrap_or_default();
        let mut end = text.len().min(BUF_MAX.saturating_sub(self.buf.len()));
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        self.buf.push_str(&text[..end]);
        plain_line(&self.buf)
    }
}

/// The first non-empty line of markdown `md` as plain text, at most
/// [`LINE_MAX_CHARS`] characters.
pub(super) fn plain_line(md: &str) -> Option<String> {
    let mut fenced = false;
    for raw in md.lines() {
        let line = raw.trim();
        if line.starts_with("```") || line.starts_with("~~~") {
            fenced = !fenced;
            continue;
        }
        let text = if fenced {
            line.to_string()
        } else if is_table_separator(line) {
            continue;
        } else {
            let line = strip_markers(line);
            let (masked, spans) = mask_code_spans(line);
            let mut text = strip_links(&masked);
            for mark in ["**", "__", "~~", "`"] {
                text = text.replace(mark, "");
            }
            text = strip_emphasis(&text);
            if line.starts_with('|') {
                text = text.replace('|', " ");
            }
            unmask(&text, &spans)
        };
        let words = text.split_whitespace().collect::<Vec<_>>().join(" ");
        let out: String = words
            .chars()
            .filter(|c| !c.is_control())
            .take(LINE_MAX_CHARS)
            .collect();
        let out = out.trim_end();
        // A bare rule or marker (`---` still streaming, `#`) is not a line.
        if !out.chars().all(|c| "-*_#>+ ".contains(c)) {
            return Some(out.to_string());
        }
    }
    None
}

/// Code spans stand in as one Plane 16 private-use character each, so that no
/// markdown rule touches their text.
const MASK: u32 = 0x10_0000;

fn mask_code_spans(line: &str) -> (String, Vec<&str>) {
    let ticks = |s: &str| s.len() - s.trim_start_matches('`').len();
    let mut out = String::new();
    let mut spans = Vec::new();
    let mut rest = line;
    while let Some(open) = rest.find('`') {
        let n = ticks(&rest[open..]);
        let after = &rest[open + n..];
        // The closing run has exactly as many backticks as the opening one.
        let mut from = 0;
        let close = loop {
            let Some(at) = after[from..].find('`').map(|k| from + k) else {
                break None;
            };
            let len = ticks(&after[at..]);
            if len == n {
                break Some(at);
            }
            from = at + len;
        };
        match (close, char::from_u32(MASK + spans.len() as u32)) {
            (Some(close), Some(mask)) => {
                out.push_str(&rest[..open]);
                out.push(mask);
                spans.push(&after[..close]);
                rest = &after[close + n..];
            }
            _ => {
                out.push_str(&rest[..open + n]);
                rest = after;
            }
        }
    }
    out.push_str(rest);
    (out, spans)
}

fn unmask(text: &str, spans: &[&str]) -> String {
    let mut out = String::new();
    for c in text.chars() {
        let span = (c as u32)
            .checked_sub(MASK)
            .and_then(|i| spans.get(i as usize));
        match span {
            Some(span) => out.push_str(span),
            None => out.push(c),
        }
    }
    out
}

fn is_table_separator(line: &str) -> bool {
    line.contains('|')
        && line.contains('-')
        && line.chars().all(|c| matches!(c, '|' | '-' | ':' | ' '))
}

/// Drop leading quote, heading, list and task markers.
fn strip_markers(mut line: &str) -> &str {
    loop {
        let heading = line.trim_start_matches('#');
        let number = line.trim_start_matches(|c: char| c.is_ascii_digit());
        let rest = if let Some(r) = line.strip_prefix('>') {
            r
        } else if heading.len() < line.len() && (heading.is_empty() || heading.starts_with(' ')) {
            heading
        } else if let Some(r) = ["- ", "* ", "+ ", "[ ] ", "[x] ", "[X] "]
            .iter()
            .find_map(|m| line.strip_prefix(m))
        {
            r
        } else if let Some(r) = number
            .strip_prefix(". ")
            .or_else(|| number.strip_prefix(") "))
            .filter(|_| number.len() < line.len())
        {
            r
        } else {
            return line;
        };
        line = rest.trim_start();
    }
}

/// `[text](url)` and `![alt](url)` become their text.
fn strip_links(line: &str) -> String {
    let mut out = String::new();
    let mut rest = line;
    while let Some(open) = rest.find('[') {
        let (before, from) = rest.split_at(open);
        let link = closing(from, '[', ']').and_then(|mid| {
            let url = &from[mid + 1..];
            let close = url.starts_with('(').then(|| closing(url, '(', ')'))??;
            Some((&from[1..mid], &url[close + 1..]))
        });
        match link {
            Some((text, after)) => {
                out.push_str(before.strip_suffix('!').unwrap_or(before));
                // The text may hold an image of its own.
                out.push_str(&strip_links(text));
                rest = after;
            }
            None => {
                out.push_str(before);
                out.push('[');
                rest = &from[1..];
            }
        }
    }
    out.push_str(rest);
    out
}

/// Where the bracket that `s` starts with is closed.
fn closing(s: &str, open: char, close: char) -> Option<usize> {
    let mut depth = 0;
    s.char_indices().find_map(|(i, c)| {
        if c == open {
            depth += 1;
        } else if c == close {
            depth -= 1;
        }
        (depth == 0).then_some(i)
    })
}

/// Drop single `*` / `_` that pair up around a word or phrase, so that
/// `snake_case`, `*.rs` and `2 * 3` survive.
fn strip_emphasis(line: &str) -> String {
    let chars: Vec<char> = line.chars().collect();
    let at = |i: usize| chars.get(i).copied();
    let inside = |c: Option<char>| c.is_some_and(|c| !c.is_whitespace());
    let outside = |c: Option<char>| !c.is_some_and(char::is_alphanumeric);
    let mut drop = vec![false; chars.len()];
    for mark in ['*', '_'] {
        let mut open = None;
        for (i, _) in chars.iter().enumerate().filter(|(_, c)| **c == mark) {
            let before = i.checked_sub(1).and_then(at);
            match open {
                Some(start) if inside(before) && outside(at(i + 1)) => {
                    drop[start] = true;
                    drop[i] = true;
                    open = None;
                }
                _ if outside(before) && inside(at(i + 1)) => open = Some(i),
                _ => {}
            }
        }
    }
    chars
        .into_iter()
        .zip(drop)
        .filter_map(|(c, dropped)| (!dropped).then_some(c))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain_line_table() {
        let cases = [
            ("\n\n## Done *editing*", Some("Done editing")),
            ("> - [x] **Fixed** `a.rs`", Some("Fixed a.rs")),
            (
                "2) see [the docs](http://x/a_(b)) now",
                Some("see the docs now"),
            ),
            ("![shot](a.png) ~~old~~ __new__", Some("shot old new")),
            (
                "keep snake_case, 2 * 3 and *.rs",
                Some("keep snake_case, 2 * 3 and *.rs"),
            ),
            ("---\n| a | b |\n", Some("a b")),
            ("|---|:--|\n| c |", Some("c")),
            ("```bash\n# run  it\n```", Some("# run it")),
            ("a\u{1b}\tb | c", Some("a b | c")),
            ("***\n\n- - -\n```\n```\n#", None),
            ("`__init__.py` updated", Some("__init__.py updated")),
            ("Edited `**/*.ts` globs", Some("Edited **/*.ts globs")),
            ("Run `ls *.rs` then `x**2`", Some("Run ls *.rs then x**2")),
            ("see [``a`b``](u) **`c_`**", Some("see a`b c_")),
            ("Fixed [WIP] see [docs](u)", Some("Fixed [WIP] see docs")),
            ("[![CI](a.png)](http://x) ok", Some("CI ok")),
            ("Use `a` [1] and [x](y)", Some("Use a [1] and x")),
            ("-", None),
            ("--\n*\n>\n## \nText", Some("Text")),
        ];
        for (md, want) in cases {
            assert_eq!(plain_line(md).as_deref(), want, "{md:?}");
        }
        let long = "é".repeat(300);
        assert_eq!(plain_line(&long), Some("é".repeat(200)));
    }
}
