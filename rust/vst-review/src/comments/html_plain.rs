//! HTML source to the plain text a reader sees, line by line.
//!
//! The `html` comment surface quotes RENDERED text (tags and attributes are not
//! in the quote) while the file holds HTML source. Anchoring therefore compares
//! the quote against this plain form, with every whitespace character ignored
//! on both sides: `<td>a</td><td>b</td>` has no space in the text corpus where
//! the reader sees one, and a line break inside a tag adds one the reader does
//! not see.
//!
//! Uses `html5ever`'s tokenizer (not the tree builder), which decodes all HTML
//! entities and reports source line numbers. Text inside `script`, `style`,
//! `template`, `noscript` and the document `title` is dropped, along with tags,
//! comments and doctypes. An SVG `title` is kept.
//!
//! Some page text is not in the static text at all: a script may build it from
//! a string literal in the source (`{name: "p95 latency"}`). [`literal_span`]
//! is the fallback for that case: the whitespace-stripped quote must be at
//! least [`MIN_LITERAL_CHARS`] characters and occur exactly once in the
//! whitespace-stripped raw source.

use std::cell::{Cell, RefCell};

use html5ever::tendril::StrTendril;
use html5ever::tokenizer::states::RawKind;
use html5ever::tokenizer::{
    BufferQueue, CharacterTokens, TagKind, Token, TokenSink, TokenSinkResult, Tokenizer,
    TokenizerOpts,
};
use vst_types::comment_anchor::LineSpan;

/// Maximum HTML source size anchored for the `html` surface (10 MB).
pub const MAX_HTML_BYTES: u64 = 10 * 1024 * 1024;
/// Shortest whitespace-stripped quote allowed to match a raw-file literal.
pub const MIN_LITERAL_CHARS: usize = 8;

struct PlainSink {
    skip_depth: Cell<usize>,
    svg_depth: Cell<usize>,
    lines: RefCell<Vec<(u32, String)>>,
}

impl PlainSink {
    fn new() -> Self {
        PlainSink {
            skip_depth: Cell::new(0),
            svg_depth: Cell::new(0),
            lines: RefCell::new(Vec::new()),
        }
    }

    fn push_text(&self, text: &str, line: u32) {
        if text.is_empty() {
            return;
        }
        // Newlines are line breaks in the source; decoded newlines are
        // whitespace too and are ignored by the corpus.
        let cleaned: String = text.chars().filter(|c| !matches!(c, '\n' | '\r')).collect();
        if cleaned.is_empty() {
            return;
        }
        let mut lines = self.lines.borrow_mut();
        match lines.last_mut() {
            Some((last_line, buf)) if *last_line == line => buf.push_str(&cleaned),
            _ => lines.push((line, cleaned)),
        }
    }

    fn is_skipped(name: &str) -> bool {
        matches!(name, "script" | "style" | "template" | "noscript")
    }
}

impl TokenSink for PlainSink {
    type Handle = ();

    fn process_token(&self, token: Token, line_number: u64) -> TokenSinkResult<()> {
        let line = u32::try_from(line_number).unwrap_or(u32::MAX);
        match token {
            CharacterTokens(text) => {
                if self.skip_depth.get() == 0 {
                    self.push_text(&text, line);
                }
            }
            Token::TagToken(tag) => {
                let name: &str = tag.name.as_ref();
                if name == "svg" && !tag.self_closing {
                    let depth = self.svg_depth.get();
                    self.svg_depth.set(match tag.kind {
                        TagKind::StartTag => depth.saturating_add(1),
                        TagKind::EndTag => depth.saturating_sub(1),
                    });
                }
                let document_title = name == "title" && self.svg_depth.get() == 0;
                if !Self::is_skipped(name) && !document_title {
                    return TokenSinkResult::Continue;
                }
                match tag.kind {
                    TagKind::StartTag => {
                        self.skip_depth.set(self.skip_depth.get().saturating_add(1));
                        match name {
                            // Raw-text elements: their content must not be
                            // tokenized as markup (a `</script>` string inside
                            // script text would otherwise confuse skip depth).
                            "script" => return TokenSinkResult::RawData(RawKind::ScriptData),
                            "style" => return TokenSinkResult::RawData(RawKind::Rawtext),
                            "title" => return TokenSinkResult::RawData(RawKind::Rcdata),
                            _ => {}
                        }
                    }
                    TagKind::EndTag => {
                        let depth = self.skip_depth.get();
                        if depth > 0 {
                            self.skip_depth.set(depth - 1);
                        }
                    }
                }
            }
            _ => {}
        }
        TokenSinkResult::Continue
    }
}

/// Plain text of each source line: `(1-based line number, text)`.
///
/// Tags, comments, doctypes and the contents of `script`, `style`, `template`
/// and `noscript` are dropped. Entities are decoded. Lines with only
/// whitespace are omitted; callers compare with all whitespace stripped.
pub fn html_plain_lines(source: &str) -> Vec<(u32, String)> {
    let sink = PlainSink::new();
    let tokenizer = Tokenizer::new(sink, TokenizerOpts::default());
    let input = BufferQueue::default();
    input.push_back(StrTendril::from(source));
    let _ = tokenizer.feed(&input);
    tokenizer.end();
    let mut lines = tokenizer.sink.lines.take();
    lines.retain(|(_, text)| !text.trim().is_empty());
    lines
}

fn strip_ws(s: &str) -> String {
    s.chars().filter(|c| !c.is_whitespace()).collect()
}

fn line_at(starts: &[(usize, u32)], offset: usize) -> u32 {
    let idx = starts.partition_point(|(o, _)| *o <= offset);
    idx.checked_sub(1)
        .and_then(|i| starts.get(i))
        .map_or(1, |(_, l)| *l)
}

/// Locate a whitespace-stripped quote that occurs exactly once in the raw
/// source and is at least [`MIN_LITERAL_CHARS`] characters long. Returns the
/// source line span of the literal.
pub fn literal_span(source: &str, quote: &str) -> Option<LineSpan> {
    let needle = strip_ws(quote);
    if needle.chars().count() < MIN_LITERAL_CHARS {
        return None;
    }
    let mut stripped = String::with_capacity(source.len());
    let mut starts: Vec<(usize, u32)> = Vec::new();
    let mut line = 1u32;
    let mut chars = source.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\r' => {
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
                line = line.saturating_add(1);
            }
            '\n' => line = line.saturating_add(1),
            c if c.is_whitespace() => {}
            c => {
                if starts.last().map_or(true, |(_, l)| *l != line) {
                    starts.push((stripped.len(), line));
                }
                stripped.push(c);
            }
        }
    }
    let mut first: Option<usize> = None;
    let mut from = 0;
    while let Some(rel) = stripped[from..].find(&needle) {
        let off = from + rel;
        if first.is_some() {
            return None;
        }
        first = Some(off);
        from = off + stripped[off..].chars().next().map_or(1, char::len_utf8);
    }
    let off = first?;
    Some(LineSpan {
        start: line_at(&starts, off),
        end: line_at(&starts, off + needle.len() - 1),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_text_drops_skipped_elements_and_keeps_source_lines() {
        let src = "<html>\n<body>\n  <p>Hello &amp; welcome</p>\n  <script>const msg = \"hidden text\";</script>\n  <style>.x { content: \"hidden too\"; }</style>\n  <template><p>template text</p></template>\n  <noscript>noscript text</noscript>\n  <p>Last line</p>\n</body>\n</html>\n";
        let lines = html_plain_lines(src);
        let text_of = |n: u32| {
            lines
                .iter()
                .find(|(line, _)| *line == n)
                .map(|(_, t)| t.as_str())
        };
        assert_eq!(text_of(3), Some("  Hello & welcome"));
        assert_eq!(text_of(8), Some("  Last line"));
        let all: String = lines.iter().map(|(_, t)| t.as_str()).collect();
        assert!(!all.contains("hidden text"));
        assert!(!all.contains("hidden too"));
        assert!(!all.contains("template text"));
        assert!(!all.contains("noscript text"));
        assert!(!all.contains("Hello &amp;"));
    }

    #[test]
    fn minified_cells_have_no_space_but_whitespace_is_ignored_by_matching() {
        let src = "<table><tr><td>north region</td><td>south region</td></tr></table>";
        let lines = html_plain_lines(src);
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0].0, 1);
        assert_eq!(lines[0].1, "north regionsouth region");
        let corpus = crate::comments::anchor::Corpus::from_lines_unspaced(
            lines.iter().map(|(n, t)| (*n, t.as_str())),
        );
        let probe = crate::comments::anchor::Probe {
            quote: "north region\n  south region",
            prefix: "",
            suffix: "",
            occurrence: 0,
            hint: None,
        };
        assert_eq!(
            crate::comments::anchor::locate_unspaced(&corpus, &probe),
            Some(LineSpan { start: 1, end: 1 })
        );
    }

    #[test]
    fn raw_literal_is_unique_long_enough_and_maps_to_its_line() {
        let src = "<body>\n<p>Static text</p>\n<script>\nconst d = [{ name: \"p95 latency\" }];\n</script>\n</body>\n";
        assert_eq!(
            literal_span(src, "p95 latency"),
            Some(LineSpan { start: 4, end: 4 })
        );
        assert_eq!(literal_span(src, "tag42"), None, "under 8 chars");
        let duplicated = "<script>x = \"p95 latency\"; y = \"p95 latency\";</script>";
        assert_eq!(literal_span(duplicated, "p95 latency"), None);
        // Whitespace is ignored on both sides.
        assert_eq!(
            literal_span(src, "p95\n  latency"),
            Some(LineSpan { start: 4, end: 4 })
        );
    }
}
