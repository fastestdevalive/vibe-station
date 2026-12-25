//! Which git checkout a package was built from.

use std::path::Path;

use crate::tools;

/// Empty outside a checkout.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct BuiltFrom {
    pub worktree: Option<String>,
    pub commit: Option<String>,
    /// There are uncommitted changes, or we couldn't tell.
    pub dirty: bool,
}

/// The git checkout `path` lies in, as it is now.
pub(crate) async fn built_from(path: &Path) -> BuiltFrom {
    let folder = if path.is_dir() {
        Some(path)
    } else {
        path.parent()
    };
    let (Some(git), Some(folder)) = (tools::find("git"), folder.and_then(Path::to_str)) else {
        return BuiltFrom::default();
    };
    let args = ["-C", folder, "rev-parse", "--show-toplevel", "HEAD"];
    let Ok(out) = tools::run(&git, &args, tools::QUICK).await else {
        return BuiltFrom::default();
    };
    let out = String::from_utf8_lossy(&out);
    let mut lines = out.lines().map(str::to_string);
    let (worktree, commit) = (lines.next(), lines.next());
    let args = ["--no-optional-locks", "-C", folder, "status", "--porcelain"];
    let status = tools::run(&git, &args, tools::QUICK).await;
    BuiltFrom {
        worktree,
        commit,
        dirty: status.map_or(true, |out| !out.is_empty()),
    }
}
