//! Debounced rollup refresh for Vibes (`vibe:upserted`) and Spaces
//! (`space:upserted` / `space:members`) when sessions are created, deleted,
//! or change lifecycle/activity state.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::sync::broadcast::error::RecvError;
use tokio::task::JoinHandle;
use vst_spaces::membership::{is_session_covered_by_row, is_session_covered_by_rules};
use vst_spaces::SpaceService;
use vst_store::spaces::SpaceMemberRow;
use vst_store::StoreHandle;
use vst_types::domain::{HomeId, SessionRecord};
use vst_types::events::Broadcaster;
use vst_types::ServerEvent;
use vst_vibes::VibeService;

const DEFAULT_DEBOUNCE: Duration = Duration::from_millis(500);

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum RollupTarget {
    Vibe(String),
    Space(String),
}

#[derive(Clone, Debug)]
struct CachedSessionLoc {
    home: HomeId,
    worktree_id: Option<String>,
    dir: String,
}

impl CachedSessionLoc {
    fn from_session(s: &SessionRecord) -> Self {
        Self {
            home: s.home.clone(),
            worktree_id: s.worktree_id.clone(),
            dir: s.dir.clone(),
        }
    }

    fn matches_rule(&self, row: &SpaceMemberRow) -> bool {
        match row.kind.as_str() {
            "session" => false,
            "worktree" => row
                .base_id
                .as_deref()
                .is_some_and(|wid| self.worktree_id.as_deref() == Some(wid)),
            "folder" => {
                let (Some(bk), Some(bid), Some(rule_dir)) = (
                    row.base_kind.as_deref(),
                    row.base_id.as_deref(),
                    row.dir.as_deref(),
                ) else {
                    return false;
                };
                let scope_matches = match bk {
                    "worktree" => self.worktree_id.as_deref() == Some(bid),
                    "project" => {
                        self.worktree_id.is_none()
                            && matches!(&self.home, HomeId::Project(pid) if pid == bid)
                    }
                    _ => false,
                };
                scope_matches && vst_spaces::membership::dir_matches_prefix(&self.dir, rule_dir)
            }
            _ => false,
        }
    }
}

/// Immediately refresh the Vibe and Space rollups affected by `session_id`.
pub async fn refresh_rollups_for_session(
    store: &StoreHandle,
    broadcaster: &Broadcaster,
    vibe_service: &VibeService,
    space_service: &SpaceService,
    home: Option<&HomeId>,
    session_id: &str,
) {
    let found = store.find_session(session_id).await;
    let resolved_home = home
        .cloned()
        .or_else(|| found.as_ref().map(|(h, _)| h.home_id().clone()));

    if let Some(HomeId::Vibe(vid)) = &resolved_home {
        if let Ok(Some(vibe)) = vibe_service.get(vid).await {
            broadcaster.send(ServerEvent::VibeUpserted { vibe });
        }
    }

    let Ok(all_members) = store.list_all_space_members().await else {
        return;
    };
    let mut affected_spaces: HashSet<String> = HashSet::new();
    for m in &all_members {
        if m.kind == "session" && m.session_id.as_deref() == Some(session_id) {
            affected_spaces.insert(m.space_id.clone());
        } else if let Some((_, ref session)) = found {
            if is_session_covered_by_row(session, m) {
                affected_spaces.insert(m.space_id.clone());
            }
        }
    }

    for space_id in affected_spaces {
        let _ = space_service.refresh_rollup(&space_id).await;
    }
}

/// Debounced per-target rollup refresher that listens to session lifecycle and
/// membership-affecting events on [`Broadcaster`].
#[derive(Clone)]
pub struct RollupRefresher {
    store: StoreHandle,
    broadcaster: Broadcaster,
    vibe_service: VibeService,
    space_service: SpaceService,
    debounce: Duration,
    pending: Arc<Mutex<HashSet<RollupTarget>>>,
    session_locs: Arc<Mutex<HashMap<String, CachedSessionLoc>>>,
}

impl RollupRefresher {
    #[must_use]
    pub fn new(
        store: StoreHandle,
        broadcaster: Broadcaster,
        vibe_service: VibeService,
        space_service: SpaceService,
    ) -> Self {
        Self::with_debounce(
            store,
            broadcaster,
            vibe_service,
            space_service,
            DEFAULT_DEBOUNCE,
        )
    }

    #[must_use]
    pub fn with_debounce(
        store: StoreHandle,
        broadcaster: Broadcaster,
        vibe_service: VibeService,
        space_service: SpaceService,
        debounce: Duration,
    ) -> Self {
        Self {
            store,
            broadcaster,
            vibe_service,
            space_service,
            debounce,
            pending: Arc::new(Mutex::new(HashSet::new())),
            session_locs: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    /// Schedule a debounced refresh for `target`. Coalesces repeated calls
    /// within `self.debounce` into a single emission.
    pub fn schedule(&self, target: RollupTarget) {
        let inserted = {
            let mut guard = self.pending.lock().expect("rollup pending lock poisoned");
            guard.insert(target.clone())
        };
        if !inserted {
            return;
        }
        let this = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(this.debounce).await;
            {
                let mut guard = this.pending.lock().expect("rollup pending lock poisoned");
                guard.remove(&target);
            }
            this.flush_target(&target).await;
        });
    }

    async fn flush_target(&self, target: &RollupTarget) {
        match target {
            RollupTarget::Vibe(vid) => {
                if let Ok(Some(vibe)) = self.vibe_service.get(vid).await {
                    self.broadcaster.send(ServerEvent::VibeUpserted { vibe });
                }
            }
            RollupTarget::Space(sid) => {
                let _ = self.space_service.refresh_rollup(sid).await;
            }
        }
    }

    /// Determine which Vibes and Spaces are affected by `session_id` and
    /// schedule debounced refreshes for each.
    pub async fn notify_session_changed(&self, session_id: &str) {
        let Some((home, session)) = self.store.find_session(session_id).await else {
            return;
        };
        {
            let mut locs = self
                .session_locs
                .lock()
                .expect("rollup session_locs poisoned");
            locs.insert(
                session_id.to_string(),
                CachedSessionLoc::from_session(&session),
            );
        }

        if let HomeId::Vibe(vid) = home.home_id() {
            self.schedule(RollupTarget::Vibe(vid.clone()));
        }

        let Ok(all_members) = self.store.list_all_space_members().await else {
            return;
        };
        let mut by_space: HashMap<String, Vec<SpaceMemberRow>> = HashMap::new();
        for m in all_members {
            by_space.entry(m.space_id.clone()).or_default().push(m);
        }
        for (space_id, rows) in by_space {
            let direct = rows
                .iter()
                .any(|r| r.kind == "session" && r.session_id.as_deref() == Some(session_id));
            if direct || is_session_covered_by_rules(&session, &rows) {
                self.schedule(RollupTarget::Space(space_id));
            }
        }
    }

    /// Handle a deleted session: use the cached location if known, or fall back
    /// to refreshing rule-bearing Spaces and Vibes.
    pub async fn notify_session_deleted(&self, session_id: &str) {
        let cached = {
            let mut locs = self
                .session_locs
                .lock()
                .expect("rollup session_locs poisoned");
            locs.remove(session_id)
        };

        if let Some(ref loc) = cached {
            if let HomeId::Vibe(vid) = &loc.home {
                self.schedule(RollupTarget::Vibe(vid.clone()));
            }
        } else {
            for v in self.store.get_all_vibes().await {
                self.schedule(RollupTarget::Vibe(v.id));
            }
        }

        let Ok(all_members) = self.store.list_all_space_members().await else {
            return;
        };
        for m in &all_members {
            let matches = match &cached {
                Some(loc) => {
                    (m.kind == "session" && m.session_id.as_deref() == Some(session_id))
                        || loc.matches_rule(m)
                }
                None => m.kind == "worktree" || m.kind == "folder",
            };
            if matches {
                self.schedule(RollupTarget::Space(m.space_id.clone()));
            }
        }
    }

    /// Spawn a background task subscribed to [`Broadcaster`] that refreshes
    /// Vibe and Space rollups on session create/delete/state/activity/update.
    #[must_use]
    pub fn spawn_subscriber(&self) -> JoinHandle<()> {
        let this = self.clone();
        let mut rx = self.broadcaster.subscribe();
        tokio::spawn(async move {
            loop {
                match rx.recv().await {
                    Ok(ev) => match ev {
                        ServerEvent::SessionCreated { session_id, .. }
                        | ServerEvent::SessionState { session_id, .. }
                        | ServerEvent::SessionActivity { session_id, .. }
                        | ServerEvent::SessionUpdated { session_id, .. } => {
                            this.notify_session_changed(&session_id).await;
                        }
                        ServerEvent::SessionDeleted { session_id } => {
                            this.notify_session_deleted(&session_id).await;
                        }
                        _ => {}
                    },
                    Err(RecvError::Lagged(_)) => continue,
                    Err(RecvError::Closed) => break,
                }
            }
        })
    }
}
