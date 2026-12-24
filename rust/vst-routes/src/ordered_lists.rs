//! `routes/orderedLists.ts` — daemon-persisted, cross-client ordered id lists.
//!
//! Ports `daemon/src/routes/orderedLists.ts` (49 LOC):
//! - `GET /user/ordered-lists/:scopeKey`
//! - `PUT /user/ordered-lists/:scopeKey`
//!
//! Scope key is allowlisted to `pinned-all`, `projects`, `spaces`, and `vibes` (ORDERED_LIST_SCOPES).
//! Item IDs in PUT is capped at 500 items.

use std::collections::HashSet;

use vst_store::StoreHandle;
use vst_types::domain::{ProjectRecord, SessionType};
use vst_types::events::{Broadcaster, ServerEvent};
use vst_types::rest::ordered_lists::{
    OrderedList, PutOrderedListBody, PutOrderedListResult, ORDERED_LIST_SCOPES, PINNED_ALL,
};

pub const MAX_ORDERED_LIST_ITEMS: usize = 500;

/// Errors surfaced by `ordered-lists` routes.
#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum OrderedListsRouteError {
    #[error(
        "validation_error: invalid scope key '{0}' (expected one of 'pinned-all', 'projects', 'spaces', 'vibes')"
    )]
    InvalidScopeKey(String),
    #[error("validation_error: itemIds length exceeds maximum of {MAX_ORDERED_LIST_ITEMS}")]
    ItemIdsTooLong,
}

impl OrderedListsRouteError {
    pub fn error_code(&self) -> &'static str {
        "validation_error"
    }
}

/// Handler for `/user/ordered-lists/:scopeKey`.
#[derive(Clone)]
pub struct OrderedListsRoutes {
    pub store: StoreHandle,
    pub broadcaster: Broadcaster,
}

impl OrderedListsRoutes {
    pub fn new(store: StoreHandle, broadcaster: Broadcaster) -> Self {
        Self { store, broadcaster }
    }

    fn validate_scope_key(scope_key: &str) -> Result<(), OrderedListsRouteError> {
        if !ORDERED_LIST_SCOPES.contains(&scope_key) {
            return Err(OrderedListsRouteError::InvalidScopeKey(
                scope_key.to_string(),
            ));
        }
        Ok(())
    }

    /// `GET /user/ordered-lists/:scopeKey`
    pub async fn get_ordered_list(
        &self,
        scope_key: &str,
    ) -> Result<OrderedList, OrderedListsRouteError> {
        Self::validate_scope_key(scope_key)?;
        let record = self.store.get_ordered_list(scope_key).await;
        Ok(OrderedList {
            scope_key: scope_key.to_string(),
            item_ids: record.item_ids,
            updated_at: record.updated_at,
        })
    }

    /// `PUT /user/ordered-lists/:scopeKey`
    pub async fn put_ordered_list(
        &self,
        scope_key: &str,
        body: PutOrderedListBody,
    ) -> Result<PutOrderedListResult, OrderedListsRouteError> {
        Self::validate_scope_key(scope_key)?;
        if body.item_ids.len() > MAX_ORDERED_LIST_ITEMS {
            return Err(OrderedListsRouteError::ItemIdsTooLong);
        }

        let record = self
            .store
            .set_ordered_list(scope_key, body.item_ids.clone())
            .await;
        let updated_at = record.updated_at.unwrap_or_default();

        self.broadcaster.send(ServerEvent::OrderedListUpdated {
            scope_key: scope_key.to_string(),
            item_ids: record.item_ids.clone(),
            updated_at: updated_at.clone(),
        });

        Ok(PutOrderedListResult {
            ok: true,
            scope_key: scope_key.to_string(),
            item_ids: record.item_ids,
            updated_at,
        })
    }
}

/// What `pin_to_top` knows about the store when it builds the new list.
#[derive(Debug, Clone, Default)]
pub struct PinnedSnapshot {
    /// The sidebar's pinned set, newest `pinnedAt` first.
    pub pinned: Vec<String>,
    /// Every worktree and session id that still exists, read BEFORE the list
    /// lock is taken. An id created (or swapped in by a reset) after this
    /// snapshot would look dead, so `pin_to_top_list` consults it only under
    /// cap pressure.
    pub live: HashSet<String>,
}

/// Pure: `[id] ++ (pinned ids missing from `stored`, excluding `id`) ++
/// (`stored` minus `id`)`, capped at [`MAX_ORDERED_LIST_ITEMS`]. Stored ids
/// are kept as-is unless the result would exceed the cap; then ids of deleted
/// items (not in `snap.live`) are dropped first and the tail truncated after.
/// Pruning only under pressure keeps a snapshot taken before the list lock
/// from dropping a live id that was created after it. `None` when the result
/// equals `stored`.
pub fn pin_to_top_list(stored: &[String], snap: &PinnedSnapshot, id: &str) -> Option<Vec<String>> {
    let stored_set: HashSet<&str> = stored.iter().map(String::as_str).collect();
    let mut head = vec![id.to_string()];
    head.extend(
        snap.pinned
            .iter()
            .filter(|p| *p != id && !stored_set.contains(p.as_str()))
            .cloned(),
    );
    let mut rest: Vec<String> = stored.iter().filter(|s| *s != id).cloned().collect();
    if head.len() + rest.len() > MAX_ORDERED_LIST_ITEMS {
        rest.retain(|s| snap.live.contains(s.as_str()));
    }
    let mut out = head;
    out.extend(rest);
    out.truncate(MAX_ORDERED_LIST_ITEMS);
    (out != stored).then_some(out)
}

/// Pure: `stored` without `id`, or `None` when `id` is absent.
pub fn remove_id(ids: &[String], id: &str) -> Option<Vec<String>> {
    ids.iter()
        .any(|i| i == id)
        .then(|| ids.iter().filter(|i| *i != id).cloned().collect())
}

/// Build the [`PinnedSnapshot`] across projects, Vibes, and pinned folders.
/// Pinned = pinned projects (`project:<id>`), pinned worktrees (bare id),
/// pinned agent sessions across all homes (bare id, not superseded in their
/// home), pinned Vibes (`vibe:<id>`), and pinned folders
/// (`folder:<scopeKind>:<scopeId>:<dir>`), ordered like the sidebar:
/// `pinnedAt` string DESC (tie-broken by key ASC).
pub fn pinned_snapshot(projects: &[ProjectRecord]) -> PinnedSnapshot {
    pinned_snapshot_all(projects, &[], &[])
}

/// Same as [`pinned_snapshot`], also including Vibes and their chats.
pub fn pinned_snapshot_with_vibes(
    projects: &[ProjectRecord],
    vibes: &[vst_types::VibeRecord],
) -> PinnedSnapshot {
    pinned_snapshot_all(projects, vibes, &[])
}

/// Same as [`pinned_snapshot_with_vibes`], also including pinned folders.
pub fn pinned_snapshot_all(
    projects: &[ProjectRecord],
    vibes: &[vst_types::VibeRecord],
    pinned_folders: &[vst_store::folders::FolderRow],
) -> PinnedSnapshot {
    pinned_snapshot_full(projects, vibes, pinned_folders, &[])
}

/// Same as [`pinned_snapshot_all`], also including pinned Spaces (`space:<id>`).
pub fn pinned_snapshot_full(
    projects: &[ProjectRecord],
    vibes: &[vst_types::VibeRecord],
    pinned_folders: &[vst_store::folders::FolderRow],
    spaces: &[vst_store::spaces::SpaceRow],
) -> PinnedSnapshot {
    let mut out: Vec<(String, String)> = Vec::new();
    let mut live: HashSet<String> = HashSet::new();
    for p in projects {
        let proj_key = format!("project:{}", p.id);
        live.insert(proj_key.clone());
        if let Some(at) = &p.pinned_at {
            out.push((at.clone(), proj_key));
        }
        for w in &p.worktrees {
            live.insert(w.id.clone());
            if let Some(at) = &w.pinned_at {
                out.push((at.clone(), w.id.clone()));
            }
        }
        let all_ids: HashSet<&str> = p
            .worktrees
            .iter()
            .flat_map(|w| w.sessions.iter())
            .chain(p.direct_sessions.iter())
            .map(|s| s.id.as_str())
            .collect();
        live.extend(all_ids.iter().map(|s| (*s).to_string()));
        for s in p
            .worktrees
            .iter()
            .flat_map(|w| w.sessions.iter())
            .chain(p.direct_sessions.iter())
        {
            let Some(at) = &s.pinned_at else { continue };
            if s.r#type != SessionType::Agent {
                continue;
            }
            if s.superseded_by
                .as_deref()
                .is_some_and(|n| all_ids.contains(n))
            {
                continue;
            }
            out.push((at.clone(), s.id.clone()));
        }
    }
    for v in vibes {
        let vibe_key = format!("vibe:{}", v.id);
        live.insert(vibe_key.clone());
        if let Some(at) = &v.pinned_at {
            out.push((at.clone(), vibe_key));
        }
        let vibe_ids: HashSet<&str> = v.chats.iter().map(|s| s.id.as_str()).collect();
        for s in &v.chats {
            live.insert(s.id.clone());
            let Some(at) = &s.pinned_at else { continue };
            if s.r#type != SessionType::Agent {
                continue;
            }
            if s.superseded_by
                .as_deref()
                .is_some_and(|n| vibe_ids.contains(n))
            {
                continue;
            }
            out.push((at.clone(), s.id.clone()));
        }
    }
    for f in pinned_folders {
        if let Some(at) = &f.pinned_at {
            let fkey = format!("folder:{}:{}:{}", f.base_kind, f.base_id, f.dir);
            live.insert(fkey.clone());
            out.push((at.clone(), fkey));
        }
    }
    for sp in spaces {
        let skey = format!("space:{}", sp.id);
        live.insert(skey.clone());
        if let Some(at) = &sp.pinned_at {
            out.push((at.clone(), skey));
        }
    }
    out.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    PinnedSnapshot {
        pinned: out.into_iter().map(|(_, id)| id).collect(),
        live,
    }
}

/// Broadcast the outcome of a `pinned-all` mutation: an event when it wrote,
/// nothing when unchanged, a warning (id only) when the store failed. The
/// list is a display order, so a failure never fails the caller's request.
pub fn announce_pinned_all(
    b: &Broadcaster,
    outcome: vst_store::StoreResult<Option<vst_store::OrderedList>>,
    context: &str,
) {
    match outcome {
        Ok(Some(list)) => b.send(ServerEvent::OrderedListUpdated {
            scope_key: PINNED_ALL.to_string(),
            item_ids: list.item_ids,
            updated_at: list.updated_at.unwrap_or_default(),
        }),
        Ok(None) => {}
        Err(e) => tracing::warn!(context, error = %e, "pinned-all update failed"),
    }
}

/// Put `id` at the top of `pinned-all` (complete list, one atomic mutation)
/// and broadcast when it changed. Best effort: never fails the pin.
pub async fn pin_to_top(store: &StoreHandle, b: &Broadcaster, id: &str) {
    // Project/vibe/folder reads first and released; the list closure never touches them.
    let (projects, vibes, pinned_folders, spaces) = tokio::join!(
        store.get_all_projects(),
        store.get_all_vibes(),
        store.list_pinned_folders(),
        store.list_spaces(),
    );
    let snap = pinned_snapshot_full(
        &projects,
        &vibes,
        &pinned_folders.unwrap_or_default(),
        &spaces.unwrap_or_default(),
    );
    let id_owned = id.to_string();
    let outcome = store
        .update_ordered_list(PINNED_ALL, move |stored| {
            pin_to_top_list(stored, &snap, &id_owned)
        })
        .await;
    announce_pinned_all(b, outcome, id);
}

/// Remove `id` from `pinned-all`, broadcasting only when it was present.
pub async fn unpin_remove(store: &StoreHandle, b: &Broadcaster, id: &str) {
    let id_owned = id.to_string();
    let outcome = store
        .update_ordered_list(PINNED_ALL, move |stored| remove_id(stored, &id_owned))
        .await;
    announce_pinned_all(b, outcome, id);
}

/// Remove every id in `exact_ids` or matching any prefix in `prefixes` from
/// `pinned-all` in one atomic mutation, broadcasting when anything changed.
pub async fn unpin_remove_batch(
    store: &StoreHandle,
    b: &Broadcaster,
    exact_ids: HashSet<String>,
    prefixes: Vec<String>,
    context: &str,
) {
    if exact_ids.is_empty() && prefixes.is_empty() {
        return;
    }
    let outcome = store
        .update_ordered_list(PINNED_ALL, move |stored| {
            let matches = |item: &str| {
                exact_ids.contains(item) || prefixes.iter().any(|pfx| item.starts_with(pfx))
            };
            if !stored.iter().any(|item| matches(item)) {
                return None;
            }
            Some(
                stored
                    .iter()
                    .filter(|item| !matches(item))
                    .cloned()
                    .collect(),
            )
        })
        .await;
    announce_pinned_all(b, outcome, context);
}

/// Remove `item_id` from a non-`pinned-all` ordered list (`"vibes"` or `"spaces"`)
/// and broadcast `OrderedListUpdated` if it was present.
pub async fn ordered_list_remove(
    store: &StoreHandle,
    b: &Broadcaster,
    scope_key: &str,
    item_id: &str,
    context: &str,
) {
    let target = item_id.to_string();
    let outcome = store
        .update_ordered_list(scope_key, move |stored| {
            if !stored.iter().any(|i| i == &target) {
                return None;
            }
            Some(stored.iter().filter(|i| *i != &target).cloned().collect())
        })
        .await;
    match outcome {
        Ok(Some(list)) => {
            b.send(ServerEvent::OrderedListUpdated {
                scope_key: scope_key.to_string(),
                item_ids: list.item_ids,
                updated_at: list.updated_at.unwrap_or_default(),
            });
        }
        Ok(None) => {}
        Err(e) => tracing::warn!(scope_key, context, error = %e, "ordered list remove failed"),
    }
}

/// Replace `old_id` with `new_id` in a `pinned-all` id list. `None` when
/// `old_id` is absent (nothing to do); if `new_id` is already present, only
/// `old_id` is removed.
pub fn swap_pinned_all_id(ids: &[String], old_id: &str, new_id: &str) -> Option<Vec<String>> {
    let pos = ids.iter().position(|i| i == old_id)?;
    let mut out = ids.to_vec();
    if ids.iter().any(|i| i == new_id) {
        out.remove(pos);
    } else {
        out[pos] = new_id.to_string();
    }
    Some(out)
}
