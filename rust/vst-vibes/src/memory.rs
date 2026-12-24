//! Per-Vibe memory files (`VIBE.md`, `MEMORY.md`, `memory/<topic>.md`),
//! shadow copies, hash-based external-edit detection, and entry operations.
//!
//! **Privacy invariant:** memory bodies are NEVER logged.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use vst_types::events::Broadcaster;
use vst_types::rest::vibes::{MemoryEntry, VibeAboutResponse, VibeTopicResponse, VibeTopicSummary};
use vst_types::ServerEvent;

use crate::redaction::redact_secrets;
use crate::service::VibeError;

pub const MEMORY_LINE_CAP: usize = 200;

/// Memory snapshot read for `build_vibe_prompt` in `vst-agents`.
#[derive(Clone, Debug, Default)]
pub struct VibePromptMemory {
    pub about: String,
    pub memory_lines: Vec<String>,
    pub topics: Vec<VibeTopicSummary>,
}

/// Read `VIBE.md`, `MEMORY.md` (capped at 200 lines), and topic summaries for
/// prompt building. Best-effort: missing files yield empty fields.
#[must_use]
pub fn read_vibe_prompt_memory(data_vibes_root: &Path, vibe_id: &str) -> VibePromptMemory {
    let dir = data_vibes_root.join(vibe_id);
    let about = std::fs::read_to_string(dir.join("VIBE.md")).unwrap_or_default();
    let mem_raw = std::fs::read_to_string(dir.join("MEMORY.md")).unwrap_or_default();
    let memory_lines = parse_memory_entries(&mem_raw)
        .into_iter()
        .take(MEMORY_LINE_CAP)
        .map(|e| e.text)
        .collect();
    let topics = list_topics_sync(&dir).unwrap_or_default();
    VibePromptMemory {
        about,
        memory_lines,
        topics,
    }
}

/// A missing file is empty. Any other failure is returned: treating it as empty
/// would let the next write replace what is there.
fn read_or_empty(path: &Path) -> Result<String, VibeError> {
    match std::fs::read_to_string(path) {
        Ok(text) => Ok(text),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        Err(e) => Err(e.into()),
    }
}

pub(crate) fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

pub(crate) fn validate_topic_name(name: &str) -> Result<(), VibeError> {
    if name.is_empty()
        || name.len() > 64
        || !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(VibeError::InvalidTopic(
            "topic name must be 1..=64 ASCII alphanumeric, '-' or '_' characters".to_string(),
        ));
    }
    Ok(())
}

/// Map a wire `file` identifier (`"VIBE.md"`, `"MEMORY.md"`, `"topic:<name>"`)
/// to `(disk_rel_path, shadow_rel_path, canonical_file_key)`.
pub(crate) fn resolve_memory_file_key(file: &str) -> Result<(PathBuf, PathBuf, String), VibeError> {
    if file == "VIBE.md" {
        return Ok((
            PathBuf::from("VIBE.md"),
            PathBuf::from(".shadow").join("VIBE.md"),
            "VIBE.md".to_string(),
        ));
    }
    if file == "MEMORY.md" {
        return Ok((
            PathBuf::from("MEMORY.md"),
            PathBuf::from(".shadow").join("MEMORY.md"),
            "MEMORY.md".to_string(),
        ));
    }
    if let Some(topic) = file.strip_prefix("topic:") {
        validate_topic_name(topic)?;
        let rel = PathBuf::from("memory").join(format!("{topic}.md"));
        let shadow = PathBuf::from(".shadow").join(&rel);
        return Ok((rel, shadow, format!("topic:{topic}")));
    }
    Err(VibeError::InvalidFileKey(
        "file must be VIBE.md, MEMORY.md, or topic:<name>".to_string(),
    ))
}

pub(crate) fn init_vibe_memory_dir(vibe_dir: &Path) -> Result<(), VibeError> {
    std::fs::create_dir_all(vibe_dir.join(".shadow").join("memory"))?;
    std::fs::create_dir_all(vibe_dir.join("memory"))?;
    let mut hashes = BTreeMap::new();
    for name in ["VIBE.md", "MEMORY.md"] {
        let p = vibe_dir.join(name);
        if !p.exists() {
            std::fs::write(&p, "")?;
        }
        let content = std::fs::read(&p)?;
        std::fs::write(vibe_dir.join(".shadow").join(name), &content)?;
        hashes.insert(
            name.to_string(),
            HashRecord {
                hash: sha256_hex(&content),
                external: false,
            },
        );
    }
    save_hashes(vibe_dir, &hashes)?;
    Ok(())
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HashRecord {
    hash: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    external: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(untagged)]
enum StoredHashEntry {
    Legacy(String),
    Record(HashRecord),
}

impl From<StoredHashEntry> for HashRecord {
    fn from(entry: StoredHashEntry) -> Self {
        match entry {
            StoredHashEntry::Legacy(hash) => Self {
                hash,
                external: false,
            },
            StoredHashEntry::Record(rec) => rec,
        }
    }
}

fn hashes_path(vibe_dir: &Path) -> PathBuf {
    vibe_dir.join(".hashes.json")
}

fn load_hashes(vibe_dir: &Path) -> BTreeMap<String, HashRecord> {
    let Ok(raw) = std::fs::read_to_string(hashes_path(vibe_dir)) else {
        return BTreeMap::new();
    };
    let parsed: BTreeMap<String, StoredHashEntry> = serde_json::from_str(&raw).unwrap_or_default();
    parsed
        .into_iter()
        .map(|(k, v)| (k, HashRecord::from(v)))
        .collect()
}

fn save_hashes(vibe_dir: &Path, hashes: &BTreeMap<String, HashRecord>) -> Result<(), VibeError> {
    let json = serde_json::to_string_pretty(hashes)
        .map_err(|e| VibeError::Internal(format!("serialize hashes: {e}")))?;
    std::fs::write(hashes_path(vibe_dir), json)?;
    Ok(())
}

/// Returns `true` if any tracked memory file in `vibe_dir` has an unacknowledged
/// external edit (`external: true` in `.hashes.json`).
#[must_use]
pub fn has_any_external_pending(vibe_dir: &Path) -> bool {
    load_hashes(vibe_dir).values().any(|r| r.external)
}

/// Count changed lines between `shadow` and `disk` using line-level LCS.
/// Returns at least 1 if the strings differ, or 0 if identical.
fn line_diff_count(shadow: &str, disk: &str) -> usize {
    if shadow == disk {
        return 0;
    }
    let a: Vec<&str> = shadow.lines().collect();
    let b: Vec<&str> = disk.lines().collect();
    let m = a.len();
    let n = b.len();
    let mut prev = vec![0usize; n + 1];
    let mut curr = vec![0usize; n + 1];
    for i in 0..m {
        for j in 0..n {
            curr[j + 1] = if a[i] == b[j] {
                prev[j] + 1
            } else {
                prev[j + 1].max(curr[j])
            };
        }
        std::mem::swap(&mut prev, &mut curr);
        curr.fill(0);
    }
    let lcs = prev[n];
    let removed = m.saturating_sub(lcs);
    let added = n.saturating_sub(lcs);
    removed.max(added).max(1)
}

fn write_tracked_file(
    vibe_dir: &Path,
    file_key: &str,
    rel: &Path,
    shadow_rel: &Path,
    content: &str,
    supersedes: bool,
) -> Result<String, VibeError> {
    let disk_path = vibe_dir.join(rel);
    let shadow_path = vibe_dir.join(shadow_rel);
    if let Some(p) = disk_path.parent() {
        std::fs::create_dir_all(p)?;
    }
    if let Some(p) = shadow_path.parent() {
        std::fs::create_dir_all(p)?;
    }
    std::fs::write(&disk_path, content.as_bytes())?;
    let mut hashes = load_hashes(vibe_dir);
    let external_pending = if supersedes {
        false
    } else {
        hashes.get(file_key).is_some_and(|r| r.external)
    };
    if !external_pending {
        std::fs::write(&shadow_path, content.as_bytes())?;
    }
    let hash = sha256_hex(content.as_bytes());
    hashes.insert(
        file_key.to_string(),
        HashRecord {
            hash: hash.clone(),
            external: external_pending,
        },
    );
    save_hashes(vibe_dir, &hashes)?;
    Ok(hash)
}

fn update_shadow_entries<F>(vibe_dir: &Path, shadow_rel: &Path, f: F) -> Result<(), VibeError>
where
    F: FnOnce(&mut Vec<MemoryEntry>),
{
    let shadow_path = vibe_dir.join(shadow_rel);
    let raw = read_or_empty(&shadow_path)?;
    let mut entries = parse_memory_entries(&raw);
    f(&mut entries);
    if let Some(p) = shadow_path.parent() {
        std::fs::create_dir_all(p)?;
    }
    std::fs::write(&shadow_path, serialize_memory_entries(&entries).as_bytes())?;
    Ok(())
}

/// Check whether `file_key` on disk differs from `.hashes.json`. If so, emit
/// `vibe:external` (without body), keep `.shadow/<file>` untouched, and persist
/// `external: true` in `.hashes.json`.
fn check_external_and_notify(
    vibe_id: &str,
    vibe_dir: &Path,
    file_key: &str,
    rel: &Path,
    shadow_rel: &Path,
    broadcaster: &Broadcaster,
) -> (String, bool) {
    let disk_path = vibe_dir.join(rel);
    let bytes = std::fs::read(&disk_path).unwrap_or_default();
    let current_hash = sha256_hex(&bytes);
    let mut hashes = load_hashes(vibe_dir);
    let mut external_pending = hashes.get(file_key).is_some_and(|r| r.external);
    if let Some(recorded) = hashes.get_mut(file_key) {
        if recorded.hash != current_hash {
            let shadow_text =
                std::fs::read_to_string(vibe_dir.join(shadow_rel)).unwrap_or_default();
            let disk_text = String::from_utf8_lossy(&bytes);
            let changed_lines = line_diff_count(&shadow_text, &disk_text);
            recorded.hash = current_hash.clone();
            recorded.external = true;
            external_pending = true;
            let _ = save_hashes(vibe_dir, &hashes);
            broadcaster.send(ServerEvent::VibeExternal {
                vibe_id: vibe_id.to_string(),
                file: file_key.to_string(),
                changed_lines,
                previous: None,
            });
        }
    }
    (current_hash, external_pending)
}

/// Parse `MEMORY.md` lines into `MemoryEntry` items.
/// API-written lines use `- <!-- id:<entryId> --> <text>`.
/// Externally-added lines get a deterministic `ext_<hash>` id.
#[must_use]
pub fn parse_memory_entries(raw: &str) -> Vec<MemoryEntry> {
    let mut out = Vec::new();
    for (idx, line) in raw.lines().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let body = trimmed.strip_prefix("- ").unwrap_or(trimmed);
        if let Some(rest) = body.strip_prefix("<!-- id:") {
            if let Some(end_tag) = rest.find(" -->") {
                let entry_id = rest[..end_tag].trim().to_string();
                let text = rest[end_tag + 4..].trim().to_string();
                if !entry_id.is_empty() {
                    out.push(MemoryEntry { entry_id, text });
                    continue;
                }
            }
        }
        let digest = sha256_hex(format!("{idx}:{body}").as_bytes());
        out.push(MemoryEntry {
            entry_id: format!("ext_{}", &digest[..8]),
            text: body.to_string(),
        });
    }
    out
}

fn serialize_memory_entries(entries: &[MemoryEntry]) -> String {
    if entries.is_empty() {
        return String::new();
    }
    let mut out = String::new();
    for entry in entries {
        out.push_str(&format!(
            "- <!-- id:{} --> {}\n",
            entry.entry_id, entry.text
        ));
    }
    out
}

fn sanitize_entry_text(text: &str) -> Result<String, VibeError> {
    let collapsed: String = text
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let redacted = redact_secrets(&collapsed);
    let trimmed = redacted.trim().to_string();
    if trimmed.is_empty() {
        return Err(VibeError::Validation(
            "memory entry text must not be empty".to_string(),
        ));
    }
    Ok(trimmed)
}

pub(crate) fn get_about_sync(
    vibe_id: &str,
    vibe_dir: &Path,
    broadcaster: &Broadcaster,
) -> Result<VibeAboutResponse, VibeError> {
    let rel = Path::new("VIBE.md");
    let shadow = Path::new(".shadow").join("VIBE.md");
    let text = read_or_empty(&vibe_dir.join(rel))?;
    let (hash, external_pending) =
        check_external_and_notify(vibe_id, vibe_dir, "VIBE.md", rel, &shadow, broadcaster);
    Ok(VibeAboutResponse {
        text,
        hash,
        external_pending,
    })
}

pub(crate) fn put_about_sync(
    vibe_id: &str,
    vibe_dir: &Path,
    text: &str,
    broadcaster: &Broadcaster,
) -> Result<VibeAboutResponse, VibeError> {
    let redacted = redact_secrets(text);
    let rel = Path::new("VIBE.md");
    let shadow = Path::new(".shadow").join("VIBE.md");
    let _ = check_external_and_notify(vibe_id, vibe_dir, "VIBE.md", rel, &shadow, broadcaster);
    let hash = write_tracked_file(vibe_dir, "VIBE.md", rel, &shadow, &redacted, true)?;
    Ok(VibeAboutResponse {
        text: redacted,
        hash,
        external_pending: false,
    })
}

pub(crate) fn list_memory_sync(
    vibe_id: &str,
    vibe_dir: &Path,
    broadcaster: &Broadcaster,
) -> Result<Vec<MemoryEntry>, VibeError> {
    let rel = Path::new("MEMORY.md");
    let shadow = Path::new(".shadow").join("MEMORY.md");
    let raw = read_or_empty(&vibe_dir.join(rel))?;
    let entries = parse_memory_entries(&raw);
    let _ = check_external_and_notify(vibe_id, vibe_dir, "MEMORY.md", rel, &shadow, broadcaster);
    Ok(entries)
}

pub(crate) fn add_memory_entry_sync(
    vibe_id: &str,
    vibe_dir: &Path,
    text: &str,
    broadcaster: &Broadcaster,
) -> Result<MemoryEntry, VibeError> {
    let clean = sanitize_entry_text(text)?;
    let rel = Path::new("MEMORY.md");
    let shadow = Path::new(".shadow").join("MEMORY.md");
    // Read first: an unreadable file must not be recorded as an external edit.
    let raw = read_or_empty(&vibe_dir.join(rel))?;
    let (_, external_pending) =
        check_external_and_notify(vibe_id, vibe_dir, "MEMORY.md", rel, &shadow, broadcaster);
    let mut entries = parse_memory_entries(&raw);
    if entries.len() >= MEMORY_LINE_CAP {
        return Err(VibeError::MemoryCapReached(MEMORY_LINE_CAP));
    }
    let entry_id = format!("e_{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
    let entry = MemoryEntry {
        entry_id,
        text: clean,
    };
    entries.push(entry.clone());
    let serialized = serialize_memory_entries(&entries);
    write_tracked_file(vibe_dir, "MEMORY.md", rel, &shadow, &serialized, false)?;
    if external_pending {
        let added = entry.clone();
        update_shadow_entries(vibe_dir, &shadow, |shadow_entries| {
            shadow_entries.push(added);
        })?;
    }
    Ok(entry)
}

pub(crate) fn replace_memory_entry_sync(
    vibe_id: &str,
    vibe_dir: &Path,
    entry_id: &str,
    text: &str,
    broadcaster: &Broadcaster,
) -> Result<MemoryEntry, VibeError> {
    let clean = sanitize_entry_text(text)?;
    let rel = Path::new("MEMORY.md");
    let shadow = Path::new(".shadow").join("MEMORY.md");
    // Read first: an unreadable file must not be recorded as an external edit.
    let raw = read_or_empty(&vibe_dir.join(rel))?;
    let (_, external_pending) =
        check_external_and_notify(vibe_id, vibe_dir, "MEMORY.md", rel, &shadow, broadcaster);
    let mut entries = parse_memory_entries(&raw);
    let Some(target) = entries.iter_mut().find(|e| e.entry_id == entry_id) else {
        return Err(VibeError::MemoryEntryGone(entry_id.to_string()));
    };
    target.text = clean.clone();
    let updated = target.clone();
    let serialized = serialize_memory_entries(&entries);
    write_tracked_file(vibe_dir, "MEMORY.md", rel, &shadow, &serialized, false)?;
    if external_pending {
        update_shadow_entries(vibe_dir, &shadow, |shadow_entries| {
            if let Some(t) = shadow_entries.iter_mut().find(|e| e.entry_id == entry_id) {
                t.text = clean;
            }
        })?;
    }
    Ok(updated)
}

pub(crate) fn delete_memory_entry_sync(
    vibe_id: &str,
    vibe_dir: &Path,
    entry_id: &str,
    broadcaster: &Broadcaster,
) -> Result<(), VibeError> {
    let rel = Path::new("MEMORY.md");
    let shadow = Path::new(".shadow").join("MEMORY.md");
    // Read first: an unreadable file must not be recorded as an external edit.
    let raw = read_or_empty(&vibe_dir.join(rel))?;
    let (_, external_pending) =
        check_external_and_notify(vibe_id, vibe_dir, "MEMORY.md", rel, &shadow, broadcaster);
    let mut entries = parse_memory_entries(&raw);
    let before = entries.len();
    entries.retain(|e| e.entry_id != entry_id);
    if entries.len() == before {
        return Err(VibeError::MemoryEntryGone(entry_id.to_string()));
    }
    let serialized = serialize_memory_entries(&entries);
    write_tracked_file(vibe_dir, "MEMORY.md", rel, &shadow, &serialized, false)?;
    if external_pending {
        update_shadow_entries(vibe_dir, &shadow, |shadow_entries| {
            shadow_entries.retain(|e| e.entry_id != entry_id);
        })?;
    }
    Ok(())
}

pub(crate) fn list_topics_sync(vibe_dir: &Path) -> Result<Vec<VibeTopicSummary>, VibeError> {
    let mem_dir = vibe_dir.join("memory");
    let Ok(rd) = std::fs::read_dir(&mem_dir) else {
        return Ok(Vec::new());
    };
    let mut topics = Vec::new();
    for entry in rd.flatten() {
        let path = entry.path();
        if path.extension().and_then(|s| s.to_str()) != Some("md") {
            continue;
        }
        let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        if validate_topic_name(stem).is_err() {
            continue;
        }
        let content = std::fs::read_to_string(&path).unwrap_or_default();
        let first_line = content
            .lines()
            .map(str::trim)
            .find(|l| !l.is_empty())
            .unwrap_or("")
            .to_string();
        topics.push(VibeTopicSummary {
            name: stem.to_string(),
            first_line,
        });
    }
    topics.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(topics)
}

pub(crate) fn get_topic_sync(
    vibe_id: &str,
    vibe_dir: &Path,
    name: &str,
    broadcaster: &Broadcaster,
) -> Result<VibeTopicResponse, VibeError> {
    validate_topic_name(name)?;
    let rel = PathBuf::from("memory").join(format!("{name}.md"));
    let shadow = PathBuf::from(".shadow").join(&rel);
    let disk_path = vibe_dir.join(&rel);
    if !disk_path.exists() {
        return Err(VibeError::TopicNotFound(name.to_string()));
    }
    let text = std::fs::read_to_string(&disk_path)?;
    let key = format!("topic:{name}");
    let (hash, external_pending) =
        check_external_and_notify(vibe_id, vibe_dir, &key, &rel, &shadow, broadcaster);
    Ok(VibeTopicResponse {
        name: name.to_string(),
        text,
        hash,
        external_pending,
    })
}

pub(crate) fn put_topic_sync(
    vibe_id: &str,
    vibe_dir: &Path,
    name: &str,
    text: &str,
    broadcaster: &Broadcaster,
) -> Result<VibeTopicResponse, VibeError> {
    validate_topic_name(name)?;
    let redacted = redact_secrets(text);
    let rel = PathBuf::from("memory").join(format!("{name}.md"));
    let shadow = PathBuf::from(".shadow").join(&rel);
    let key = format!("topic:{name}");
    let _ = check_external_and_notify(vibe_id, vibe_dir, &key, &rel, &shadow, broadcaster);
    let hash = write_tracked_file(vibe_dir, &key, &rel, &shadow, &redacted, true)?;
    Ok(VibeTopicResponse {
        name: name.to_string(),
        text: redacted,
        hash,
        external_pending: false,
    })
}

pub(crate) fn delete_topic_sync(
    vibe_id: &str,
    vibe_dir: &Path,
    name: &str,
    broadcaster: &Broadcaster,
) -> Result<(), VibeError> {
    validate_topic_name(name)?;
    let rel = PathBuf::from("memory").join(format!("{name}.md"));
    let shadow_path = vibe_dir.join(".shadow").join(&rel);
    let disk_path = vibe_dir.join(&rel);
    if !disk_path.exists() {
        return Err(VibeError::TopicNotFound(name.to_string()));
    }
    let key = format!("topic:{name}");
    let _ = check_external_and_notify(
        vibe_id,
        vibe_dir,
        &key,
        &rel,
        &PathBuf::from(".shadow").join(&rel),
        broadcaster,
    );
    std::fs::remove_file(&disk_path)?;
    if shadow_path.exists() {
        let _ = std::fs::remove_file(&shadow_path);
    }
    let mut hashes = load_hashes(vibe_dir);
    hashes.remove(&key);
    save_hashes(vibe_dir, &hashes)?;
    Ok(())
}

pub(crate) fn keep_external_sync(vibe_dir: &Path, file: &str) -> Result<(), VibeError> {
    let (rel, shadow_rel, key) = resolve_memory_file_key(file)?;
    let disk_path = vibe_dir.join(&rel);
    let shadow_path = vibe_dir.join(&shadow_rel);
    let content = std::fs::read(&disk_path).unwrap_or_default();
    if let Some(p) = shadow_path.parent() {
        std::fs::create_dir_all(p)?;
    }
    std::fs::write(&shadow_path, &content)?;
    let mut hashes = load_hashes(vibe_dir);
    hashes.insert(
        key,
        HashRecord {
            hash: sha256_hex(&content),
            external: false,
        },
    );
    save_hashes(vibe_dir, &hashes)?;
    Ok(())
}

pub(crate) fn revert_external_sync(vibe_dir: &Path, file: &str) -> Result<(), VibeError> {
    let (rel, shadow_rel, key) = resolve_memory_file_key(file)?;
    let disk_path = vibe_dir.join(&rel);
    let shadow_path = vibe_dir.join(&shadow_rel);
    if shadow_path.exists() {
        let content = std::fs::read(&shadow_path)?;
        if let Some(p) = disk_path.parent() {
            std::fs::create_dir_all(p)?;
        }
        std::fs::write(&disk_path, &content)?;
        let mut hashes = load_hashes(vibe_dir);
        hashes.insert(
            key,
            HashRecord {
                hash: sha256_hex(&content),
                external: false,
            },
        );
        save_hashes(vibe_dir, &hashes)?;
    } else if disk_path.exists() {
        std::fs::remove_file(&disk_path)?;
        let mut hashes = load_hashes(vibe_dir);
        hashes.remove(&key);
        save_hashes(vibe_dir, &hashes)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[test]
    fn external_edit_detected_and_reverted_or_kept() {
        let tmp = tempfile::tempdir().unwrap();
        let vibe_dir = tmp.path().join("v1");
        init_vibe_memory_dir(&vibe_dir).unwrap();
        let broadcaster = Arc::new(Broadcaster::new(16));
        let mut rx = broadcaster.subscribe();

        put_about_sync("v1", &vibe_dir, "Original about", &broadcaster).unwrap();
        // External modification outside API:
        std::fs::write(vibe_dir.join("VIBE.md"), "Tampered about\nLine 2").unwrap();

        let about = get_about_sync("v1", &vibe_dir, &broadcaster).unwrap();
        assert_eq!(about.text, "Tampered about\nLine 2");
        assert!(about.external_pending);
        let evt = rx.try_recv().unwrap();
        assert!(matches!(
            evt,
            ServerEvent::VibeExternal {
                ref vibe_id,
                ref file,
                changed_lines,
                ..
            } if vibe_id == "v1" && file == "VIBE.md" && changed_lines == 2
        ));

        // Subsequent GET still reports externalPending until keep/revert:
        let about_reload = get_about_sync("v1", &vibe_dir, &broadcaster).unwrap();
        assert!(about_reload.external_pending);

        // Revert restores shadow copy and clears externalPending:
        revert_external_sync(&vibe_dir, "VIBE.md").unwrap();
        let about2 = get_about_sync("v1", &vibe_dir, &broadcaster).unwrap();
        assert_eq!(about2.text, "Original about");
        assert!(!about2.external_pending);
        assert!(rx.try_recv().is_err());

        // External edit again, then keep:
        std::fs::write(vibe_dir.join("VIBE.md"), "Kept external").unwrap();
        keep_external_sync(&vibe_dir, "VIBE.md").unwrap();
        let about3 = get_about_sync("v1", &vibe_dir, &broadcaster).unwrap();
        assert_eq!(about3.text, "Kept external");
        assert!(!about3.external_pending);
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn api_write_after_external_edit_emits_external_preserves_shadow_and_allows_revert() {
        let tmp = tempfile::tempdir().unwrap();
        let vibe_dir = tmp.path().join("v1");
        init_vibe_memory_dir(&vibe_dir).unwrap();
        let broadcaster = Arc::new(Broadcaster::new(16));
        let mut rx = broadcaster.subscribe();

        let e1 = add_memory_entry_sync("v1", &vibe_dir, "First fact", &broadcaster).unwrap();
        assert!(rx.try_recv().is_err());

        // Outside edit appends a line directly to MEMORY.md:
        let mut disk = std::fs::read_to_string(vibe_dir.join("MEMORY.md")).unwrap();
        disk.push_str("- Outside edit\n");
        std::fs::write(vibe_dir.join("MEMORY.md"), &disk).unwrap();

        // API write after outside edit must detect & emit vibe:external, keep shadow,
        // persist externalPending, and still perform the write:
        let e2 = add_memory_entry_sync("v1", &vibe_dir, "Second fact", &broadcaster).unwrap();
        let evt = rx.try_recv().unwrap();
        assert!(matches!(
            evt,
            ServerEvent::VibeExternal {
                ref vibe_id,
                ref file,
                changed_lines,
                ..
            } if vibe_id == "v1" && file == "MEMORY.md" && changed_lines == 1
        ));
        assert!(has_any_external_pending(&vibe_dir));

        let entries = list_memory_sync("v1", &vibe_dir, &broadcaster).unwrap();
        assert_eq!(entries.len(), 3);
        assert_eq!(entries[0].entry_id, e1.entry_id);
        assert_eq!(entries[1].text, "Outside edit");
        assert_eq!(entries[2].entry_id, e2.entry_id);

        // Revert restores the shadow (both API-added entries) and clears externalPending:
        revert_external_sync(&vibe_dir, "MEMORY.md").unwrap();
        assert!(!has_any_external_pending(&vibe_dir));
        let restored = list_memory_sync("v1", &vibe_dir, &broadcaster).unwrap();
        assert_eq!(restored.len(), 2);
        assert_eq!(restored[0].entry_id, e1.entry_id);
        assert_eq!(restored[1].entry_id, e2.entry_id);
    }

    #[test]
    fn unreadable_memory_file_is_an_error_and_is_not_overwritten() {
        let tmp = tempfile::tempdir().unwrap();
        let vibe_dir = tmp.path().join("v1");
        init_vibe_memory_dir(&vibe_dir).unwrap();
        let broadcaster = Broadcaster::new(16);
        // Not UTF-8, so reading it as text fails.
        let bytes = [b'-', b' ', 0xff, 0xfe, b'\n'];
        std::fs::write(vibe_dir.join("MEMORY.md"), bytes).unwrap();

        assert!(add_memory_entry_sync("v1", &vibe_dir, "new fact", &broadcaster).is_err());
        assert_eq!(std::fs::read(vibe_dir.join("MEMORY.md")).unwrap(), bytes);
    }
}
