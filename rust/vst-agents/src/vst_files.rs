//! Small shared file helper for plugins that ship a support file (an extension,
//! a policy overlay) the harness is pointed at by flag.

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

use crate::paths::Paths;

/// Ensure `<vst_home>/<rel>` holds exactly `contents` and return its path.
///
/// Lives under the vst home (outside any repo, so a checkout can't swap it for
/// a symlink or dirty `git status`). Idempotent: an up-to-date file is left
/// alone. Otherwise the content goes to a unique temp file that is renamed
/// over the target, so a harness launching concurrently never reads a
/// half-written file. Errors are returned: a caller that relies on the file for
/// a safety property (Ask) must not launch without it.
pub(crate) fn write_atomic_under_vst_home(rel: &str, contents: &str) -> std::io::Result<PathBuf> {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let path = Paths::default().vst_home().join(rel);
    if std::fs::read_to_string(&path).is_ok_and(|s| s == contents) {
        return Ok(path);
    }
    let dir = path
        .parent()
        .ok_or_else(|| std::io::Error::other("no parent directory"))?;
    std::fs::create_dir_all(dir)?;
    let tmp = path.with_extension(format!(
        "{}.{}.tmp",
        std::process::id(),
        SEQ.fetch_add(1, Ordering::Relaxed)
    ));
    std::fs::write(&tmp, contents)?;
    std::fs::rename(&tmp, &path).inspect_err(|_| {
        let _ = std::fs::remove_file(&tmp);
    })?;
    Ok(path)
}
