//! Shared single-flight execution with linearizable arrival-sequence freshness.

use std::collections::HashMap;
use std::future::Future;
use std::hash::Hash;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use tokio::sync::Mutex;

struct FlightSlot<V, E> {
    last_started_seq: u64,
    last: Option<Result<V, E>>,
}

impl<V, E> Default for FlightSlot<V, E> {
    fn default() -> Self {
        Self {
            last_started_seq: 0,
            last: None,
        }
    }
}

type SharedSlot<V, E> = Arc<Mutex<FlightSlot<V, E>>>;

/// Shares one in-flight computation per key across concurrent callers while
/// guaranteeing no caller receives a result from a run that started before
/// the caller arrived.
pub(crate) struct SharedFlight<K, V, E> {
    seq: AtomicU64,
    flights: Mutex<HashMap<K, SharedSlot<V, E>>>,
}

impl<K, V, E> Default for SharedFlight<K, V, E> {
    fn default() -> Self {
        Self {
            seq: AtomicU64::new(0),
            flights: Mutex::new(HashMap::new()),
        }
    }
}

impl<K, V, E> SharedFlight<K, V, E>
where
    K: Eq + Hash + Clone,
    V: Clone,
    E: Clone,
{
    /// Run `compute` for `key`, or share the result of a run that started at or
    /// after this caller's arrival. Errors are shared only with callers in the
    /// same batch and are never cached for later callers.
    pub(crate) async fn run<F, Fut>(&self, key: K, compute: F) -> Result<V, E>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<V, E>>,
    {
        let arrival_seq = self.seq.fetch_add(1, Ordering::SeqCst) + 1;

        let slot_mutex = {
            let mut flights = self.flights.lock().await;
            flights.retain(|_, f| Arc::strong_count(f) > 1);
            flights
                .entry(key)
                .or_insert_with(|| Arc::new(Mutex::new(FlightSlot::default())))
                .clone()
        };

        let mut slot = slot_mutex.lock().await;
        if slot.last_started_seq >= arrival_seq {
            if let Some(res) = slot.last.as_ref() {
                return res.clone();
            }
        }

        let run_started_seq = self.seq.fetch_add(1, Ordering::SeqCst) + 1;
        let res = compute().await;
        slot.last_started_seq = run_started_seq;
        slot.last = Some(res.clone());
        res
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;
    use tokio::sync::Notify;

    #[tokio::test]
    async fn late_caller_gets_a_fresh_run() {
        let flight: Arc<SharedFlight<String, usize, &'static str>> = Arc::default();
        let runs = Arc::new(AtomicUsize::new(0));
        let entered = Arc::new(Notify::new());
        let gate = Arc::new(Notify::new());

        let f1 = {
            let flight = Arc::clone(&flight);
            let runs = Arc::clone(&runs);
            let entered = Arc::clone(&entered);
            let gate = Arc::clone(&gate);
            tokio::spawn(async move {
                flight
                    .run("k".to_string(), || async move {
                        let n = runs.fetch_add(1, Ordering::SeqCst) + 1;
                        entered.notify_one();
                        gate.notified().await;
                        Ok(n)
                    })
                    .await
            })
        };

        entered.notified().await;

        // Caller arriving after the run started cannot reuse run 1's result.
        let runs2 = Arc::clone(&runs);
        let f2 = {
            let flight = Arc::clone(&flight);
            tokio::spawn(async move {
                flight
                    .run("k".to_string(), || async move {
                        let n = runs2.fetch_add(1, Ordering::SeqCst) + 1;
                        Ok(n)
                    })
                    .await
            })
        };
        tokio::task::yield_now().await;
        gate.notify_waiters();

        assert_eq!(f1.await.unwrap().unwrap(), 1);
        assert_eq!(f2.await.unwrap().unwrap(), 2);
    }

    #[tokio::test]
    async fn queued_callers_share_ok_and_error_batches_without_caching_errors() {
        let flight: Arc<SharedFlight<String, usize, String>> = Arc::default();
        let runs = Arc::new(AtomicUsize::new(0));
        let entered = Arc::new(Notify::new());
        let gate = Arc::new(Notify::new());

        let f1 = {
            let flight = Arc::clone(&flight);
            let runs = Arc::clone(&runs);
            let entered = Arc::clone(&entered);
            let gate = Arc::clone(&gate);
            tokio::spawn(async move {
                flight
                    .run("k".to_string(), || async move {
                        runs.fetch_add(1, Ordering::SeqCst);
                        entered.notify_one();
                        gate.notified().await;
                        Ok(10)
                    })
                    .await
            })
        };
        entered.notified().await;

        // Two callers arrive while run 1 is in flight -> they share run 2 (Ok).
        let mut ok_batch = Vec::new();
        for _ in 0..2 {
            let flight = Arc::clone(&flight);
            let runs = Arc::clone(&runs);
            ok_batch.push(tokio::spawn(async move {
                flight
                    .run("k".to_string(), || async move {
                        runs.fetch_add(1, Ordering::SeqCst);
                        Ok(20)
                    })
                    .await
            }));
        }
        tokio::task::yield_now().await;
        gate.notify_waiters();

        assert_eq!(f1.await.unwrap().unwrap(), 10);
        for h in ok_batch {
            assert_eq!(h.await.unwrap().unwrap(), 20);
        }
        assert_eq!(runs.load(Ordering::SeqCst), 2);

        // Two callers share a failing run 3.
        let entered2 = Arc::new(Notify::new());
        let gate2 = Arc::new(Notify::new());
        let f3 = {
            let flight = Arc::clone(&flight);
            let runs = Arc::clone(&runs);
            let entered = Arc::clone(&entered2);
            let gate = Arc::clone(&gate2);
            tokio::spawn(async move {
                flight
                    .run("k".to_string(), || async move {
                        runs.fetch_add(1, Ordering::SeqCst);
                        entered.notify_one();
                        gate.notified().await;
                        Ok(30)
                    })
                    .await
            })
        };
        entered2.notified().await;

        let mut err_batch = Vec::new();
        for _ in 0..2 {
            let flight = Arc::clone(&flight);
            let runs = Arc::clone(&runs);
            err_batch.push(tokio::spawn(async move {
                flight
                    .run("k".to_string(), || async move {
                        runs.fetch_add(1, Ordering::SeqCst);
                        Err("boom".to_string())
                    })
                    .await
            }));
        }
        tokio::task::yield_now().await;
        gate2.notify_waiters();

        assert_eq!(f3.await.unwrap().unwrap(), 30);
        for h in err_batch {
            assert_eq!(h.await.unwrap().unwrap_err(), "boom");
        }
        assert_eq!(runs.load(Ordering::SeqCst), 4);

        // Subsequent caller does NOT see cached error; it runs a fresh attempt.
        let res = flight
            .run("k".to_string(), || async {
                runs.fetch_add(1, Ordering::SeqCst);
                Ok(42)
            })
            .await
            .unwrap();
        assert_eq!(res, 42);
        assert_eq!(runs.load(Ordering::SeqCst), 5);
    }
}
