//! Comment pictures on disk:
//! `<data home>/projects/<project>/comment-pictures/<scopeId>/<sha256>.<ext>`.
//! The id is the content hash, the type is sniffed from the bytes, and width and
//! height come from the image header.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use sha2::{Digest, Sha256};
use vst_types::artifacts::{ScopeKey, ScopeKind};
use vst_types::comment_format::render_comment_block;
use vst_types::rest::comment_threads::CommentPictureResponse;
use vst_types::{CommentError, SentComments, MAX_COMMENT_PICTURE_BYTES};

use crate::comments::handle::ReviewHandle;

const DIR: &str = "comment-pictures";
/// Unreferenced pictures younger than this survive a sweep (an unsent box may
/// still hold one).
pub const PICTURE_KEEP: Duration = Duration::from_secs(7 * 24 * 3600);
const TYPES: [(&str, &str); 3] = [
    ("png", "image/png"),
    ("jpg", "image/jpeg"),
    ("webp", "image/webp"),
];

/// What the header of an accepted image says.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ImageInfo {
    pub ext: &'static str,
    pub width: u32,
    pub height: u32,
}

fn be16(b: &[u8], at: usize) -> Option<u32> {
    Some(u32::from(u16::from_be_bytes(
        b.get(at..at + 2)?.try_into().ok()?,
    )))
}

fn le24(b: &[u8], at: usize) -> Option<u32> {
    let s = b.get(at..at + 3)?;
    Some(u32::from(s[0]) | u32::from(s[1]) << 8 | u32::from(s[2]) << 16)
}

fn png(b: &[u8]) -> Option<(u32, u32)> {
    if !b.starts_with(b"\x89PNG\r\n\x1a\n") || b.get(12..16) != Some(b"IHDR") {
        return None;
    }
    let dim = |at: usize| Some(u32::from_be_bytes(b.get(at..at + 4)?.try_into().ok()?));
    Some((dim(16)?, dim(20)?))
}

fn jpeg(b: &[u8]) -> Option<(u32, u32)> {
    if !b.starts_with(&[0xff, 0xd8, 0xff]) {
        return None;
    }
    let mut at = 2;
    loop {
        if *b.get(at)? != 0xff {
            return None;
        }
        let marker = *b.get(at + 1)?;
        match marker {
            0xff => at += 1,
            // Markers without a length.
            0x01 | 0xd0..=0xd8 => at += 2,
            // Start of frame (not DHT, JPG, DAC): height then width.
            0xc0..=0xcf if !matches!(marker, 0xc4 | 0xc8 | 0xcc) => {
                return Some((be16(b, at + 7)?, be16(b, at + 5)?));
            }
            // Scan data before any frame header.
            0xda | 0xd9 => return None,
            _ => at += 2 + usize::try_from(be16(b, at + 2)?).ok()?,
        }
    }
}

fn webp(b: &[u8]) -> Option<(u32, u32)> {
    if b.get(..4) != Some(b"RIFF") || b.get(8..12) != Some(b"WEBP") {
        return None;
    }
    match b.get(12..16)? {
        b"VP8X" => Some((le24(b, 24)? + 1, le24(b, 27)? + 1)),
        b"VP8L" if *b.get(20)? == 0x2f => {
            let bits = u32::from_le_bytes(b.get(21..25)?.try_into().ok()?);
            Some(((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1))
        }
        b"VP8 " if b.get(23..26) == Some(&[0x9d, 0x01, 0x2a]) => {
            let dim = |at: usize| {
                let s = b.get(at..at + 2)?;
                Some(u32::from(u16::from_le_bytes([s[0], s[1]]) & 0x3fff))
            };
            Some((dim(26)?, dim(28)?))
        }
        _ => None,
    }
}

/// The type and size of a png, jpeg or webp; `None` for anything else.
pub fn sniff(bytes: &[u8]) -> Option<ImageInfo> {
    let (ext, (width, height)) = png(bytes)
        .map(|d| ("png", d))
        .or_else(|| jpeg(bytes).map(|d| ("jpg", d)))
        .or_else(|| webp(bytes).map(|d| ("webp", d)))?;
    (width > 0 && height > 0).then_some(ImageInfo { ext, width, height })
}

/// A picture id is a lowercase sha-256 (it becomes a file name).
fn valid_id(id: &str) -> bool {
    id.len() == 64 && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn file_in(dir: &Path, id: &str) -> Option<(PathBuf, &'static str)> {
    TYPES.iter().find_map(|(ext, mime)| {
        let path = dir.join(format!("{id}.{ext}"));
        path.is_file().then_some((path, *mime))
    })
}

/// Every `<project>/comment-pictures/<scope>` directory.
fn scope_dirs(home: &Path) -> Vec<PathBuf> {
    let list = |p: PathBuf| {
        std::fs::read_dir(p)
            .into_iter()
            .flatten()
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.is_dir())
    };
    list(home.join("projects"))
        .flat_map(|project| list(project.join(DIR)).collect::<Vec<_>>())
        .collect()
}

/// Render the block of `comments`, naming the pictures found in `dir`.
pub(crate) fn render_in(dir: Option<&Path>, comments: &SentComments) -> String {
    render_comment_block(comments, &|id| {
        let (path, _) = file_in(dir?, valid_id(id).then_some(id)?)?;
        Some(path.to_string_lossy().into_owned())
    })
}

fn write_picture(dir: &Path, name: &str, bytes: &[u8]) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    // Rename over the target: never a half-written picture, and a repeat
    // upload renews the file's age.
    let tmp = dir.join(format!(".{}.tmp", uuid::Uuid::new_v4()));
    std::fs::write(&tmp, bytes)?;
    std::fs::rename(&tmp, dir.join(name)).inspect_err(|_| {
        let _ = std::fs::remove_file(&tmp);
    })
}

fn sweep(home: &Path, referenced: &HashSet<String>, now: SystemTime) -> u32 {
    let mut removed = 0;
    for file in scope_dirs(home)
        .into_iter()
        .filter_map(|d| std::fs::read_dir(d).ok())
        .flatten()
        .flatten()
    {
        let path = file.path();
        let id = path.file_stem().and_then(|s| s.to_str()).unwrap_or("");
        let old = file
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|m| now.duration_since(m).ok())
            .is_some_and(|age| age > PICTURE_KEEP);
        if old && !referenced.contains(id) && std::fs::remove_file(&path).is_ok() {
            removed += 1;
        }
    }
    removed
}

impl ReviewHandle {
    pub(crate) async fn picture_dir(&self, scope: &ScopeKey) -> Result<PathBuf, CommentError> {
        let home = self
            .data_home()
            .ok_or_else(|| CommentError::Internal("no data home".into()))?;
        let project = match scope.scope_kind {
            ScopeKind::Project => Some(scope.scope_id.clone()),
            ScopeKind::Worktree => self
                .0
                .store
                .get_all_projects()
                .await
                .into_iter()
                .find(|p| p.worktrees.iter().any(|w| w.id == scope.scope_id))
                .map(|p| p.id),
            ScopeKind::Vibe => None,
        }
        .ok_or(CommentError::NotFound)?;
        Ok(home
            .join("projects")
            .join(project)
            .join(DIR)
            .join(&scope.scope_id))
    }

    /// Save an uploaded picture (png, jpeg or webp, at most 10 MB).
    pub async fn upload_comment_picture(
        &self,
        scope: &ScopeKey,
        bytes: Vec<u8>,
    ) -> Result<CommentPictureResponse, CommentError> {
        self.require_comment_scope(scope).await?;
        if bytes.len() > MAX_COMMENT_PICTURE_BYTES {
            return Err(CommentError::PictureTooLarge);
        }
        let info = sniff(&bytes).ok_or(CommentError::InvalidPicture)?;
        let dir = self.picture_dir(scope).await?;
        let id = tokio::task::spawn_blocking(move || {
            let id: String = Sha256::digest(&bytes)
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect();
            write_picture(&dir, &format!("{id}.{}", info.ext), &bytes).map(|()| id)
        })
        .await
        .map_err(|e| CommentError::Internal(e.to_string()))?
        .map_err(|e| CommentError::Internal(e.to_string()))?;
        Ok(CommentPictureResponse {
            picture_id: id,
            width: info.width,
            height: info.height,
        })
    }

    /// The file and content type of a scope's picture (serve it with `nosniff`).
    pub async fn comment_picture(
        &self,
        scope: &ScopeKey,
        picture_id: &str,
    ) -> Result<(PathBuf, &'static str), CommentError> {
        if !valid_id(picture_id) {
            return Err(CommentError::NotFound);
        }
        let dir = self.picture_dir(scope).await?;
        file_in(&dir, picture_id).ok_or(CommentError::NotFound)
    }

    /// The block an agent gets for `comments` of `scope`.
    pub(crate) async fn render_comments(
        &self,
        scope: &ScopeKey,
        comments: &SentComments,
    ) -> String {
        render_in(self.picture_dir(scope).await.ok().as_deref(), comments)
    }

    /// Delete a gone scope's picture folder.
    pub(crate) async fn remove_scope_pictures(&self, scope: &ScopeKey) {
        let Some(home) = self.data_home() else { return };
        let id = scope.scope_id.clone();
        let _ = tokio::task::spawn_blocking(move || {
            for dir in scope_dirs(&home) {
                if dir.file_name().is_some_and(|n| n.to_str() == Some(&id)) {
                    let _ = std::fs::remove_dir_all(dir);
                }
            }
        })
        .await;
    }

    /// Delete pictures no thread uses that are older than [`PICTURE_KEEP`];
    /// returns how many.
    pub async fn sweep_comment_pictures(&self) -> u32 {
        let Some(home) = self.data_home() else {
            return 0;
        };
        let referenced = match self.0.store.referenced_comment_pictures().await {
            Ok(r) => r,
            Err(e) => {
                tracing::warn!("[vst] picture sweep skipped: {e}");
                return 0;
            }
        };
        tokio::task::spawn_blocking(move || sweep(&home, &referenced, SystemTime::now()))
            .await
            .unwrap_or(0)
    }
}
