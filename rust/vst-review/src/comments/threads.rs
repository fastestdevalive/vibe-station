//! Comment threads as users see them: validate, create, edit the draft, resolve,
//! attach, list and Copy as text. With [`crate::comments::sends`] this is the single
//! writer of the thread tables.
//!
//! **Logging:** ids and counts only, never comment text.

use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use vst_store::comment_attach::AttachPick;
use vst_store::comment_threads::NewThread;
use vst_types::artifacts::{ScopeKey, ScopeKind};
use vst_types::comment_anchor::{LineSpan, PathKind, MAX_AFFIX_CHARS};
use vst_types::comment_format::{append_block, path_has_control, strip_control_chars};
use vst_types::rest::comment_threads::{
    AttachCommentThreadsResponse, CommentThreadListQuery, CreateCommentThreadBody,
    RenderCommentThreadsBody, RenderCommentThreadsResponse, ThreadStatusFilter,
};
use vst_types::{
    CommentError, CommentTarget, CommentThread, MessageState, SentComments, TargetElement,
    TextSurface, MAX_COMMENT_QUOTE_BYTES, MAX_COMMENT_TEXT_BYTES, USER_AUTHOR,
};

use crate::comments::attach::ScopeAgents;
use crate::comments::handle::ReviewHandle;

/// Longest thread id and target key accepted.
const MAX_ID_LEN: usize = 100;
const MAX_KEY_BYTES: usize = 4096;

/// A scope's list (`GET .../comment-threads`).
pub type ThreadList = vst_types::rest::comment_threads::CommentThreadListResponse;

pub(crate) fn internal(e: impl std::fmt::Display) -> CommentError {
    CommentError::Internal(e.to_string())
}

/// A repo-relative path: non-empty, no control characters, not absolute, no
/// `..` segment.
fn valid_repo_path(path: &str) -> bool {
    !path.is_empty()
        && !path_has_control(path)
        && !path.starts_with('/')
        && !path.starts_with('\\')
        && !path.split('/').any(|seg| seg == "..")
}

pub(crate) fn clean_text(text: &str) -> Result<String, CommentError> {
    let text = strip_control_chars(text);
    if text.len() > MAX_COMMENT_TEXT_BYTES {
        return Err(CommentError::TextTooLong);
    }
    Ok(text)
}

fn clean_quote(quote: &str) -> Result<String, CommentError> {
    let quote = strip_control_chars(quote);
    if quote.len() > MAX_COMMENT_QUOTE_BYTES {
        return Err(CommentError::QuoteTooLong);
    }
    Ok(quote)
}

/// Longest element field of a region target.
fn short_element(e: &TargetElement) -> bool {
    [&e.role, &e.selector, &e.id, &e.file, &e.snippet]
        .into_iter()
        .flatten()
        .chain([&e.name])
        .all(|s| s.len() <= MAX_KEY_BYTES)
}

fn valid_span(s: Option<LineSpan>) -> bool {
    s.map_or(true, |l| l.start >= 1 && l.start <= l.end)
}

fn unit(v: f64) -> bool {
    (0.0..=1.0).contains(&v)
}

/// Shape checks and write-time sanitizing of a new target.
fn clean_target(target: CommentTarget) -> Result<CommentTarget, CommentError> {
    let bad = CommentError::InvalidTarget;
    Ok(match target {
        CommentTarget::Text(mut t) => {
            if (t.surface == TextSurface::Diff) != t.diff.is_some()
                || !valid_span(t.lines)
                || t.path.len() > MAX_KEY_BYTES
            {
                return Err(bad);
            }
            if let Some(d) = &t.diff {
                // The base reaches `git diff` at re-anchor time: a hex object id.
                if !valid_span(d.old)
                    || !valid_span(d.new)
                    || d.base_sha
                        .as_deref()
                        .is_some_and(|s| !vst_git::is_valid_base_sha(s))
                {
                    return Err(bad);
                }
            }
            t.quote = clean_quote(&t.quote)?;
            if t.quote.is_empty() && t.lines.is_none() && t.diff.is_none() {
                return Err(bad);
            }
            let prefix = strip_control_chars(&t.prefix);
            let skip = prefix.chars().count().saturating_sub(MAX_AFFIX_CHARS);
            t.prefix = prefix.chars().skip(skip).collect();
            t.suffix = strip_control_chars(&t.suffix)
                .chars()
                .take(MAX_AFFIX_CHARS)
                .collect();
            CommentTarget::Text(t)
        }
        CommentTarget::Unknown => return Err(bad),
        other => {
            let (mut r, wrap): (_, fn(_) -> CommentTarget) = match other {
                CommentTarget::Page(r) => (r, CommentTarget::Page),
                CommentTarget::Video(r) => (r, CommentTarget::Video),
                CommentTarget::Device(r) => (r, CommentTarget::Device),
                _ => return Err(bad),
            };
            if r.key.is_empty() || r.key.len() > MAX_KEY_BYTES || path_has_control(&r.key) {
                return Err(bad);
            }
            if let Some(a) = r.region {
                if !(unit(a.x) && unit(a.y) && a.w.map_or(true, unit) && a.h.map_or(true, unit)) {
                    return Err(bad);
                }
            }
            if !r.element.as_ref().map_or(true, short_element) {
                return Err(bad);
            }
            r.quote = r.quote.as_deref().map(clean_quote).transpose()?;
            // Set by the daemon only.
            r.source_tag = None;
            wrap(r)
        }
    })
}

/// The file a target points into, if it is file-backed.
pub(crate) fn file_of(target: &CommentTarget) -> Option<(&str, PathKind)> {
    match target {
        CommentTarget::Text(t) => Some((&t.path, t.path_kind)),
        CommentTarget::Page(r) | CommentTarget::Video(r) | CommentTarget::Device(r) => {
            r.path_kind.map(|k| (r.key.as_str(), k))
        }
        CommentTarget::Unknown => None,
    }
}

/// The size + mtime tag a file-backed region target carries.
pub(crate) fn source_tag(path: &Path) -> Option<String> {
    let meta = std::fs::metadata(path).ok().filter(|m| m.is_file())?;
    let mtime = meta.modified().ok()?.duration_since(UNIX_EPOCH).ok()?;
    Some(format!("{}:{}", meta.len(), mtime.as_millis()))
}

impl ReviewHandle {
    /// The header name of a scope that can hold comments.
    pub(crate) async fn require_comment_scope(
        &self,
        scope: &ScopeKey,
    ) -> Result<String, CommentError> {
        if scope.scope_kind == ScopeKind::Vibe {
            return Err(CommentError::UnsupportedForVibe);
        }
        self.scope_label(scope).await.ok_or(CommentError::NotFound)
    }

    pub(crate) async fn scope_agents(&self, scope: &ScopeKey) -> ScopeAgents {
        ScopeAgents::of(&self.0.store.get_all_projects().await, scope)
    }

    /// The absolute path of a target's file; checks the artifact read gate and
    /// the repo path shape.
    async fn target_file(
        &self,
        scope: &ScopeKey,
        path: &str,
        kind: PathKind,
    ) -> Result<Option<PathBuf>, CommentError> {
        match kind {
            PathKind::Artifact => {
                let p = PathBuf::from(path);
                if !p.is_absolute()
                    || path_has_control(path)
                    || self.0.artifacts.authorize_read(scope, &p).await.is_none()
                {
                    return Err(CommentError::InvalidPath);
                }
                Ok(Some(p))
            }
            PathKind::Repo => {
                if !valid_repo_path(path) {
                    return Err(CommentError::InvalidPath);
                }
                Ok(self.scope_root(scope).await.map(|r| r.join(path)))
            }
        }
    }

    /// Who first wrote the file, when it is an artifact of the scope.
    async fn file_maker(&self, scope: &ScopeKey, file: &Path) -> Option<String> {
        let canonical = tokio::fs::canonicalize(file).await.ok()?;
        let id = match self.0.artifacts.authorize_read(scope, file).await {
            Some(id) => id,
            None => self.0.artifacts.authorize_read(scope, &canonical).await?,
        };
        self.0.store.artifact_created_by(&id).await.ok().flatten()
    }

    /// Create a thread with its first draft (idempotent by id); `true` when new.
    pub async fn create_comment_thread(
        &self,
        scope: &ScopeKey,
        body: CreateCommentThreadBody,
    ) -> Result<(CommentThread, bool), CommentError> {
        self.require_comment_scope(scope).await?;
        if body.id.is_empty() || body.id.len() > MAX_ID_LEN || path_has_control(&body.id) {
            return Err(CommentError::InvalidTarget);
        }
        let existing = self.0.store.get_comment_thread(&body.id).await;
        if let Some(t) = existing.map_err(internal)? {
            return if (t.scope_kind, t.scope_id.as_str()) == (scope.scope_kind, &scope.scope_id) {
                Ok((t, false))
            } else {
                Err(CommentError::IdTaken)
            };
        }
        let text = clean_text(&body.text)?;
        let mut target = clean_target(body.target)?;
        let mut maker = body.opened_by;
        let mut html_file = None;
        let html = matches!(&target, CommentTarget::Text(t) if t.surface == TextSurface::Html);
        if let Some((path, kind)) = file_of(&target) {
            let file = self.target_file(scope, path, kind).await?;
            if let Some(file) = &file {
                maker = self.file_maker(scope, file).await.or(maker);
                if let CommentTarget::Page(r) | CommentTarget::Video(r) | CommentTarget::Device(r) =
                    &mut target
                {
                    r.source_tag = source_tag(file);
                }
                if html {
                    html_file = Some(file.clone());
                }
            }
        }
        // The daemon owns the lines of a comment on rendered HTML.
        if let CommentTarget::Text(t) = &mut target {
            if html {
                t.lines = self.html_source_lines(scope, t).await;
            }
        }
        if let Some(id) = body.picture_id.as_deref() {
            if self.comment_picture(scope, id).await.is_err() {
                return Err(CommentError::UnknownPicture);
            }
        }
        let pick = if body.attach {
            Some(self.scope_agents(scope).await.pick(maker.as_deref()))
        } else {
            None
        };
        let write = self
            .0
            .store
            .create_comment_thread(NewThread {
                id: body.id,
                scope: scope.clone(),
                target,
                picture_id: body.picture_id,
                message_id: uuid::Uuid::new_v4().to_string(),
                text,
                number: body.number,
                pick,
                now: self.now_iso(),
            })
            .await
            .map_err(internal)??;
        self.push_threads(&write.changed);
        if let Some(file) = html_file {
            self.recheck_path(scope, file);
        }
        Ok((write.thread, !write.changed.is_empty()))
    }

    pub async fn comment_thread(&self, id: &str) -> Result<CommentThread, CommentError> {
        self.0
            .store
            .get_comment_thread(id)
            .await
            .map_err(internal)?
            .ok_or(CommentError::NotFound)
    }

    /// Write the draft, or start a draft reply.
    pub async fn put_comment_draft(
        &self,
        thread_id: &str,
        text: &str,
    ) -> Result<CommentThread, CommentError> {
        let text = clean_text(text)?;
        let thread = self.comment_thread(thread_id).await?;
        let scope = ScopeKey {
            scope_kind: thread.scope_kind,
            scope_id: thread.scope_id.clone(),
        };
        // A reply goes back to whoever the thread was last sent to.
        let last = thread
            .messages
            .iter()
            .rev()
            .find_map(|m| m.sent_to.as_deref());
        let pick: AttachPick = self.scope_agents(&scope).await.pick(last);
        let write = self
            .0
            .store
            .put_comment_draft(
                thread_id,
                &uuid::Uuid::new_v4().to_string(),
                &text,
                pick,
                &self.now_iso(),
            )
            .await
            .map_err(internal)??;
        self.push_threads(&write.changed);
        Ok(write.thread)
    }

    /// Delete the draft; `true` when that deleted the thread.
    pub async fn delete_comment_draft(&self, thread_id: &str) -> Result<bool, CommentError> {
        let done = self
            .0
            .store
            .delete_comment_draft(thread_id, &self.now_iso())
            .await
            .map_err(internal)??;
        self.push_threads(std::slice::from_ref(&done.thread));
        Ok(done.thread_deleted)
    }

    fn push_one(&self, t: &CommentThread) {
        let scope = ScopeKey {
            scope_kind: t.scope_kind,
            scope_id: t.scope_id.clone(),
        };
        self.push_thread_ids(&scope, std::slice::from_ref(&t.id));
    }

    /// The user resolves a thread.
    pub async fn resolve_comment_thread(&self, id: &str) -> Result<CommentThread, CommentError> {
        let t = self
            .0
            .store
            .resolve_comment_thread(id, USER_AUTHOR, &self.now_iso())
            .await
            .map_err(internal)??;
        self.push_one(&t);
        Ok(t)
    }

    pub async fn reopen_comment_thread(&self, id: &str) -> Result<CommentThread, CommentError> {
        let t = self
            .0
            .store
            .reopen_comment_thread(id, &self.now_iso())
            .await
            .map_err(internal)??;
        self.push_one(&t);
        Ok(t)
    }

    /// Attach every draft of the scope to `session_id`, or detach them all.
    pub async fn attach_comment_threads(
        &self,
        scope: &ScopeKey,
        session_id: Option<String>,
    ) -> Result<AttachCommentThreadsResponse, CommentError> {
        self.require_comment_scope(scope).await?;
        if let Some(id) = &session_id {
            if !self.scope_agents(scope).await.receivable().contains(id) {
                return Err(CommentError::CannotAttach);
            }
        }
        let (changed, thread_ids) = self
            .0
            .store
            .attach_comment_drafts(scope, session_id.clone())
            .await
            .map_err(internal)?;
        self.push_threads(&changed);
        Ok(AttachCommentThreadsResponse {
            attached_to: session_id.filter(|_| !thread_ids.is_empty()),
            thread_ids,
        })
    }

    /// Attach (or, with `None`, detach) only the listed drafts.
    pub async fn attach_some_comment_threads(
        &self,
        scope: &ScopeKey,
        session_id: Option<String>,
        thread_ids: Vec<String>,
    ) -> Result<AttachCommentThreadsResponse, CommentError> {
        self.require_comment_scope(scope).await?;
        if thread_ids.is_empty() {
            return Err(CommentError::InvalidTarget);
        }
        if let Some(id) = &session_id {
            if !self.scope_agents(scope).await.receivable().contains(id) {
                return Err(CommentError::CannotAttach);
            }
        }
        let changed = self
            .0
            .store
            .attach_some_comment_drafts(scope, session_id, thread_ids.clone())
            .await
            .map_err(internal)??;
        self.push_threads(&changed);
        let meta = self
            .0
            .store
            .comment_scope_meta(scope)
            .await
            .map_err(internal)?;
        Ok(AttachCommentThreadsResponse {
            attached_to: meta.attached_to,
            thread_ids,
        })
    }

    /// A scope's threads with what the list shows beside them.
    pub async fn list_comment_threads(
        &self,
        scope: &ScopeKey,
        query: CommentThreadListQuery,
    ) -> Result<ThreadList, CommentError> {
        self.require_comment_scope(scope).await?;
        let open_only = query.status == ThreadStatusFilter::Open;
        let mut threads = self
            .0
            .store
            .list_comment_threads(scope, open_only, query.key)
            .await
            .map_err(internal)?;
        self.with_turns(&mut threads).await;
        let meta = self
            .0
            .store
            .comment_scope_meta(scope)
            .await
            .map_err(internal)?;
        Ok(ThreadList {
            threads,
            next_number: meta.next_number,
            resolved_count: meta.resolved_count,
            attached_to: meta.attached_to,
            terminal_deliveries: self.thread_terminal_deliveries(scope).await?,
            attach_by_thread_ids: true,
        })
    }

    /// Copy as text: the given threads (default: every one with an unsent
    /// comment). Nothing changes and no size limit applies.
    pub async fn render_comment_threads(
        &self,
        scope: &ScopeKey,
        body: RenderCommentThreadsBody,
    ) -> Result<RenderCommentThreadsResponse, CommentError> {
        let name = self.require_comment_scope(scope).await?;
        let mut threads = self
            .0
            .store
            .list_comment_threads(scope, false, None)
            .await
            .map_err(internal)?;
        threads.sort_by(|a, b| (&a.key, a.number).cmp(&(&b.key, b.number)));
        let mut items = Vec::new();
        for t in &threads {
            let unsent = t.messages.iter().find(|m| m.state != MessageState::Sent);
            let message = match &body.thread_ids {
                Some(ids) if ids.contains(&t.id) => {
                    unsent.or_else(|| t.messages.iter().rev().find(|m| m.author == USER_AUTHOR))
                }
                Some(_) => None,
                None => unsent,
            };
            if let Some(m) = message.filter(|_| t.target != CommentTarget::Unknown) {
                items.push(vst_store::comment_rows::sent_item(t, m));
            }
        }
        let count = items.len();
        let comments = SentComments {
            send_id: String::new(),
            scope_name: name,
            items,
        };
        let block = self.render_comments(scope, &comments).await;
        let text = append_block(body.message.as_deref().unwrap_or("").trim_end(), &block);
        Ok(RenderCommentThreadsResponse {
            bytes: u32::try_from(text.len()).unwrap_or(u32::MAX),
            count: u32::try_from(count).unwrap_or(u32::MAX),
            text,
        })
    }
}
