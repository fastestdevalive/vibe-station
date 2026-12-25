//! The comment step of boot. It runs after the schedule poller's
//! `recover_orphans` and before it fires.

use std::fmt::Display;
use std::sync::Arc;

use vst_agents::json_agent_chat::{
    find_json_session_context, read_comment_turns, read_session_transcript,
};
use vst_agents::json_agent_registry::JsonAgentRegistry;
use vst_agents::json_agent_session::JsonAgentSession;
use vst_review::{ReviewHandle, SentTurnReader};
use vst_store::StoreHandle;
use vst_types::domain::Channel;

/// Let the comment owner read what became of the turns that carried comments.
pub fn wire_comment_turns(
    store: &StoreHandle,
    registry: &Arc<JsonAgentRegistry<JsonAgentSession>>,
    review: &ReviewHandle,
) {
    let (store, registry) = (store.clone(), registry.clone());
    review.set_turn_reader(Arc::new(move |session_id, turn_ids| {
        let (store, registry) = (store.clone(), registry.clone());
        Box::pin(async move {
            // A session switched to Terminal has no chat left to show or jump to.
            let Some(ctx) = find_json_session_context(&store, &session_id)
                .await
                .filter(|ctx| ctx.session.channel == Some(Channel::Json))
            else {
                return Default::default();
            };
            tokio::task::spawn_blocking(move || read_comment_turns(&ctx, &registry, &turn_ids))
                .await
                .unwrap_or_default()
        })
    }));
}

/// Drop the threads of deleted scopes, then settle every send a previous daemon
/// left `sending`.
pub async fn settle_comments_at_boot<T, E: Display>(
    store: &StoreHandle,
    registry: &Arc<JsonAgentRegistry<JsonAgentSession>>,
    review: &ReviewHandle,
    migration: &Result<T, E>,
) {
    review.purge_orphan_scopes_after_migration(migration).await;
    let sent_turns: SentTurnReader = {
        let (store, registry) = (store.clone(), registry.clone());
        Arc::new(move |session_id, send_id| {
            let (store, registry) = (store.clone(), registry.clone());
            let (id, send_id) = (session_id.to_string(), send_id.to_string());
            Box::pin(async move {
                let ctx = find_json_session_context(&store, &id).await?;
                read_session_transcript(&ctx, &registry)
                    .into_iter()
                    .find(|e| {
                        e.cancelled != Some(true)
                            && e.comments.as_ref().is_some_and(|c| c.send_id == send_id)
                    })
                    .and_then(|e| e.turn_id)
            })
        })
    };
    review.settle_sends_at_boot(sent_turns).await;
}
