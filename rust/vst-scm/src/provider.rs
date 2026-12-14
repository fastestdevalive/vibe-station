//! Contract shared by all forge providers.

use crate::{
    outcome::PollBatchOutcome,
    remote::{RemoteClass, ResolvedRemote, ScmRepo},
};
use std::pin::Pin;
use tokio::time::Instant;
use vst_types::ForgeProvider;

pub type BoxFuture<'a, T> = Pin<Box<dyn std::future::Future<Output = T> + Send + 'a>>;

/// One `vst doctor` row.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ToolCheck {
    pub ok: bool,
    pub message: String,
}

/// A forge's doctor rows: its CLI and its sign-in.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ForgeDiagnosis {
    pub cli: ToolCheck,
    pub auth: ToolCheck,
}

pub trait ScmProvider: Send + Sync {
    fn kind(&self) -> ForgeProvider;
    fn classify(&self, remote: &ResolvedRemote) -> RemoteClass;
    fn poll(
        &self,
        queries: Vec<(ScmRepo, String)>,
        deadline: Instant,
    ) -> BoxFuture<'_, PollBatchOutcome>;
    fn invalidate_if_no_credentials(&self);
    /// Check the CLI and the sign-in, refreshing the cached credentials.
    fn diagnose(&self) -> BoxFuture<'_, ForgeDiagnosis>;

    /// Discard credential state so the next interactive lookup can retry immediately.
    fn refresh_credentials(&self) -> BoxFuture<'_, ()> {
        Box::pin(async {})
    }
}
