//! 1.T13 (R84): comment text, quotes and messages never reach the logs. Its own
//! test binary so a process-global subscriber sees every event.

mod common;

use std::sync::{Arc, Mutex};

use common::{body, Env};
use vst_review::SentTurnReader;
use vst_types::rest::comment_threads::RenderCommentThreadsBody;
use vst_types::{BeginSend, CommentSends};

#[derive(Clone, Default)]
struct Buf(Arc<Mutex<Vec<u8>>>);
impl std::io::Write for Buf {
    fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(b);
        Ok(b.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}
impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for Buf {
    type Writer = Buf;
    fn make_writer(&'a self) -> Buf {
        self.clone()
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn no_comment_body_reaches_the_logs_at_debug_or_above() {
    let buf = Buf::default();
    tracing::subscriber::set_global_default(
        tracing_subscriber::fmt()
            .with_writer(buf.clone())
            .with_max_level(tracing::Level::DEBUG)
            .finish(),
    )
    .unwrap();

    let env = Env::new().await;
    let mut b = body("c1", "src/lib.rs", 3);
    b.text = "SECRET-COMMENT-TEXT".into();
    env.review.create_comment_thread(&env.wt, b).await.unwrap();
    env.review
        .put_comment_draft("c1", "SECRET-EDITED-TEXT")
        .await
        .unwrap();
    env.review
        .attach_comment_threads(&env.wt, None)
        .await
        .unwrap();
    env.review
        .render_comment_threads(
            &env.wt,
            RenderCommentThreadsBody {
                thread_ids: None,
                message: Some("SECRET-MESSAGE".into()),
            },
        )
        .await
        .unwrap();
    // A send and its cancel, the paths that do log.
    env.review
        .begin_send(BeginSend {
            send_id: "send-1".into(),
            scope: env.wt.clone(),
            session_id: "sess-1".into(),
            thread_ids: vec!["c1".into()],
            max_bytes: 100_000,
        })
        .await
        .unwrap();
    env.review.cancel_send("send-1").await.unwrap();
    // Rejected input is logged (if at all) without its body either.
    let mut bad = body("c2", "bad\npath", 1);
    bad.text = "SECRET-REJECTED".into();
    assert!(env
        .review
        .create_comment_thread(&env.wt, bad)
        .await
        .is_err());
    env.review.delete_comment_draft("c1").await.unwrap();
    env.review.flush_thread_events().await;
    let reader: SentTurnReader = Arc::new(|_, _| Box::pin(async { None }));
    env.review.settle_sends_at_boot(reader).await;

    let logged = String::from_utf8_lossy(&buf.0.lock().unwrap()).into_owned();
    assert!(
        logged.contains("comment boot settle"),
        "the capture must see the boot log, or this test proves nothing:\n{logged}"
    );
    for secret in [
        "SECRET-COMMENT-TEXT",
        "quote of c1",
        "SECRET-EDITED-TEXT",
        "SECRET-MESSAGE",
        "SECRET-REJECTED",
    ] {
        assert!(
            !logged.contains(secret),
            "{secret} leaked into logs:\n{logged}"
        );
    }
}

/// Static guard next to the runtime one: no logging macro in this crate names a
/// body-carrying field or interpolates one.
#[test]
fn no_logging_macro_in_the_crate_mentions_a_body() {
    let src = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut dirs = vec![src];
    let mut files = Vec::new();
    while let Some(dir) = dirs.pop() {
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                dirs.push(path);
            } else {
                files.push(path);
            }
        }
    }
    for path in files {
        let text = std::fs::read_to_string(&path).unwrap();
        // Join each macro call (they wrap across lines) up to its closing `);`.
        let mut rest = text.as_str();
        while let Some(i) = ["info!(", "warn!(", "error!(", "debug!(", "trace!("]
            .iter()
            .filter_map(|m| rest.find(m))
            .min()
        {
            let tail = &rest[i..];
            let end = tail.find(");").unwrap_or(tail.len());
            let call = &tail[..end];
            for banned in ["text", "quote", "message", "body", "snapshot", "paste"] {
                assert!(
                    !call
                        .split(|c: char| !c.is_alphanumeric() && c != '_')
                        .any(|w| w == banned),
                    "{}: logging call mentions `{banned}`: {call}",
                    path.display()
                );
            }
            rest = &tail[end..];
        }
    }
}
