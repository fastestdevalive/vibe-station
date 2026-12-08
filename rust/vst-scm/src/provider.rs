//! Contract shared by all forge providers.

use crate::{
    outcome::PollBatchOutcome,
    remote::{RemoteClass, ResolvedRemote, ScmProviderKind, ScmRepo},
};
use std::pin::Pin;
use tokio::time::Instant;

pub type BoxFuture<'a, T> = Pin<Box<dyn std::future::Future<Output = T> + Send + 'a>>;

pub trait ScmProvider: Send + Sync {
    fn kind(&self) -> ScmProviderKind;
    fn classify(&self, remote: &ResolvedRemote) -> RemoteClass;
    fn poll(
        &self,
        queries: Vec<(ScmRepo, String)>,
        deadline: Instant,
    ) -> BoxFuture<'_, PollBatchOutcome>;
    fn invalidate_if_no_credentials(&self);
}
