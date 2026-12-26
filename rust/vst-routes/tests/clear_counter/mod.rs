//! An `ActivitySink` that counts `lastLine` clears, and only once awaited: a
//! reply must not race its own clear.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use vst_types::activity::{ActivitySink, Cleared};
use vst_types::HomeId;

#[derive(Default)]
pub struct ClearCounter(Arc<AtomicUsize>);

impl ClearCounter {
    pub fn count(&self) -> usize {
        self.0.load(Ordering::SeqCst)
    }
}

impl ActivitySink for ClearCounter {
    fn record(&self, _home: &HomeId, _session_id: &str) {}

    fn clear_line(&self, _home: &HomeId, _session_id: &str) -> Cleared {
        let count = self.0.clone();
        Box::pin(async move {
            count.fetch_add(1, Ordering::SeqCst);
        })
    }
}
