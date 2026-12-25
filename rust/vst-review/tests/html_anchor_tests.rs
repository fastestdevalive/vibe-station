//! 2A.T1: HTML surface anchoring — minified/pretty HTML, duplicate context,
//! script-literal line lookup, generated text, and edits moving/removing quotes.

mod common;

use std::path::Path;
use std::sync::Arc;

use common::{text_body, Env};
use serde_json::json;
use vst_fswatch::path_watcher::{DirBackend, PathWatcher, WatchEvent};
use vst_review::comments::html_plain::{html_plain_lines, MAX_HTML_BYTES};
use vst_review::ReviewHandle;
use vst_types::artifacts::ScopeKey;
use vst_types::comment_anchor::AnchorState;
use vst_types::rest::comment_threads::{CreateCommentThreadBody, RenderCommentThreadsBody};
use vst_types::{CommentTarget, CommentThread};

struct Null;
impl DirBackend for Null {
    fn watch_dir(&self, _: &Path) -> Result<(), String> {
        Ok(())
    }
    fn unwatch_dir(&self, _: &Path) {}
}

fn null_watcher(limit: usize) -> PathWatcher {
    PathWatcher::with_backend(|_| Arc::new(Null) as Arc<dyn DirBackend>, limit)
}

fn changed(path: &Path, scope: &ScopeKey) -> WatchEvent {
    WatchEvent::PathChanged {
        scope: scope.clone(),
        path: path.to_path_buf(),
    }
}

fn html_body(id: &str, path: &str, quote: &str) -> CreateCommentThreadBody {
    html_target(id, path, "repo", quote, "", "")
}

fn html_target(
    id: &str,
    path: &str,
    path_kind: &str,
    quote: &str,
    prefix: &str,
    suffix: &str,
) -> CreateCommentThreadBody {
    text_body(
        id,
        json!({
            "kind": "text", "surface": "html", "path": path, "pathKind": path_kind,
            "quote": quote, "prefix": prefix, "suffix": suffix, "occurrence": 0
        }),
    )
}

/// The lines the daemon gave a new comment.
fn lines(t: &CommentThread) -> Option<(u32, u32)> {
    match &t.target {
        CommentTarget::Text(x) => x.lines.map(|l| (l.start, l.end)),
        other => panic!("not a text target: {other:?}"),
    }
}

fn anchor(t: &CommentThread) -> (AnchorState, Option<&str>, Option<(u32, u32)>) {
    t.anchor
        .as_ref()
        .map_or((AnchorState::Anchored, None, None), |a| {
            (
                a.state,
                a.reason.as_deref(),
                a.lines.map(|l| (l.start, l.end)),
            )
        })
}

async fn create(
    review: &ReviewHandle,
    scope: &ScopeKey,
    body: CreateCommentThreadBody,
) -> CommentThread {
    review.create_comment_thread(scope, body).await.unwrap().0
}

async fn row(review: &ReviewHandle, id: &str) -> CommentThread {
    review.comment_thread(id).await.unwrap()
}

const GENERATED: (AnchorState, Option<&str>, Option<(u32, u32)>) =
    (AnchorState::CantCheck, Some("generated"), None);

#[tokio::test]
async fn minified_and_pretty_html_anchor_to_source_lines() {
    let env = Env::new().await;
    let review = env.review_with(null_watcher(200), vec![env.wt.clone()]);
    std::fs::write(
        env.root().join("report.html"),
        "<!doctype html>\n<html>\n<body>\n  <h1>Quarterly Report</h1>\n  <table><tr><td>north region</td><td>south region</td></tr></table>\n  <p>Tom &amp; Jerry</p>\n</body>\n</html>\n",
    )
    .unwrap();

    // Adjacent cells read as one string with a space, even though the source
    // has no whitespace between the text nodes. Client lines are ignored.
    let b = text_body(
        "c1",
        json!({
            "kind": "text", "surface": "html", "path": "report.html", "pathKind": "repo",
            "lines": {"start": 99, "end": 99}, "quote": "north region\n south region",
            "prefix": "  ", "suffix": "", "occurrence": 0
        }),
    );
    assert_eq!(lines(&create(&review, &env.wt, b).await), Some((5, 5)));

    // Entity decoding and pretty-printed indentation map to the source line.
    let c = create(
        &review,
        &env.wt,
        html_body("c2", "report.html", "Tom & Jerry"),
    )
    .await;
    assert_eq!(lines(&c), Some((6, 6)));

    // Minified one-liner: text from adjacent elements matches across tags.
    std::fs::write(
        env.root().join("minified.html"),
        "<div><p>Hello</p><p>World</p></div>",
    )
    .unwrap();
    let c = create(
        &review,
        &env.wt,
        html_body("c3", "minified.html", "Hello World"),
    )
    .await;
    assert_eq!(lines(&c), Some((1, 1)));
}

#[tokio::test]
async fn duplicates_are_resolved_by_context() {
    let env = Env::new().await;
    let review = env.review_with(null_watcher(200), vec![env.wt.clone()]);
    std::fs::write(
        env.root().join("dups.html"),
        "<p>First duplicate text</p>\n<p>Other</p>\n<p>Second duplicate text</p>\n",
    )
    .unwrap();
    for (id, prefix, line) in [("first", "First ", 1), ("second", "Second ", 3)] {
        let b = html_target(id, "dups.html", "repo", "duplicate text", prefix, "");
        assert_eq!(
            lines(&create(&review, &env.wt, b).await),
            Some((line, line))
        );
    }
}

#[tokio::test]
async fn script_literals_lookup_the_raw_literal_line() {
    let env = Env::new().await;
    let review = env.review_with(null_watcher(200), vec![env.wt.clone()]);
    let src = "<html>\n<body>\n<div id=\"app\"></div>\n<script>\nconst rows = [{ name: \"p95 latency\" }];\nconst short = \"tag42\";\nconst twice = \"dup literal\"; const again = \"dup literal\";\n</script>\n</body>\n</html>\n";
    std::fs::write(env.root().join("script.html"), src).unwrap();

    // The literal is in a skipped script, not in the text corpus.
    assert!(html_plain_lines(src)
        .iter()
        .all(|(_, t)| !t.contains("p95 latency")));
    let c = create(
        &review,
        &env.wt,
        html_body("lit", "script.html", "p95 latency"),
    )
    .await;
    assert_eq!(lines(&c), Some((5, 5)));

    // Under 8 characters, or twice in the raw file: not a literal match.
    for (id, quote) in [("short", "tag42"), ("twice", "dup literal")] {
        let c = create(&review, &env.wt, html_body(id, "script.html", quote)).await;
        assert_eq!(lines(&c), None);
    }
    review.flush_reanchor().await;
    for id in ["short", "twice"] {
        assert_eq!(anchor(&row(&review, id).await), GENERATED);
    }
}

#[tokio::test]
async fn generated_text_on_an_already_watched_file_is_cant_check() {
    let env = Env::new().await;
    let review = env.review_with(null_watcher(200), vec![env.wt.clone()]);
    std::fs::write(
        env.root().join("report.html"),
        "<html><body><p>Static report text</p></body></html>\n",
    )
    .unwrap();
    create(
        &review,
        &env.wt,
        html_body("static", "report.html", "Static report text"),
    )
    .await;
    review.sync_watches(&env.wt).await;
    review.flush_reanchor().await;

    let c = create(
        &review,
        &env.wt,
        html_body("gen", "report.html", "computed metric 42"),
    )
    .await;
    assert_eq!(lines(&c), None);
    review.flush_reanchor().await;
    assert_eq!(anchor(&row(&review, "gen").await), GENERATED);
    let rendered = review
        .render_comment_threads(
            &env.wt,
            RenderCommentThreadsBody {
                thread_ids: Some(vec!["gen".into()]),
                message: None,
            },
        )
        .await
        .unwrap();
    assert!(
        rendered.text.contains("Text is generated by the page"),
        "{:?}",
        rendered.text
    );
}

#[tokio::test]
async fn html_over_ten_mb_is_file_too_large() {
    let env = Env::new().await;
    let review = env.review_with(null_watcher(200), vec![env.wt.clone()]);
    let over = usize::try_from(MAX_HTML_BYTES + 1).unwrap();
    std::fs::write(env.root().join("huge.html"), vec![b'a'; over]).unwrap();
    let c = create(
        &review,
        &env.wt,
        html_body("huge", "huge.html", "some quote"),
    )
    .await;
    assert_eq!(lines(&c), None);
    review.flush_reanchor().await;
    assert_eq!(
        anchor(&row(&review, "huge").await),
        (AnchorState::CantCheck, Some("file_too_large"), None)
    );
}

#[tokio::test]
async fn edits_move_the_span_and_a_removed_quote_goes_outdated() {
    let env = Env::new().await;
    let review = env.review_with(null_watcher(200), vec![env.wt.clone()]);
    let file = env.root().join("moving.html");
    std::fs::write(
        &file,
        "<html>\n<body>\n<p>alpha</p>\n<p>beta marker text</p>\n</body>\n</html>\n",
    )
    .unwrap();
    let c = create(
        &review,
        &env.wt,
        html_body("c1", "moving.html", "beta marker text"),
    )
    .await;
    assert_eq!(lines(&c), Some((4, 4)));
    create(
        &review,
        &env.wt,
        html_body("gen", "moving.html", "page generated text"),
    )
    .await;

    // Insert a line before the quote: the anchor's lines move.
    std::fs::write(
        &file,
        "<html>\n<head><title>x</title></head>\n<body>\n<p>alpha</p>\n<p>beta marker text</p>\n</body>\n</html>\n",
    )
    .unwrap();
    review.on_watch_event(changed(&file, &env.wt));
    review.flush_reanchor().await;
    assert_eq!(
        anchor(&row(&review, "c1").await),
        (AnchorState::Anchored, None, Some((5, 5)))
    );
    assert_eq!(
        anchor(&row(&review, "gen").await),
        GENERATED,
        "a generated comment stays generated, never outdated"
    );

    // Remove the quote: outdated, the stored target is kept.
    std::fs::write(
        &file,
        "<html>\n<body>\n<p>alpha</p>\n<p>changed text</p>\n</body>\n</html>\n",
    )
    .unwrap();
    review.on_watch_event(changed(&file, &env.wt));
    review.flush_reanchor().await;
    let c = row(&review, "c1").await;
    assert_eq!(anchor(&c), (AnchorState::Outdated, None, None));
    assert_eq!(lines(&c), Some((4, 4)));
}

#[tokio::test]
async fn artifact_html_uses_open_page_file_and_reanchors() {
    let env = Env::new().await;
    let review = env.review_with(null_watcher(200), vec![env.wt.clone()]);
    let file = env.base.join("arts/report.html");
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(&file, "<p>artifact quote text</p>\n").unwrap();
    env.register_artifact(&env.wt, &file).await;

    let path = file.to_str().unwrap();
    let b = html_target("a1", path, "artifact", "artifact quote text", "", "");
    assert_eq!(lines(&create(&review, &env.wt, b).await), Some((1, 1)));

    std::fs::write(&file, "<p>new</p>\n<p>artifact quote text</p>\n").unwrap();
    review.on_watch_event(changed(&file, &env.wt));
    review.flush_reanchor().await;
    assert_eq!(
        anchor(&row(&review, "a1").await),
        (AnchorState::Anchored, None, Some((2, 2)))
    );
}

#[tokio::test]
async fn a_repeated_quote_keeps_the_copy_the_comment_was_made_on() {
    let env = Env::new().await;
    let review = env.review_with(null_watcher(200), vec![env.wt.clone()]);
    let file = env.root().join("twice.html");
    std::fs::write(
        &file,
        "<html>\n<head><title>Release notes</title></head>\n<body>\n<h1>Release notes</h1>\n</body>\n</html>\n",
    )
    .unwrap();
    // The document title is not page text, so the heading is the only copy.
    let c = create(
        &review,
        &env.wt,
        html_body("title", "twice.html", "Release notes"),
    )
    .await;
    assert_eq!(lines(&c), Some((4, 4)));

    let page = |extra: &str| {
        format!("<body>\n{extra}<p>Southern total is <b>42 items</b> this quarter</p>\n</body>\n")
    };
    std::fs::write(&file, page("")).unwrap();
    let b = html_target(
        "total",
        "twice.html",
        "repo",
        "42 items",
        "Southern total is ",
        " this quarter",
    );
    assert_eq!(lines(&create(&review, &env.wt, b).await), Some((2, 2)));
    std::fs::write(&file, page("<p>Northern: 42 items</p>\n")).unwrap();
    review.on_watch_event(changed(&file, &env.wt));
    review.flush_reanchor().await;
    assert_eq!(
        anchor(&row(&review, "total").await),
        (AnchorState::Anchored, None, Some((3, 3)))
    );

    // The source has one copy; a script-made second one is not given its line.
    std::fs::write(&file, "<body>\n<p>alpha beta</p>\n</body>\n").unwrap();
    let b = text_body(
        "script",
        json!({
            "kind": "text", "surface": "html", "path": "twice.html", "pathKind": "repo",
            "quote": "alpha beta", "prefix": "Rendered by script: ",
            "suffix": " (generated)", "occurrence": 1
        }),
    );
    assert_eq!(lines(&create(&review, &env.wt, b).await), None);
}

/// A spot on a rendered report (a `page` target on a file) is followed through
/// the file's size and time, not through a quote.
#[tokio::test]
async fn a_page_spot_on_a_report_goes_outdated_when_the_file_changes() {
    let env = Env::new().await;
    let review = env.review_with(null_watcher(200), vec![env.wt.clone()]);
    let file = env.root().join("report.html");
    std::fs::write(&file, "<p>one</p>\n").unwrap();
    let b = text_body(
        "spot",
        json!({ "kind": "page", "key": "report.html", "pathKind": "repo" }),
    );
    let c = create(&review, &env.wt, b).await;
    assert!(matches!(&c.target, CommentTarget::Page(r) if r.source_tag.is_some()));

    std::fs::write(&file, "<p>one, then more</p>\n").unwrap();
    review.on_watch_event(changed(&file, &env.wt));
    review.flush_reanchor().await;
    assert_eq!(
        anchor(&row(&review, "spot").await),
        (AnchorState::Outdated, None, None)
    );
}
