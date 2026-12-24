//! What a new comment thread refuses, and what is stripped before it is stored.

mod common;

use common::{body, text_body, Env};
use serde_json::json;
use vst_types::comment_anchor::MAX_AFFIX_CHARS;
use vst_types::{CommentError, CommentTarget, CommentThread};

async fn stored(env: &Env) -> Vec<CommentThread> {
    env.review
        .list_comment_threads(&env.wt, Default::default())
        .await
        .unwrap()
        .threads
}

#[tokio::test]
async fn hostile_paths_and_malformed_targets_are_refused_and_store_nothing() {
    let env = Env::new().await;
    for path in [
        "",
        "a\tb.rs",
        "a\u{1b}b.rs",
        "a\0b.rs",
        "a\u{7f}.rs",
        "/etc/passwd",
        "src/../../x",
        "\\win",
    ] {
        let err = env
            .review
            .create_comment_thread(&env.wt, body("x", path, 1))
            .await
            .unwrap_err();
        assert_eq!(err, CommentError::InvalidPath, "{path:?}");
    }
    let file = |extra: serde_json::Value| {
        let mut t = json!({"kind": "text", "surface": "file", "path": "f.rs",
            "pathKind": "repo", "quote": "q", "prefix": "", "suffix": "", "occurrence": 0});
        let map = t.as_object_mut().unwrap();
        map.extend(extra.as_object().unwrap().clone());
        t
    };
    for bad in [
        file(json!({"surface": "diff"})),
        file(json!({"diff": {"scope": "local", "side": "new"}})),
        file(json!({"lines": {"start": 5, "end": 2}})),
        file(json!({"lines": {"start": 0, "end": 0}})),
        file(json!({"quote": ""})),
        // The base reaches `git diff`: anything but an object id is refused.
        file(json!({"surface": "diff",
            "diff": {"scope": "branch", "side": "old", "baseSha": "--output=/tmp/x"}})),
    ] {
        let err = env
            .review
            .create_comment_thread(&env.wt, text_body("x", bad.clone()))
            .await
            .unwrap_err();
        assert_eq!(err, CommentError::InvalidTarget, "{bad}");
    }
    assert!(stored(&env).await.is_empty());
}

#[tokio::test]
async fn an_artifact_path_must_be_an_artifact_of_that_scope() {
    let env = Env::new().await;
    let file = env.base.join("plan.md");
    std::fs::write(&file, "# plan").unwrap();
    let artifact = |path: &str| {
        text_body(
            "a",
            json!({"kind": "text", "surface": "file", "path": path, "pathKind": "artifact",
                   "quote": "plan", "prefix": "", "suffix": "", "occurrence": 0}),
        )
    };
    let path = file.to_str().unwrap();
    let refused = |scope, b| env.review.create_comment_thread(scope, b);
    let err = refused(&env.wt, artifact(path)).await.unwrap_err();
    assert_eq!(err, CommentError::InvalidPath, "not an artifact yet");
    env.register_artifact(&env.wt, &file).await;
    for (scope, b) in [(&env.proj, artifact(path)), (&env.wt, artifact("plan.md"))] {
        let err = refused(scope, b).await.unwrap_err();
        assert_eq!(err, CommentError::InvalidPath);
    }
    assert!(refused(&env.wt, artifact(path)).await.unwrap().1);
}

#[tokio::test]
async fn control_characters_are_stripped_at_write_and_a_repeat_creates_nothing() {
    let mut env = Env::new().await;
    let mut b = body("a", "f.rs", 1);
    b.text = "ok\u{1b}[31m\r\nline2\u{9b}".into();
    if let CommentTarget::Text(t) = &mut b.target {
        t.quote = "q\0\u{7f}uote\u{202e}".into();
        t.prefix = "p".repeat(500);
        t.suffix = "s".repeat(500);
    }
    let (t, created) = env
        .review
        .create_comment_thread(&env.wt, b.clone())
        .await
        .unwrap();
    assert!(created);
    assert_eq!(t.messages[0].text, "ok[31m\nline2");
    let CommentTarget::Text(target) = &t.target else {
        panic!("text target");
    };
    // Bidi is kept so the quote still matches the file.
    assert_eq!(target.quote, "quote\u{202e}");
    assert_eq!(target.prefix.len(), MAX_AFFIX_CHARS);
    assert_eq!(target.suffix.len(), MAX_AFFIX_CHARS);

    env.review.flush_thread_events().await;
    env.events();
    let (again, created) = env.review.create_comment_thread(&env.wt, b).await.unwrap();
    assert!(!created);
    assert_eq!(again, t);
    env.review.flush_thread_events().await;
    assert!(env.events().is_empty());
}
