//! Batched "which of these shas are commits here?" probe.
//!
//! One `git cat-file --batch-check` process answers for every sha (args only,
//! no shell; bounded by a timeout; killed on drop).

use std::collections::HashMap;
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use tokio::io::AsyncWriteExt;

/// Most shas answered per call; the rest are ignored.
pub const MAX_SHAS: usize = 20;
/// Upper bound for the whole probe.
const TIMEOUT: Duration = Duration::from_secs(5);

/// True for a candidate sha: 7..=40 lowercase hex characters. (40 max is
/// intentional: SHA-256 repos' 64-char ids are deliberately not linked.)
pub fn is_candidate_sha(s: &str) -> bool {
    (7..=40).contains(&s.len()) && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Map each input sha that names a COMMIT in `root`'s object store to its full
/// 40-char sha. Missing, ambiguous and non-commit objects are absent. A
/// non-git root, a spawn failure or a timeout yield an empty map (nothing is
/// confirmed, so nothing becomes a link).
///
/// Inputs that are not [`is_candidate_sha`] are skipped (they could otherwise
/// be read by git as a revision expression); at most [`MAX_SHAS`] are probed.
pub async fn existing_commits(root: &Path, shas: &[String]) -> HashMap<String, String> {
    let wanted: Vec<&String> = shas
        .iter()
        .filter(|s| is_candidate_sha(s))
        .take(MAX_SHAS)
        .collect();
    if wanted.is_empty() {
        return HashMap::new();
    }
    match tokio::time::timeout(TIMEOUT, probe(root, &wanted)).await {
        Ok(Some(found)) => found,
        _ => HashMap::new(),
    }
}

async fn probe(root: &Path, wanted: &[&String]) -> Option<HashMap<String, String>> {
    let mut child = tokio::process::Command::new(vst_proc::path_lookup::tool_program("git"))
        .arg("-C")
        .arg(root)
        .args(["cat-file", "--batch-check"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .ok()?;
    let mut stdin = child.stdin.take()?;
    let input: String = wanted.iter().map(|s| format!("{s}^{{commit}}\n")).collect();
    stdin.write_all(input.as_bytes()).await.ok()?;
    drop(stdin); // EOF so git exits
    let out = child.wait_with_output().await.ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    // One output line per input line, in order.
    let mut found = HashMap::new();
    for (sha, line) in wanted.iter().zip(text.lines()) {
        let mut parts = line.split_whitespace();
        let (Some(full), Some(kind)) = (parts.next(), parts.next()) else {
            continue;
        };
        if kind == "commit" && full.len() == 40 && is_candidate_sha(full) {
            found.insert((*sha).clone(), full.to_owned());
        }
    }
    Some(found)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    fn git(dir: &Path, args: &[&str]) -> String {
        let out = Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(args)
            .env("GIT_AUTHOR_NAME", "t")
            .env("GIT_AUTHOR_EMAIL", "t@t")
            .env("GIT_COMMITTER_NAME", "t")
            .env("GIT_COMMITTER_EMAIL", "t@t")
            .output()
            .expect("git");
        assert!(out.status.success(), "git {args:?} failed");
        String::from_utf8_lossy(&out.stdout).trim().to_owned()
    }

    fn repo() -> (tempfile::TempDir, String, String) {
        let dir = tempfile::tempdir().expect("tempdir");
        git(dir.path(), &["init", "-q"]);
        std::fs::write(dir.path().join("a.txt"), "hello").expect("write");
        git(dir.path(), &["add", "."]);
        git(dir.path(), &["commit", "-q", "-m", "one"]);
        let commit = git(dir.path(), &["rev-parse", "HEAD"]);
        let blob = git(dir.path(), &["rev-parse", "HEAD:a.txt"]);
        (dir, commit, blob)
    }

    #[tokio::test]
    async fn short_sha_resolves_to_full_and_unknown_or_blob_are_absent() {
        let (dir, commit, blob) = repo();
        let short = commit[..8].to_owned();
        let unknown = "deadbeefdeadbeef".to_owned();
        let res = existing_commits(
            dir.path(),
            &[short.clone(), unknown.clone(), blob[..10].to_owned()],
        )
        .await;
        assert_eq!(res.get(&short), Some(&commit));
        assert!(!res.contains_key(&unknown));
        assert!(!res.contains_key(&blob[..10]));
        assert_eq!(res.len(), 1);
    }

    #[tokio::test]
    async fn many_shas_answered_in_one_call_and_non_candidates_skipped() {
        let (dir, commit, _) = repo();
        let mut input = vec![commit.clone(), commit[..7].to_owned(), "abc;rm".to_owned()];
        input.push("--all".to_owned());
        let res = existing_commits(dir.path(), &input).await;
        assert_eq!(res.len(), 2);
        assert_eq!(res.get(&commit[..7]), Some(&commit));
    }

    #[tokio::test]
    async fn non_git_root_is_empty() {
        let dir = tempfile::tempdir().expect("tempdir");
        let res = existing_commits(dir.path(), &["deadbeef".to_owned()]).await;
        assert!(res.is_empty());
    }
}
