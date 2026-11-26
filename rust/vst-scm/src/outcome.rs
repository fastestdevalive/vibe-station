//! Shared forge lookup outcome types (re-exported from `github`).

use std::collections::HashMap;

pub use crate::github::{merge_account_results, AccountMergedOutcome, PrData, Query};

use crate::remote::ScmQueryKey;

pub type Merged = HashMap<ScmQueryKey, AccountMergedOutcome>;