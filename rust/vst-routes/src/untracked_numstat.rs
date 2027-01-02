//! In-process line counting for untracked files, matching `git diff --no-index --numstat -z`.

use std::collections::HashMap;
use std::io::Read;
use std::path::Path;

use vst_git::git::PathNumstat;

/// Files larger than 8 MiB are skipped (`insertions: None, deletions: None`) to bound daemon CPU.
const MAX_UNTRACKED_NUMSTAT_BYTES: u64 = 8 * 1024 * 1024;
const BINARY_CHECK_BYTES: usize = 8000;
const CHUNK_SIZE: usize = 64 * 1024;

fn uncounted() -> PathNumstat {
    PathNumstat {
        insertions: None,
        deletions: None,
    }
}

fn count_slice_lines(bytes: &[u8]) -> PathNumstat {
    if bytes.is_empty() {
        return PathNumstat {
            insertions: Some(0),
            deletions: Some(0),
        };
    }
    let check_len = bytes.len().min(BINARY_CHECK_BYTES);
    if bytes[..check_len].contains(&0) {
        return uncounted();
    }
    let mut lines = bytes.iter().filter(|&&b| b == b'\n').count();
    if bytes.last() != Some(&b'\n') {
        lines += 1;
    }
    PathNumstat {
        insertions: Some(lines as u64),
        deletions: Some(0),
    }
}

/// Count insertions/deletions for a single untracked path on disk.
///
/// Matches `git diff --no-index --numstat -z` for regular files, empty files,
/// missing trailing newlines, binary files (NUL in first 8000 bytes), symlinks,
/// symlinks to directories, and directories/nested repos, while capping work at
/// [`MAX_UNTRACKED_NUMSTAT_BYTES`].
#[must_use]
fn numstat_for_path(path: &Path) -> PathNumstat {
    let Ok(meta) = std::fs::symlink_metadata(path) else {
        return uncounted();
    };
    if meta.file_type().is_symlink() {
        // Git errors and omits numstat when a symlink points to a directory.
        if std::fs::metadata(path).is_ok_and(|m| m.is_dir()) {
            return uncounted();
        }
        let Ok(target) = std::fs::read_link(path) else {
            return uncounted();
        };
        return count_slice_lines(target.as_os_str().as_encoded_bytes());
    }
    if !meta.file_type().is_file() || meta.len() > MAX_UNTRACKED_NUMSTAT_BYTES {
        return uncounted();
    }

    let Ok(mut file) = std::fs::File::open(path) else {
        return uncounted();
    };
    let mut buf = vec![0u8; CHUNK_SIZE];
    let mut total_read: u64 = 0;
    let mut lines: usize = 0;
    let mut last_byte: Option<u8> = None;

    loop {
        let n = match file.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => return uncounted(),
        };
        let chunk = &buf[..n];
        let prev_total = total_read;
        total_read += n as u64;
        if total_read > MAX_UNTRACKED_NUMSTAT_BYTES {
            return uncounted();
        }
        if prev_total < BINARY_CHECK_BYTES as u64 {
            let check_end = (BINARY_CHECK_BYTES as u64 - prev_total).min(n as u64) as usize;
            if chunk[..check_end].contains(&0) {
                return uncounted();
            }
        }
        lines += chunk.iter().filter(|&&b| b == b'\n').count();
        last_byte = Some(chunk[n - 1]);
    }

    if total_read == 0 {
        return PathNumstat {
            insertions: Some(0),
            deletions: Some(0),
        };
    }
    if last_byte != Some(b'\n') {
        lines += 1;
    }
    PathNumstat {
        insertions: Some(lines as u64),
        deletions: Some(0),
    }
}

/// Count numstat for all untracked paths in one batched `spawn_blocking` call.
pub(crate) async fn count_untracked_numstat(
    root: &Path,
    rel_paths: Vec<String>,
) -> HashMap<String, PathNumstat> {
    if rel_paths.is_empty() {
        return HashMap::new();
    }
    let root = root.to_path_buf();
    tokio::task::spawn_blocking(move || {
        let mut out = HashMap::with_capacity(rel_paths.len());
        for rel in rel_paths {
            let stat = numstat_for_path(&root.join(&rel));
            out.insert(rel, stat);
        }
        out
    })
    .await
    .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;
    use vst_git::git::parse_numstat_z;

    fn git_untracked_numstat(dir: &Path, rel: &str) -> PathNumstat {
        let out = Command::new("git")
            .args([
                "diff",
                "--no-index",
                "--numstat",
                "-z",
                "--",
                "/dev/null",
                rel,
            ])
            .current_dir(dir)
            .env("GIT_TERMINAL_PROMPT", "0")
            .output()
            .expect("git diff --no-index");
        let stdout = String::from_utf8_lossy(&out.stdout);
        parse_numstat_z(&stdout)
            .get(rel)
            .cloned()
            .unwrap_or_else(uncounted)
    }

    #[test]
    fn matches_git_numstat_for_edge_cases() {
        let tmp = tempfile::tempdir().unwrap();
        let d = tmp.path();

        std::fs::write(d.join("empty"), b"").unwrap();
        std::fs::write(d.join("no_nl"), b"alpha\nbeta").unwrap();
        std::fs::write(d.join("with_nl"), b"alpha\nbeta\n").unwrap();
        std::fs::write(d.join("single"), b"one").unwrap();
        std::fs::write(d.join("binary_early"), b"a\nb\x00c\n").unwrap();
        let mut late_bin = vec![b'a'; 8500];
        late_bin[8400] = 0;
        std::fs::write(d.join("binary_late_text"), &late_bin).unwrap();
        std::fs::create_dir(d.join("nested_dir")).unwrap();

        #[cfg(unix)]
        {
            std::os::unix::fs::symlink("target/path", d.join("sym_file")).unwrap();
            std::os::unix::fs::symlink("nested_dir", d.join("sym_dir")).unwrap();
            std::os::unix::fs::symlink("missing_target", d.join("sym_dangling")).unwrap();
        }

        let mut cases = vec![
            "empty",
            "no_nl",
            "with_nl",
            "single",
            "binary_early",
            "binary_late_text",
            "nested_dir",
            "does_not_exist",
        ];
        if cfg!(unix) {
            cases.extend(["sym_file", "sym_dir", "sym_dangling"]);
        }

        for name in cases {
            let expected = git_untracked_numstat(d, name);
            let actual = numstat_for_path(&d.join(name));
            assert_eq!(actual, expected, "mismatch for {name}");
        }
    }

    #[test]
    fn skips_files_over_max_bound() {
        let tmp = tempfile::tempdir().unwrap();
        let big = tmp.path().join("huge.txt");
        let f = std::fs::File::create(&big).unwrap();
        f.set_len(MAX_UNTRACKED_NUMSTAT_BYTES + 1).unwrap();

        assert_eq!(numstat_for_path(&big), uncounted());
    }
}
