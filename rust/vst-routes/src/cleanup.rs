//! Post-delete cleanup of the metadata that refers to a deleted session,
//! worktree, project, Vibe or space (folders, layouts, pins, parent links, space
//! members). Processes and per-session state are `session_teardown`'s.

use std::collections::HashSet;

use vst_spaces::service::{purge_members_for_deleted, DeleteScope};
use vst_store::StoreHandle;
use vst_types::artifacts::ScopeKind;
use vst_types::events::{Broadcaster, ServerEvent};

/// Target that was just deleted by a route handler.
#[derive(Clone, Copy, Debug)]
pub enum DeleteTarget<'a> {
    Session {
        session_id: &'a str,
        scope_kind: Option<ScopeKind>,
        scope_id: Option<&'a str>,
        dir: &'a str,
    },
    Worktree {
        worktree_id: &'a str,
        session_ids: &'a [String],
    },
    Project {
        project_id: &'a str,
        worktree_ids: &'a [String],
        session_ids: &'a [String],
    },
    Vibe {
        vibe_id: &'a str,
        chat_ids: &'a [String],
    },
    Space {
        space_id: &'a str,
    },
}

/// Purge transient metadata owned by `target` after its primary record has
/// been removed from the store.
pub async fn purge_after_delete(
    store: &StoreHandle,
    broadcaster: &Broadcaster,
    target: DeleteTarget<'_>,
) {
    match target {
        DeleteTarget::Session {
            session_id,
            scope_kind,
            scope_id,
            dir,
        } => {
            if let (Some(sk @ (ScopeKind::Project | ScopeKind::Worktree)), Some(sid)) =
                (scope_kind, scope_id)
            {
                if !dir.is_empty() {
                    let _ = store.purge_folder_if_unused(sk.as_str(), sid, dir).await;
                }
            }
            let deleted_ids = HashSet::from([session_id.to_string()]);
            crate::ordered_lists::unpin_remove_batch(
                store,
                broadcaster,
                deleted_ids.clone(),
                Vec::new(),
                session_id,
            )
            .await;
            clear_orphaned_parents(store, broadcaster, &deleted_ids).await;
            purge_members_for_deleted(store, broadcaster, DeleteScope::Session { session_id })
                .await;
        }
        DeleteTarget::Worktree {
            worktree_id,
            session_ids,
        } => {
            let _ = store.delete_folders_for_base("worktree", worktree_id).await;
            let _ = store.delete_layouts_for_base("worktree", worktree_id).await;
            let mut drop_pins: HashSet<String> = session_ids.iter().cloned().collect();
            drop_pins.insert(worktree_id.to_string());
            let prefixes = vec![format!("folder:worktree:{worktree_id}:")];
            crate::ordered_lists::unpin_remove_batch(
                store,
                broadcaster,
                drop_pins,
                prefixes,
                worktree_id,
            )
            .await;
            if !session_ids.is_empty() {
                let deleted_ids: HashSet<String> = session_ids.iter().cloned().collect();
                clear_orphaned_parents(store, broadcaster, &deleted_ids).await;
            }
            purge_members_for_deleted(
                store,
                broadcaster,
                DeleteScope::Worktree {
                    worktree_id,
                    session_ids,
                },
            )
            .await;
        }
        DeleteTarget::Project {
            project_id,
            worktree_ids,
            session_ids,
        } => {
            let _ = store.delete_folders_for_base("project", project_id).await;
            let _ = store.delete_layouts_for_base("project", project_id).await;
            for wt_id in worktree_ids {
                let _ = store.delete_folders_for_base("worktree", wt_id).await;
                let _ = store.delete_layouts_for_base("worktree", wt_id).await;
            }
            let mut drop_pins: HashSet<String> = session_ids.iter().cloned().collect();
            drop_pins.extend(worktree_ids.iter().cloned());
            drop_pins.insert(format!("project:{project_id}"));
            let mut prefixes = Vec::with_capacity(1 + worktree_ids.len());
            prefixes.push(format!("folder:project:{project_id}:"));
            for wt_id in worktree_ids {
                prefixes.push(format!("folder:worktree:{wt_id}:"));
            }
            crate::ordered_lists::unpin_remove_batch(
                store,
                broadcaster,
                drop_pins,
                prefixes,
                project_id,
            )
            .await;
            if !session_ids.is_empty() {
                let deleted_ids: HashSet<String> = session_ids.iter().cloned().collect();
                clear_orphaned_parents(store, broadcaster, &deleted_ids).await;
            }
            purge_members_for_deleted(
                store,
                broadcaster,
                DeleteScope::Project {
                    project_id,
                    worktree_ids,
                    session_ids,
                },
            )
            .await;
        }
        DeleteTarget::Vibe { vibe_id, chat_ids } => {
            let _ = store.delete_layouts_for_base("vibe", vibe_id).await;
            let mut drop_pins: HashSet<String> = chat_ids.iter().cloned().collect();
            drop_pins.insert(format!("vibe:{vibe_id}"));
            crate::ordered_lists::unpin_remove_batch(
                store,
                broadcaster,
                drop_pins,
                Vec::new(),
                vibe_id,
            )
            .await;
            crate::ordered_lists::ordered_list_remove(
                store,
                broadcaster,
                "vibes",
                vibe_id,
                vibe_id,
            )
            .await;
            // Clear `parentSessionId` on orphaned children in any home.
            let deleted_ids: HashSet<String> = chat_ids.iter().cloned().collect();
            if !deleted_ids.is_empty() {
                clear_orphaned_parents(store, broadcaster, &deleted_ids).await;
            }
            purge_members_for_deleted(store, broadcaster, DeleteScope::Vibe { chat_ids }).await;
        }
        DeleteTarget::Space { space_id } => {
            let _ = store.delete_layouts_for_base("space", space_id).await;
            let drop_pins = HashSet::from([format!("space:{space_id}")]);
            crate::ordered_lists::unpin_remove_batch(
                store,
                broadcaster,
                drop_pins,
                Vec::new(),
                space_id,
            )
            .await;
            crate::ordered_lists::ordered_list_remove(
                store,
                broadcaster,
                "spaces",
                space_id,
                space_id,
            )
            .await;
        }
    }
}

async fn clear_orphaned_parents(
    store: &StoreHandle,
    broadcaster: &Broadcaster,
    deleted_ids: &HashSet<String>,
) {
    let mut cleared_ids = Vec::new();
    for project in store.get_all_projects().await {
        let orphan_ids: Vec<String> = project
            .direct_sessions
            .iter()
            .chain(project.worktrees.iter().flat_map(|wt| wt.sessions.iter()))
            .filter(|s| {
                s.parent_session_id
                    .as_deref()
                    .is_some_and(|pid| deleted_ids.contains(pid))
            })
            .map(|s| s.id.clone())
            .collect();
        if orphan_ids.is_empty() {
            continue;
        }
        let ids_clone = deleted_ids.clone();
        if store
            .mutate_project(&project.id, move |p| {
                for s in &mut p.direct_sessions {
                    if s.parent_session_id
                        .as_deref()
                        .is_some_and(|pid| ids_clone.contains(pid))
                    {
                        s.parent_session_id = None;
                    }
                }
                for wt in &mut p.worktrees {
                    for s in &mut wt.sessions {
                        if s.parent_session_id
                            .as_deref()
                            .is_some_and(|pid| ids_clone.contains(pid))
                        {
                            s.parent_session_id = None;
                        }
                    }
                }
                Ok(p.clone())
            })
            .await
            .is_ok()
        {
            cleared_ids.extend(orphan_ids);
        }
    }
    for vibe in store.get_all_vibes().await {
        let orphan_ids: Vec<String> = vibe
            .chats
            .iter()
            .filter(|s| {
                s.parent_session_id
                    .as_deref()
                    .is_some_and(|pid| deleted_ids.contains(pid))
            })
            .map(|s| s.id.clone())
            .collect();
        if orphan_ids.is_empty() {
            continue;
        }
        let ids_clone = deleted_ids.clone();
        let _ = store
            .mutate_vibe(&vibe.id, move |v| {
                for s in &mut v.chats {
                    if s.parent_session_id
                        .as_deref()
                        .is_some_and(|pid| ids_clone.contains(pid))
                    {
                        s.parent_session_id = None;
                    }
                }
                Ok(v.clone())
            })
            .await;
        cleared_ids.extend(orphan_ids);
    }
    for session_id in cleared_ids {
        broadcaster.send(ServerEvent::SessionUpdated {
            session_id,
            pinned_at: None,
            channel: None,
            name: None,
            archived_at: None,
            sort_order: None,
            pr: None,
            superseded_by: None,
            is_main: None,
            mode_id: None,
            mode_icon: None,
            parent_session_id: Some(None),
            worktree_id: None,
            draft_prompt: None,
            draft_config: None,
        });
    }
}
