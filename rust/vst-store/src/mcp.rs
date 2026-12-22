//! Persistence for the MCP server (`mcp_config`, `mcp_clients`, `mcp_grants`,
//! `mcp_tokens`, `mcp_sessions`). No foreign keys: rows are deleted explicitly.
//!
//! Times are unix seconds. Tokens and client secrets are stored hashed; this
//! module never sees the plain values.

use rusqlite::{params, Connection, OptionalExtension, Row};
use vst_types::rest::mcp::{McpAccess, McpAddressKind, McpHostKind};

use crate::{StoreError, StoreHandle, StoreResult};

/// The port of the public MCP server unless the user picks another.
pub const DEFAULT_MCP_PORT: u16 = 7621;

/// The single `mcp_config` row.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct McpConfigRow {
    pub enabled: bool,
    pub kind: McpAddressKind,
    pub port: u16,
    pub hostname: Option<String>,
    pub custom_url: Option<String>,
    pub public_url: Option<String>,
    /// The Tailscale device name, fixed at first use so the address is permanent.
    pub device_name: Option<String>,
    pub instance_id: String,
    pub server_pid: Option<i64>,
    pub helper_pid: Option<i64>,
    pub tunnel_pid: Option<i64>,
}

/// A registered OAuth client.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct McpClientRow {
    pub client_id: String,
    pub name: String,
    pub redirect_uris: Vec<String>,
    pub auth_method: String,
    pub secret_hash: Option<String>,
    /// The last granted level; `Some` means the client has had a grant.
    pub last_access: Option<McpAccess>,
    pub created_at: i64,
}

/// An app's current access.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct McpGrantRow {
    pub client_id: String,
    pub access: McpAccess,
    pub created_at: i64,
    pub last_used_at: i64,
    /// The public address the app last authenticated through.
    pub last_address: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TokenKind {
    Code,
    Access,
    Refresh,
}

impl TokenKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Code => "code",
            Self::Access => "access",
            Self::Refresh => "refresh",
        }
    }

    fn parse(s: &str) -> Option<Self> {
        match s {
            "code" => Some(Self::Code),
            "access" => Some(Self::Access),
            "refresh" => Some(Self::Refresh),
            _ => None,
        }
    }
}

/// An authorization code, access token or refresh token, by hash.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct McpTokenRow {
    pub hash: String,
    pub client_id: String,
    pub kind: TokenKind,
    pub parent_hash: Option<String>,
    pub expires_at: i64,
    pub used_at: Option<i64>,
    pub voided_at: Option<i64>,
    pub redirect_uri: Option<String>,
    pub code_challenge: Option<String>,
    /// Refresh rows: when a token issued from this one was first used, after
    /// which presenting it again is reuse.
    pub superseded_at: Option<i64>,
}

/// Which app started an agent.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct McpSessionRow {
    pub session_id: String,
    pub client_id: String,
    pub client_name: String,
    /// Whether that app's redirect host was recognised.
    pub host_kind: Option<McpHostKind>,
    pub created_at: i64,
}

fn bad_value(column: &str) -> rusqlite::Error {
    rusqlite::Error::FromSqlConversionFailure(
        0,
        rusqlite::types::Type::Text,
        format!("unrecognised value in column '{column}'").into(),
    )
}

fn access(column: &str, raw: &str) -> rusqlite::Result<McpAccess> {
    McpAccess::parse(raw).ok_or_else(|| bad_value(column))
}

const CLIENT_COLUMNS: &str =
    "clientId, name, redirectUris, authMethod, secretHash, lastAccess, createdAt";

fn client_row(r: &Row<'_>) -> rusqlite::Result<McpClientRow> {
    let uris: String = r.get(2)?;
    let last: Option<String> = r.get(5)?;
    Ok(McpClientRow {
        client_id: r.get(0)?,
        name: r.get(1)?,
        redirect_uris: serde_json::from_str(&uris).map_err(|_| bad_value("redirectUris"))?,
        auth_method: r.get(3)?,
        secret_hash: r.get(4)?,
        last_access: last.map(|v| access("lastAccess", &v)).transpose()?,
        created_at: r.get(6)?,
    })
}

fn grant_row(r: &Row<'_>) -> rusqlite::Result<McpGrantRow> {
    let raw: String = r.get(1)?;
    Ok(McpGrantRow {
        client_id: r.get(0)?,
        access: access("access", &raw)?,
        created_at: r.get(2)?,
        last_used_at: r.get(3)?,
        last_address: r.get(4)?,
    })
}

const TOKEN_COLUMNS: &str = "hash, clientId, kind, parentHash, expiresAt, usedAt, voidedAt, \
     redirectUri, codeChallenge, supersededAt";

fn token_row(r: &Row<'_>) -> rusqlite::Result<McpTokenRow> {
    let kind: String = r.get(2)?;
    Ok(McpTokenRow {
        hash: r.get(0)?,
        client_id: r.get(1)?,
        kind: TokenKind::parse(&kind).ok_or_else(|| bad_value("kind"))?,
        parent_hash: r.get(3)?,
        expires_at: r.get(4)?,
        used_at: r.get(5)?,
        voided_at: r.get(6)?,
        redirect_uri: r.get(7)?,
        code_challenge: r.get(8)?,
        superseded_at: r.get(9)?,
    })
}

fn session_row(r: &Row<'_>) -> rusqlite::Result<McpSessionRow> {
    Ok(McpSessionRow {
        session_id: r.get(0)?,
        client_id: r.get(1)?,
        client_name: r.get(2)?,
        created_at: r.get(3)?,
        host_kind: r
            .get::<_, Option<String>>(4)?
            .and_then(|v| McpHostKind::parse(&v)),
    })
}

fn collect<T>(
    conn: &Connection,
    sql: &str,
    args: impl rusqlite::Params,
    map: fn(&Row<'_>) -> rusqlite::Result<T>,
) -> StoreResult<Vec<T>> {
    let mut stmt = conn.prepare(sql)?;
    let rows = stmt.query_map(args, map)?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

impl StoreHandle {
    async fn mcp_db<T: Send + 'static>(
        &self,
        f: impl FnOnce(&mut Connection) -> StoreResult<T> + Send + 'static,
    ) -> StoreResult<T> {
        let inner = self.0.clone();
        tokio::task::spawn_blocking(move || {
            let mut conn = inner.conn.lock().unwrap();
            f(&mut conn)
        })
        .await
        .map_err(|e| StoreError::Mutation(e.to_string()))?
    }

    /// The config row, created on first read: disabled, `tailscale`, port 7621
    /// and a random `instance_id` that then stays the same.
    pub async fn mcp_config(&self) -> StoreResult<McpConfigRow> {
        self.mcp_db(|c| {
            c.execute(
                "INSERT OR IGNORE INTO mcp_config (id, enabled, kind, port, instanceId)
                 VALUES (1, 0, ?1, ?2, lower(hex(randomblob(16))))",
                params![McpAddressKind::Tailscale.as_str(), DEFAULT_MCP_PORT],
            )?;
            Ok(c.query_row(
                "SELECT enabled, kind, port, hostname, customUrl, publicUrl, deviceName,
                        instanceId, serverPid, helperPid, tunnelPid
                 FROM mcp_config WHERE id = 1",
                [],
                |r| {
                    let kind: String = r.get(1)?;
                    Ok(McpConfigRow {
                        enabled: r.get(0)?,
                        kind: McpAddressKind::parse(&kind).ok_or_else(|| bad_value("kind"))?,
                        port: r.get(2)?,
                        hostname: r.get(3)?,
                        custom_url: r.get(4)?,
                        public_url: r.get(5)?,
                        device_name: r.get(6)?,
                        instance_id: r.get(7)?,
                        server_pid: r.get(8)?,
                        helper_pid: r.get(9)?,
                        tunnel_pid: r.get(10)?,
                    })
                },
            )?)
        })
        .await
    }

    /// Replace the whole config row.
    pub async fn set_mcp_config(&self, row: McpConfigRow) -> StoreResult<()> {
        self.mcp_db(move |c| {
            c.execute(
                "INSERT OR REPLACE INTO mcp_config (id, enabled, kind, port, hostname, customUrl,
                    publicUrl, deviceName, instanceId, serverPid, helperPid, tunnelPid)
                 VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                params![
                    row.enabled,
                    row.kind.as_str(),
                    row.port,
                    row.hostname,
                    row.custom_url,
                    row.public_url,
                    row.device_name,
                    row.instance_id,
                    row.server_pid,
                    row.helper_pid,
                    row.tunnel_pid,
                ],
            )?;
            Ok(())
        })
        .await
    }

    pub async fn mcp_client(&self, client_id: &str) -> StoreResult<Option<McpClientRow>> {
        let id = client_id.to_string();
        self.mcp_db(move |c| {
            Ok(c.query_row(
                &format!("SELECT {CLIENT_COLUMNS} FROM mcp_clients WHERE clientId = ?1"),
                params![id],
                client_row,
            )
            .optional()?)
        })
        .await
    }

    /// Fails if the client id already exists.
    pub async fn insert_mcp_client(&self, row: McpClientRow) -> StoreResult<()> {
        self.mcp_db(move |c| {
            let uris = serde_json::to_string(&row.redirect_uris)
                .map_err(|e| StoreError::Mutation(e.to_string()))?;
            c.execute(
                &format!(
                    "INSERT INTO mcp_clients ({CLIENT_COLUMNS}) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)"
                ),
                params![
                    row.client_id,
                    row.name,
                    uris,
                    row.auth_method,
                    row.secret_hash,
                    row.last_access.map(McpAccess::as_str),
                    row.created_at,
                ],
            )?;
            Ok(())
        })
        .await
    }

    /// Clients that never had a grant and were created before `older_than`,
    /// oldest first. The caller still excludes ones with a pending request.
    pub async fn evictable_mcp_clients(&self, older_than: i64) -> StoreResult<Vec<String>> {
        self.mcp_db(move |c| {
            collect(
                c,
                "SELECT clientId FROM mcp_clients
                 WHERE lastAccess IS NULL AND createdAt < ?1
                   AND clientId NOT IN (SELECT clientId FROM mcp_grants)
                 ORDER BY createdAt, clientId",
                params![older_than],
                |r| r.get(0),
            )
        })
        .await
    }

    /// Clients without any current or past grant.
    pub async fn count_ungranted_mcp_clients(&self) -> StoreResult<u32> {
        self.mcp_db(|c| {
            Ok(c.query_row(
                "SELECT COUNT(*) FROM mcp_clients
                 WHERE lastAccess IS NULL
                   AND clientId NOT IN (SELECT clientId FROM mcp_grants)",
                [],
                |r| r.get(0),
            )?)
        })
        .await
    }

    /// Delete a client with its grant and tokens.
    pub async fn delete_mcp_client(&self, client_id: &str) -> StoreResult<()> {
        let id = client_id.to_string();
        self.mcp_db(move |c| {
            let tx = c.transaction()?;
            tx.execute("DELETE FROM mcp_tokens WHERE clientId = ?1", params![id])?;
            tx.execute("DELETE FROM mcp_grants WHERE clientId = ?1", params![id])?;
            tx.execute("DELETE FROM mcp_clients WHERE clientId = ?1", params![id])?;
            tx.commit()?;
            Ok(())
        })
        .await
    }

    pub async fn set_mcp_client_last_access(
        &self,
        client_id: &str,
        access: McpAccess,
    ) -> StoreResult<()> {
        let id = client_id.to_string();
        self.mcp_db(move |c| {
            c.execute(
                "UPDATE mcp_clients SET lastAccess = ?2 WHERE clientId = ?1",
                params![id, access.as_str()],
            )?;
            Ok(())
        })
        .await
    }

    /// Every grant, oldest first.
    pub async fn mcp_grants(&self) -> StoreResult<Vec<McpGrantRow>> {
        self.mcp_db(|c| {
            collect(
                c,
                "SELECT clientId, access, createdAt, lastUsedAt, lastAddress FROM mcp_grants
                 ORDER BY createdAt, clientId",
                [],
                grant_row,
            )
        })
        .await
    }

    pub async fn mcp_grant(&self, client_id: &str) -> StoreResult<Option<McpGrantRow>> {
        let id = client_id.to_string();
        self.mcp_db(move |c| {
            Ok(c.query_row(
                "SELECT clientId, access, createdAt, lastUsedAt, lastAddress FROM mcp_grants
                 WHERE clientId = ?1",
                params![id],
                grant_row,
            )
            .optional()?)
        })
        .await
    }

    pub async fn upsert_mcp_grant(&self, row: McpGrantRow) -> StoreResult<()> {
        self.mcp_db(move |c| {
            c.execute(
                "INSERT OR REPLACE INTO mcp_grants
                    (clientId, access, createdAt, lastUsedAt, lastAddress)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![
                    row.client_id,
                    row.access.as_str(),
                    row.created_at,
                    row.last_used_at,
                    row.last_address
                ],
            )?;
            Ok(())
        })
        .await
    }

    /// Set a grant's `last_used_at`; no-op without a grant.
    pub async fn touch_mcp_grant(&self, client_id: &str, now: i64) -> StoreResult<()> {
        let id = client_id.to_string();
        self.mcp_db(move |c| {
            c.execute(
                "UPDATE mcp_grants SET lastUsedAt = ?2 WHERE clientId = ?1",
                params![id, now],
            )?;
            Ok(())
        })
        .await
    }

    /// Record the address an app came in through; no-op without a grant.
    pub async fn set_mcp_grant_address(&self, client_id: &str, address: &str) -> StoreResult<()> {
        let id = client_id.to_string();
        let address = address.to_string();
        self.mcp_db(move |c| {
            c.execute(
                "UPDATE mcp_grants SET lastAddress = ?2 WHERE clientId = ?1",
                params![id, address],
            )?;
            Ok(())
        })
        .await
    }

    /// Revoke: delete the grant and every token, keep the client row.
    pub async fn delete_mcp_grant_and_tokens(&self, client_id: &str) -> StoreResult<()> {
        let id = client_id.to_string();
        self.mcp_db(move |c| {
            let tx = c.transaction()?;
            tx.execute("DELETE FROM mcp_tokens WHERE clientId = ?1", params![id])?;
            tx.execute("DELETE FROM mcp_grants WHERE clientId = ?1", params![id])?;
            tx.commit()?;
            Ok(())
        })
        .await
    }

    /// Fails if the hash already exists.
    pub async fn insert_mcp_token(&self, row: McpTokenRow) -> StoreResult<()> {
        self.mcp_db(move |c| {
            c.execute(
                &format!(
                    "INSERT INTO mcp_tokens ({TOKEN_COLUMNS})
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)"
                ),
                params![
                    row.hash,
                    row.client_id,
                    row.kind.as_str(),
                    row.parent_hash,
                    row.expires_at,
                    row.used_at,
                    row.voided_at,
                    row.redirect_uri,
                    row.code_challenge,
                    row.superseded_at,
                ],
            )?;
            Ok(())
        })
        .await
    }

    pub async fn mcp_token(&self, hash: &str) -> StoreResult<Option<McpTokenRow>> {
        let hash = hash.to_string();
        self.mcp_db(move |c| {
            Ok(c.query_row(
                &format!("SELECT {TOKEN_COLUMNS} FROM mcp_tokens WHERE hash = ?1"),
                params![hash],
                token_row,
            )
            .optional()?)
        })
        .await
    }

    /// Overwrite every column of the row with `row.hash`.
    pub async fn update_mcp_token(&self, row: McpTokenRow) -> StoreResult<()> {
        self.mcp_db(move |c| {
            c.execute(
                "UPDATE mcp_tokens SET clientId = ?2, kind = ?3, parentHash = ?4, expiresAt = ?5,
                    usedAt = ?6, voidedAt = ?7, redirectUri = ?8, codeChallenge = ?9,
                    supersededAt = ?10
                 WHERE hash = ?1",
                params![
                    row.hash,
                    row.client_id,
                    row.kind.as_str(),
                    row.parent_hash,
                    row.expires_at,
                    row.used_at,
                    row.voided_at,
                    row.redirect_uri,
                    row.code_challenge,
                    row.superseded_at,
                ],
            )?;
            Ok(())
        })
        .await
    }

    /// Tokens whose `parent_hash` is `parent_hash`.
    pub async fn mcp_token_children(&self, parent_hash: &str) -> StoreResult<Vec<McpTokenRow>> {
        let parent = parent_hash.to_string();
        self.mcp_db(move |c| {
            collect(
                c,
                &format!("SELECT {TOKEN_COLUMNS} FROM mcp_tokens WHERE parentHash = ?1"),
                params![parent],
                token_row,
            )
        })
        .await
    }

    /// Delete tokens with `expires_at < now`; returns how many.
    pub async fn delete_expired_mcp_tokens(&self, now: i64) -> StoreResult<u64> {
        self.mcp_db(move |c| {
            let n = c.execute("DELETE FROM mcp_tokens WHERE expiresAt < ?1", params![now])?;
            Ok(n as u64)
        })
        .await
    }

    pub async fn put_mcp_session(&self, row: McpSessionRow) -> StoreResult<()> {
        self.mcp_db(move |c| {
            c.execute(
                "INSERT OR REPLACE INTO mcp_sessions (sessionId, clientId, clientName, createdAt, hostKind)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![
                    row.session_id,
                    row.client_id,
                    row.client_name,
                    row.created_at,
                    row.host_kind.map(McpHostKind::as_str)
                ],
            )?;
            Ok(())
        })
        .await
    }

    pub async fn mcp_session(&self, session_id: &str) -> StoreResult<Option<McpSessionRow>> {
        let id = session_id.to_string();
        self.mcp_db(move |c| {
            Ok(c.query_row(
                "SELECT sessionId, clientId, clientName, createdAt, hostKind FROM mcp_sessions
                 WHERE sessionId = ?1",
                params![id],
                session_row,
            )
            .optional()?)
        })
        .await
    }

    /// Agents an app started, oldest first.
    pub async fn mcp_sessions_for(&self, client_id: &str) -> StoreResult<Vec<McpSessionRow>> {
        let id = client_id.to_string();
        self.mcp_db(move |c| {
            collect(
                c,
                "SELECT sessionId, clientId, clientName, createdAt, hostKind FROM mcp_sessions
                 WHERE clientId = ?1 ORDER BY createdAt, sessionId",
                params![id],
                session_row,
            )
        })
        .await
    }

    /// Give `new_id` the same "started by" row as `old_id` (Start fresh).
    /// No-op when `old_id` has none.
    pub async fn copy_mcp_session(&self, old_id: &str, new_id: &str) -> StoreResult<()> {
        let (old, new) = (old_id.to_string(), new_id.to_string());
        self.mcp_db(move |c| {
            c.execute(
                "INSERT OR REPLACE INTO mcp_sessions (sessionId, clientId, clientName, createdAt, hostKind)
                 SELECT ?2, clientId, clientName, createdAt, hostKind FROM mcp_sessions
                 WHERE sessionId = ?1",
                params![old, new],
            )?;
            Ok(())
        })
        .await
    }
}
