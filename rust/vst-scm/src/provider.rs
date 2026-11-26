//! `ScmProvider` — one forge adapter (GitHub, GitLab, …).

use std::collections::HashMap;
use std::pin::Pin;

use crate::github::{AccountMergedOutcome, Query};
use crate::outcome::Merged;
use crate::remote::{RemoteClass, ScmQueryKey, ScmRepo};

pub type BoxFuture<'a, T> = Pin<Box<dyn std::future::Future<Output = T> + Send + 'a>>;

pub trait ScmProvider: Send + Sync {
    fn key(&self) -> &'static str;
    fn classify_remote(&self, url: &str) -> RemoteClass;
    fn fetch_batch(
        &self,
        queries: Vec<(ScmRepo, String)>,
    ) -> BoxFuture<'static, Merged>;
}

/// Convert legacy `(owner/repo, branch)` merged maps into query-keyed maps.
pub fn remap_github_merged(
    merged: HashMap<(String, String), AccountMergedOutcome>,
    queries: &[(ScmRepo, String)],
) -> Merged {
    let mut out = HashMap::new();
    for (repo, branch) in queries {
        let legacy = (
            format!("{}/{}", repo.owner, repo.name),
            branch.clone(),
        );
        if let Some(value) = merged.get(&legacy) {
            out.insert(repo.query_key(branch), value.clone());
        }
    }
    out
}

/// Build GitHub `Query` list from SCM repo + branch pairs.
pub fn github_queries(queries: &[(ScmRepo, String)]) -> Vec<Query> {
    queries
        .iter()
        .map(|(repo, branch)| Query::new(&repo.owner, &repo.name, branch))
        .collect()
}

pub fn empty_merged(keys: &[ScmQueryKey], outcome: AccountMergedOutcome) -> Merged {
    keys.iter()
        .map(|key| (key.clone(), outcome.clone()))
        .collect()
}