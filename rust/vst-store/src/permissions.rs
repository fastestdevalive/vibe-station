//! SQLite persistence for agent permissions (`permissionLevels`,
//! `permissionAllowedKinds` and `permissionLaunchedLevels`, the level a
//! Terminal agent was launched with).
//!
//! Neither table has a foreign key to `sessions` or `worktrees`: `save_project`
//! deletes and re-inserts those rows, so a cascade would wipe permission
//! choices and allowed kinds. Callers clear rows explicitly on delete.

use rusqlite::{params, Connection, OptionalExtension};
use vst_types::{parse_tool_kind, tool_kind_as_str, PermissionChoice, PermissionLevel, ToolKind};

use crate::{StoreError, StoreHandle, StoreResult};

const GLOBAL_ID: &str = "global";

fn unix_ms_now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

impl StoreHandle {
    /// Monotonically increment and return the `session:permissions` revision
    /// for `session_id` (daemon-wide per session, including Terminal/unloaded).
    pub fn next_permission_rev(&self, session_id: &str) -> u64 {
        let mut revs = self.0.permission_revs.lock().unwrap();
        let now = unix_ms_now();
        let entry = revs.entry(session_id.to_string()).or_insert(0);
        *entry = entry.saturating_add(1).max(now);
        *entry
    }

    /// Read the current `session:permissions` revision for `session_id`,
    /// seeding unseen sessions with the current epoch-ms so revisions remain
    /// monotonic across daemon restarts.
    pub fn current_permission_rev(&self, session_id: &str) -> u64 {
        let mut revs = self.0.permission_revs.lock().unwrap();
        *revs
            .entry(session_id.to_string())
            .or_insert_with(unix_ms_now)
    }

    /// Global default permission level. Missing row means `AutoApprove`.
    pub async fn get_global_permission_level(&self) -> StoreResult<PermissionLevel> {
        let inner = self.0.clone();
        tokio::task::spawn_blocking(move || -> StoreResult<PermissionLevel> {
            let conn = inner.conn.lock().unwrap();
            let raw: Option<String> = conn
                .query_row(
                    "SELECT level FROM permissionLevels WHERE scope = 'global' AND id = ?1",
                    params![GLOBAL_ID],
                    |r| r.get(0),
                )
                .optional()?;
            Ok(raw
                .as_deref()
                .and_then(PermissionLevel::parse)
                .unwrap_or(PermissionLevel::AutoApprove))
        })
        .await
        .map_err(|e| StoreError::Mutation(e.to_string()))?
    }

    /// Set the global default permission level.
    pub async fn set_global_permission_level(&self, level: PermissionLevel) -> StoreResult<()> {
        let inner = self.0.clone();
        tokio::task::spawn_blocking(move || -> StoreResult<()> {
            let conn = inner.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO permissionLevels (scope, id, level) VALUES ('global', ?1, ?2)
                 ON CONFLICT(scope, id) DO UPDATE SET level = excluded.level",
                params![GLOBAL_ID, level.as_str()],
            )?;
            Ok(())
        })
        .await
        .map_err(|e| StoreError::Mutation(e.to_string()))?
    }

    /// Worktree permission choice. Missing row means `Inherit`.
    pub async fn get_worktree_permission_choice(
        &self,
        worktree_id: &str,
    ) -> StoreResult<PermissionChoice> {
        self.get_scope_choice("worktree", worktree_id).await
    }

    /// Set a worktree's permission choice (`Inherit` deletes the row).
    pub async fn set_worktree_permission_choice(
        &self,
        worktree_id: &str,
        choice: PermissionChoice,
    ) -> StoreResult<()> {
        self.set_scope_choice("worktree", worktree_id, choice).await
    }

    /// Session permission choice. Missing row means `Inherit`.
    pub async fn get_session_permission_choice(
        &self,
        session_id: &str,
    ) -> StoreResult<PermissionChoice> {
        self.get_scope_choice("session", session_id).await
    }

    /// Set a session's permission choice (`Inherit` deletes the row).
    pub async fn set_session_permission_choice(
        &self,
        session_id: &str,
        choice: PermissionChoice,
    ) -> StoreResult<()> {
        self.set_scope_choice("session", session_id, choice).await
    }

    /// Copy `from_session_id`'s permission choice row (or its absence) to
    /// `to_session_id` (used by Start fresh). Allowed kinds are not copied.
    pub async fn copy_session_permission_choice(
        &self,
        from_session_id: &str,
        to_session_id: &str,
    ) -> StoreResult<()> {
        let inner = self.0.clone();
        let from = from_session_id.to_string();
        let to = to_session_id.to_string();
        tokio::task::spawn_blocking(move || -> StoreResult<()> {
            let conn = inner.conn.lock().unwrap();
            let raw: Option<String> = conn
                .query_row(
                    "SELECT level FROM permissionLevels WHERE scope = 'session' AND id = ?1",
                    params![from],
                    |r| r.get(0),
                )
                .optional()?;
            match raw {
                Some(level) => {
                    conn.execute(
                        "INSERT INTO permissionLevels (scope, id, level) VALUES ('session', ?1, ?2)
                         ON CONFLICT(scope, id) DO UPDATE SET level = excluded.level",
                        params![to, level],
                    )?;
                }
                None => {
                    conn.execute(
                        "DELETE FROM permissionLevels WHERE scope = 'session' AND id = ?1",
                        params![to],
                    )?;
                }
            }
            Ok(())
        })
        .await
        .map_err(|e| StoreError::Mutation(e.to_string()))?
    }

    /// List all remembered allowed tool kinds for a session.
    pub async fn list_allowed_kinds(&self, session_id: &str) -> StoreResult<Vec<ToolKind>> {
        let inner = self.0.clone();
        let sid = session_id.to_string();
        tokio::task::spawn_blocking(move || -> StoreResult<Vec<ToolKind>> {
            let conn = inner.conn.lock().unwrap();
            let mut stmt = conn.prepare(
                "SELECT kind FROM permissionAllowedKinds WHERE sessionId = ?1 ORDER BY kind",
            )?;
            let rows = stmt.query_map(params![sid], |r| r.get::<_, String>(0))?;
            let mut kinds = Vec::new();
            for row in rows {
                if let Some(kind) = parse_tool_kind(&row?) {
                    kinds.push(kind);
                }
            }
            Ok(kinds)
        })
        .await
        .map_err(|e| StoreError::Mutation(e.to_string()))?
    }

    /// Remember an allowed tool kind for a session.
    pub async fn add_allowed_kind(&self, session_id: &str, kind: ToolKind) -> StoreResult<()> {
        let inner = self.0.clone();
        let sid = session_id.to_string();
        let kind_str = tool_kind_as_str(kind);
        tokio::task::spawn_blocking(move || -> StoreResult<()> {
            let conn = inner.conn.lock().unwrap();
            conn.execute(
                "INSERT OR IGNORE INTO permissionAllowedKinds (sessionId, kind) VALUES (?1, ?2)",
                params![sid, kind_str],
            )?;
            Ok(())
        })
        .await
        .map_err(|e| StoreError::Mutation(e.to_string()))?
    }

    /// Revoke a remembered allowed tool kind for a session.
    pub async fn remove_allowed_kind(&self, session_id: &str, kind: ToolKind) -> StoreResult<()> {
        let inner = self.0.clone();
        let sid = session_id.to_string();
        let kind_str = tool_kind_as_str(kind);
        tokio::task::spawn_blocking(move || -> StoreResult<()> {
            let conn = inner.conn.lock().unwrap();
            conn.execute(
                "DELETE FROM permissionAllowedKinds WHERE sessionId = ?1 AND kind = ?2",
                params![sid, kind_str],
            )?;
            Ok(())
        })
        .await
        .map_err(|e| StoreError::Mutation(e.to_string()))?
    }

    /// The permission level a Terminal agent was launched with (`None` if never recorded).
    pub async fn get_launched_permission_level(
        &self,
        session_id: &str,
    ) -> StoreResult<Option<PermissionLevel>> {
        let inner = self.0.clone();
        let sid = session_id.to_string();
        tokio::task::spawn_blocking(move || -> StoreResult<Option<PermissionLevel>> {
            let conn = inner.conn.lock().unwrap();
            let raw: Option<String> = conn
                .query_row(
                    "SELECT level FROM permissionLaunchedLevels WHERE sessionId = ?1",
                    params![sid],
                    |r| r.get(0),
                )
                .optional()?;
            Ok(raw.as_deref().and_then(PermissionLevel::parse))
        })
        .await
        .map_err(|e| StoreError::Mutation(e.to_string()))?
    }

    /// Record the permission level a Terminal agent was launched with.
    pub async fn set_launched_permission_level(
        &self,
        session_id: &str,
        level: PermissionLevel,
    ) -> StoreResult<()> {
        let inner = self.0.clone();
        let sid = session_id.to_string();
        tokio::task::spawn_blocking(move || -> StoreResult<()> {
            let conn = inner.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO permissionLaunchedLevels (sessionId, level) VALUES (?1, ?2)
                 ON CONFLICT(sessionId) DO UPDATE SET level = excluded.level",
                params![sid, level.as_str()],
            )?;
            Ok(())
        })
        .await
        .map_err(|e| StoreError::Mutation(e.to_string()))?
    }

    /// Clear the launched permission level (e.g. on channel switch to Rich Chat).
    pub async fn clear_launched_permission_level(&self, session_id: &str) -> StoreResult<()> {
        let inner = self.0.clone();
        let sid = session_id.to_string();
        tokio::task::spawn_blocking(move || -> StoreResult<()> {
            let conn = inner.conn.lock().unwrap();
            conn.execute(
                "DELETE FROM permissionLaunchedLevels WHERE sessionId = ?1",
                params![sid],
            )?;
            Ok(())
        })
        .await
        .map_err(|e| StoreError::Mutation(e.to_string()))?
    }

    /// Clear permission level, allowed kinds and the MCP "started by" row for a
    /// deleted session.
    pub async fn clear_session_permissions(&self, session_id: &str) -> StoreResult<()> {
        let inner = self.0.clone();
        let sid = session_id.to_string();
        tokio::task::spawn_blocking(move || -> StoreResult<()> {
            let conn = inner.conn.lock().unwrap();
            clear_session_rows(&conn, &sid)?;
            Ok(())
        })
        .await
        .map_err(|e| StoreError::Mutation(e.to_string()))?
    }

    /// Clear remembered allowed tool kinds for a session (used on Start fresh
    /// after the reset commits so the archived row keeps its level).
    pub async fn clear_allowed_kinds(&self, session_id: &str) -> StoreResult<()> {
        let inner = self.0.clone();
        let sid = session_id.to_string();
        tokio::task::spawn_blocking(move || -> StoreResult<()> {
            let conn = inner.conn.lock().unwrap();
            conn.execute(
                "DELETE FROM permissionAllowedKinds WHERE sessionId = ?1",
                params![sid],
            )?;
            Ok(())
        })
        .await
        .map_err(|e| StoreError::Mutation(e.to_string()))?
    }

    /// Clear permission level for a deleted worktree and all its sessions.
    pub async fn clear_worktree_permissions(
        &self,
        worktree_id: &str,
        session_ids: &[String],
    ) -> StoreResult<()> {
        let inner = self.0.clone();
        let wt_id = worktree_id.to_string();
        let sids = session_ids.to_vec();
        tokio::task::spawn_blocking(move || -> StoreResult<()> {
            let mut conn = inner.conn.lock().unwrap();
            let tx = conn.transaction()?;
            tx.execute(
                "DELETE FROM permissionLevels WHERE scope = 'worktree' AND id = ?1",
                params![wt_id],
            )?;
            for sid in &sids {
                clear_session_rows(&tx, sid)?;
            }
            tx.commit()?;
            Ok(())
        })
        .await
        .map_err(|e| StoreError::Mutation(e.to_string()))?
    }

    async fn get_scope_choice(
        &self,
        scope: &'static str,
        id: &str,
    ) -> StoreResult<PermissionChoice> {
        let inner = self.0.clone();
        let id_owned = id.to_string();
        tokio::task::spawn_blocking(move || -> StoreResult<PermissionChoice> {
            let conn = inner.conn.lock().unwrap();
            let raw: Option<String> = conn
                .query_row(
                    "SELECT level FROM permissionLevels WHERE scope = ?1 AND id = ?2",
                    params![scope, id_owned],
                    |r| r.get(0),
                )
                .optional()?;
            Ok(raw
                .as_deref()
                .and_then(PermissionChoice::parse)
                .unwrap_or(PermissionChoice::Inherit))
        })
        .await
        .map_err(|e| StoreError::Mutation(e.to_string()))?
    }

    async fn set_scope_choice(
        &self,
        scope: &'static str,
        id: &str,
        choice: PermissionChoice,
    ) -> StoreResult<()> {
        let inner = self.0.clone();
        let id_owned = id.to_string();
        tokio::task::spawn_blocking(move || -> StoreResult<()> {
            let conn = inner.conn.lock().unwrap();
            if choice == PermissionChoice::Inherit {
                conn.execute(
                    "DELETE FROM permissionLevels WHERE scope = ?1 AND id = ?2",
                    params![scope, id_owned],
                )?;
            } else {
                conn.execute(
                    "INSERT INTO permissionLevels (scope, id, level) VALUES (?1, ?2, ?3)
                     ON CONFLICT(scope, id) DO UPDATE SET level = excluded.level",
                    params![scope, id_owned, choice.as_str()],
                )?;
            }
            Ok(())
        })
        .await
        .map_err(|e| StoreError::Mutation(e.to_string()))?
    }
}

pub(crate) fn clear_session_rows(conn: &Connection, session_id: &str) -> rusqlite::Result<()> {
    conn.execute(
        "DELETE FROM permissionLevels WHERE scope = 'session' AND id = ?1",
        params![session_id],
    )?;
    conn.execute(
        "DELETE FROM permissionAllowedKinds WHERE sessionId = ?1",
        params![session_id],
    )?;
    conn.execute(
        "DELETE FROM permissionLaunchedLevels WHERE sessionId = ?1",
        params![session_id],
    )?;
    conn.execute(
        "DELETE FROM mcp_sessions WHERE sessionId = ?1",
        params![session_id],
    )?;
    Ok(())
}

pub(crate) fn clear_project_permission_rows(
    conn: &Connection,
    project_id: &str,
) -> rusqlite::Result<()> {
    conn.execute(
        "DELETE FROM permissionLevels WHERE scope = 'worktree' AND id IN (SELECT id FROM worktrees WHERE projectId = ?1)",
        params![project_id],
    )?;
    conn.execute(
        "DELETE FROM permissionLevels WHERE scope = 'session' AND id IN (SELECT id FROM sessions WHERE projectId = ?1)",
        params![project_id],
    )?;
    conn.execute(
        "DELETE FROM permissionAllowedKinds WHERE sessionId IN (SELECT id FROM sessions WHERE projectId = ?1)",
        params![project_id],
    )?;
    conn.execute(
        "DELETE FROM mcp_sessions WHERE sessionId IN (SELECT id FROM sessions WHERE projectId = ?1)",
        params![project_id],
    )?;
    conn.execute(
        "DELETE FROM permissionLaunchedLevels WHERE sessionId IN (SELECT id FROM sessions WHERE projectId = ?1)",
        params![project_id],
    )?;
    Ok(())
}
