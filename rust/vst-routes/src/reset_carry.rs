//! The comment half of a session reset's queued-message carry.
//!
//! A reset withdraws the old session's queued turns and carries them to the
//! replacement. A turn with comments keeps its send across the move
//! (`move_send`), so they are neither lost nor delivered twice:
//!
//! - **Rich Chat target:** the replacement's queued turn takes the send; an
//!   enqueue error cancels it.
//! - **Terminal target:** the block rides the launch prompt
//!   ([`carried_message_with_block`]); the send is finished once the launch
//!   succeeded and cancelled when it failed.

use vst_agents::json_agent_chat::{enqueue_chat_turn, EnqueueChatTurnOpts};
use vst_types::comment_format::append_block;
use vst_types::domain::Mention;
use vst_types::{CommentError, SentComments};

use crate::sessions::SessionRoutes;

/// A queued message carried through a reset: text, `@`-mention sidecar, and the
/// comments it carries.
pub type CarriedMessage = (String, Vec<Mention>, Option<SentComments>);

/// A carried message's wire-form text with its comment block appended, for a
/// Terminal target's launch prompt (the block is escaped like any daemon-made
/// text so a quoted `{/x y}` can never parse as a skill token).
pub fn carried_message_with_block(message: &str, block: &str) -> String {
    let block = vst_agents::skill_tokens::escape_skill_text(block);
    append_block(message, &block)
}

/// Budget for the whole shell-quoted launch prompt of a Terminal (tmux) agent
/// that carries comments. The prompt rides the `sh -c "exec <cli>
/// '<prompt>'"` argv given to `tmux new-session`, and tmux refuses a command
/// message over ~16 KB with `command too long`; 14 KiB leaves room for the
/// wrapper (`exec`, CLI flags, session env). Measured AFTER quoting, because
/// every `'` in the prompt grows to the four bytes `'\''`. Rich Chat has no
/// such limit and does not use this.
pub const TMUX_LAUNCH_COMMAND_BUDGET: usize = 14 * 1024;

/// `Some(TooLarge)` when the quoted `launch_prompt` exceeds
/// [`TMUX_LAUNCH_COMMAND_BUDGET`].
pub fn terminal_launch_prompt_too_large(launch_prompt: &str) -> Option<CommentError> {
    (vst_proc::shell::sq(launch_prompt).len() > TMUX_LAUNCH_COMMAND_BUDGET).then_some(
        CommentError::TooLarge {
            limit: TMUX_LAUNCH_COMMAND_BUDGET as u32,
            unit: "bytes",
        },
    )
}

/// Compose the launch-prompt parts of a Terminal target: `base` parts (summary,
/// user prompt) then every carried message, each with its comment block.
pub fn terminal_launch_parts<'a>(
    base: &[String],
    carried: impl IntoIterator<Item = (&'a str, Option<&'a str>)>,
) -> Vec<String> {
    let mut parts = base.to_vec();
    parts.extend(carried.into_iter().map(|(m, block)| match block {
        Some(block) => carried_message_with_block(m, block),
        None => m.to_string(),
    }));
    parts
}

/// Separator between launch-prompt parts.
pub const LAUNCH_PART_SEP: &str = "\n\n---\n\n";

/// Enqueue carried messages on the replacement Rich Chat session, FIFO.
pub async fn carry_to_json(
    routes: &SessionRoutes,
    session_id: &str,
    daemon_port: u16,
    messages: Vec<CarriedMessage>,
) {
    for (message, mentions, comments) in messages {
        let send = comments.as_ref().map(|c| c.send_id.clone());
        if let (Some(send_id), Ok(sends)) = (&send, routes.comment_sends()) {
            sends.move_send(send_id, session_id).await;
        }
        let res = enqueue_chat_turn(
            EnqueueChatTurnOpts {
                client_message_id: None,
                session_id: session_id.to_string(),
                message,
                attachments: vec![],
                mentions,
                daemon_port,
                steer: Some(false),
                send_now: false,
                silent: false,
                comments,
                store: routes.store.clone(),
                broadcaster: routes.broadcaster.clone(),
            },
            &routes.json_registry,
        )
        .await;
        if let Err(e) = res {
            eprintln!("reset: carrying a queued message to {session_id} failed: {e:?}");
            if let Some(send_id) = &send {
                routes.cancel_comments(send_id).await;
            }
        }
    }
}

/// The send ids of the carried messages that have comments.
pub fn terminal_sends(messages: &[CarriedMessage]) -> Vec<String> {
    messages
        .iter()
        .filter_map(|(_, _, c)| c.as_ref().map(|c| c.send_id.clone()))
        .collect()
}

/// Point the sends at the replacement session.
pub async fn move_terminal_sends(routes: &SessionRoutes, send_ids: &[String], session_id: &str) {
    let Ok(sends) = routes.comment_sends() else {
        return;
    };
    for send_id in send_ids {
        sends.move_send(send_id, session_id).await;
    }
}

/// What a launch that did not fail did with its prompt.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Launch {
    /// The agent was started with the prompt and is still wanted.
    Delivered,
    /// Skipped, or retired while it spawned: nothing received the prompt.
    NotDelivered,
}

/// After a Terminal launch: the sends are finished when the launch prompt (with
/// the comments) was delivered, cancelled otherwise.
pub async fn settle_terminal_sends(
    routes: &SessionRoutes,
    send_ids: &[String],
    session_id: &str,
    spawned: &Result<Launch, String>,
) {
    let Ok(sends) = routes.comment_sends() else {
        return;
    };
    for send_id in send_ids {
        let settled = match spawned {
            Ok(Launch::Delivered) => sends.finish_send(send_id, session_id, None).await,
            Ok(Launch::NotDelivered) | Err(_) => sends.cancel_send(send_id).await,
        };
        if let Err(e) = settled {
            tracing::warn!("[vst] settling comment send {send_id} failed: {}", e.code());
        }
    }
}

use crate::sessions::WithdrawnTurn;
use vst_agents::json_agent_session::JsonAgentSession;
use vst_types::artifacts::ScopeKey;

impl SessionRoutes {
    /// Render the comment block of each withdrawn turn (for a Terminal target's
    /// launch prompt).
    pub(crate) async fn render_withdrawn(
        &self,
        scope: Option<&ScopeKey>,
        withdrawn: &mut [WithdrawnTurn],
    ) {
        let (Some(scope), Ok(sends)) = (scope, self.comment_sends()) else {
            return;
        };
        for turn in withdrawn {
            if let Some(comments) = &turn.comments {
                turn.block = Some(sends.render_block(scope, comments).await);
            }
        }
    }

    /// Re-enqueue the turns this reset withdrew (failure / cancel restore).
    /// Comments go back onto their turn first; a turn that no longer exists
    /// (cancelled meanwhile) has its send cancelled instead.
    pub(crate) async fn restore_withdrawn(
        &self,
        agent: &JsonAgentSession,
        withdrawn: &[WithdrawnTurn],
    ) {
        for turn in withdrawn {
            if let Some(comments) = &turn.comments {
                if !agent.restore_comments(&turn.turn_id, comments.clone()) {
                    self.cancel_comments(&comments.send_id).await;
                }
            }
            agent.resubmit_queued_turn(
                &turn.turn_id,
                turn.message.clone(),
                turn.attachments.clone(),
                turn.mentions.clone(),
                false,
            );
        }
    }

    /// Cancel the sends of withdrawn turns that will not be carried.
    pub(crate) async fn cancel_withdrawn(&self, withdrawn: &[WithdrawnTurn]) {
        for comments in withdrawn.iter().filter_map(|t| t.comments.as_ref()) {
            self.cancel_comments(&comments.send_id).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn terminal_launch_cap_measures_the_quoted_prompt() {
        assert!(terminal_launch_prompt_too_large(&"a".repeat(1000)).is_none());
        let err = terminal_launch_prompt_too_large(&"a".repeat(15 * 1024)).unwrap();
        assert!(matches!(
            err,
            CommentError::TooLarge {
                limit: 14336,
                unit: "bytes"
            }
        ));
        // 5000 apostrophes are 5000 bytes raw but 20000 once quoted.
        let quotes = "'".repeat(5000);
        assert!(quotes.len() < TMUX_LAUNCH_COMMAND_BUDGET);
        assert!(terminal_launch_prompt_too_large(&quotes).is_some());
        // The same bytes without quoting growth fit.
        assert!(terminal_launch_prompt_too_large(&"a".repeat(5000)).is_none());
    }

    #[test]
    fn user_text_plus_a_quote_heavy_block_is_refused() {
        // Each part fits alone; together they do not.
        let launch = carried_message_with_block(&"w".repeat(6 * 1024), &"'".repeat(2500));
        assert!(terminal_launch_prompt_too_large(&launch).is_some());
    }

    #[test]
    fn launch_parts_append_blocks_to_carried_messages() {
        let parts = terminal_launch_parts(
            &["base".to_string()],
            [("one", None), ("two", Some("block"))],
        );
        assert_eq!(parts, ["base", "one", "two\n\nblock"]);
    }
}
