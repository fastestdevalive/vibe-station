//! `SessionRoutes::fork_session`: where the new session's history ends, that it
//! owns its uploads, and that a failed fork leaves nothing behind.

mod history_support;

use std::sync::atomic::Ordering;

use history_support::{texts, Env};
use vst_agents::json_agent_session::read_transcript_from_data_dir;
use vst_agents::paths::Paths as AgentPaths;
use vst_routes::chat_history::ChatHistoryError;
use vst_types::rest::revert::{ForkBody, ForkResult};
use vst_types::{Attachment, ForkInclude};

async fn fork(env: &Env, message: &str, include: ForkInclude) -> ForkResult {
    let body = ForkBody {
        turn_id: env.turn_of(message),
        include,
    };
    env.routes.fork_session("s1", body, None).await.unwrap()
}

fn rows_of(id: &str) -> Vec<String> {
    let dir = AgentPaths::default().direct_session_data_dir("p1", id);
    texts(&read_transcript_from_data_dir(&dir, id))
}

#[tokio::test]
async fn the_fork_ends_before_the_message_or_after_its_reply() {
    let env = Env::new().await;
    env.send("one").await;
    env.send("two").await;

    let before = fork(&env, "two", ForkInclude::Before).await;
    let through = fork(&env, "one", ForkInclude::Through).await;

    assert_eq!(rows_of(&before.session.id), ["one", "reply 1"]);
    assert_eq!(rows_of(&through.session.id), ["one", "reply 1"]);
    assert_eq!(before.message.unwrap().text, "two");
    assert!(through.message.is_none());
    assert_eq!(before.session.name.as_deref(), Some("Agent (fork)"));
    assert_eq!(env.texts(), ["one", "reply 1", "two", "reply 2"]);
}

#[tokio::test]
async fn the_fork_has_its_own_copy_of_the_uploads() {
    let env = Env::new().await;
    let upload = AgentPaths::default()
        .direct_session_data_dir("p1", "s1")
        .join("uploads/u1/a.txt");
    std::fs::create_dir_all(upload.parent().unwrap()).unwrap();
    std::fs::write(&upload, "bytes").unwrap();
    env.agent.enqueue(
        "one".into(),
        vec![Attachment {
            id: "u1".into(),
            name: "a.txt".into(),
            path: upload.display().to_string(),
            size: 5,
            mime: "text/plain".into(),
        }],
        None,
    );
    env.settle().await;

    let forked = fork(&env, "one", ForkInclude::Before).await;

    let copy = forked.message.unwrap().attachments.remove(0);
    assert!(copy.path.contains(&forked.session.id));
    assert!(env
        .routes
        .attachment_registry
        .get_attachment(&forked.session.id, "u1")
        .is_some());
    env.routes.delete_session(&forked.session.id).await.unwrap();
    assert_eq!(std::fs::read_to_string(&upload).unwrap(), "bytes");
    assert_eq!(env.texts(), ["one", "reply 1"]);
}

#[tokio::test]
async fn a_failed_fork_leaves_no_session() {
    let env = Env::new().await;
    env.send("one").await;
    env.send("two").await;
    env.plugin.fork_fails.store(true, Ordering::SeqCst);
    let sessions_dir = AgentPaths::default().direct_session_data_dir("p1", "s1");
    let count = || {
        std::fs::read_dir(sessions_dir.parent().unwrap())
            .unwrap()
            .count()
    };
    let before = count();
    let body = ForkBody {
        turn_id: env.turn_of("two"),
        include: ForkInclude::Before,
    };

    let error = env.routes.fork_session("s1", body.clone(), None).await;

    assert!(matches!(error, Err(ChatHistoryError::ForkFailed(_))));
    let project = env.store.get_all_projects().await.remove(0);
    assert_eq!(project.direct_sessions.len(), 1);
    assert_eq!(count(), before);
    let agent_caller = env.routes.fork_session("s1", body, Some("other")).await;
    assert!(matches!(agent_caller, Err(ChatHistoryError::UserOnly)));
}
