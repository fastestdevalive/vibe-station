//! Credential types shared by every forge: the account and its cache.

use std::future::Future;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use tokio::time::Instant;

/// Default credential-cache TTL.
pub const ACCOUNT_CACHE_TTL: Duration = Duration::from_secs(600);

/// A forge account credential. `Debug` never prints the token.
#[derive(Clone, PartialEq, Eq)]
pub struct ForgeAccount {
    pub login: String,
    pub token: Option<String>,
}

impl std::fmt::Debug for ForgeAccount {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ForgeAccount")
            .field("login", &self.login)
            .field("token", &self.token.as_ref().map(|_| "<redacted>"))
            .finish()
    }
}

/// How a forge's credential outcome behaves in the cache.
pub trait CachedOutcome: Clone {
    /// `false` for a transient failure: the next lookup must retry.
    fn cacheable(&self) -> bool;
    /// Whether a user action should discard it (there is nothing to use).
    fn is_missing(&self) -> bool;
}

/// A TTL cache of one forge's resolved credentials, with single-flight
/// resolution. `get`/`put` take an explicit [`Instant`] so TTL behaviour is
/// testable without pausing tokio time.
#[derive(Debug)]
pub struct CredentialCache<T> {
    ttl: Duration,
    entry: Mutex<Option<(Instant, T)>>,
    /// Counts invalidations, so a slow unlocked lookup cannot undo one.
    invalidations: AtomicU64,
    resolving: tokio::sync::Mutex<()>,
}

impl<T: CachedOutcome> CredentialCache<T> {
    /// Build a cache with an injectable TTL.
    #[must_use]
    pub fn new(ttl: Duration) -> Self {
        Self {
            ttl,
            entry: Mutex::new(None),
            invalidations: AtomicU64::new(0),
            resolving: tokio::sync::Mutex::new(()),
        }
    }

    /// The cached outcome, if it is still within the TTL of `now`.
    pub fn get(&self, now: Instant) -> Option<T> {
        let guard = self.entry.lock().ok()?;
        let (at, value) = guard.as_ref()?;
        (now.saturating_duration_since(*at) < self.ttl).then(|| value.clone())
    }

    /// Cache an outcome; a non-cacheable one leaves the entry unchanged.
    pub fn put(&self, now: Instant, value: T) {
        if !value.cacheable() {
            return;
        }
        if let Ok(mut guard) = self.entry.lock() {
            *guard = Some((now, value));
        }
    }

    /// Marks the start of a lookup made outside [`Self::resolve`].
    pub fn epoch(&self) -> u64 {
        self.invalidations.load(Ordering::SeqCst)
    }

    /// [`Self::put`], unless the cache was invalidated since `epoch`.
    pub fn put_since(&self, epoch: u64, now: Instant, value: T) {
        if !value.cacheable() {
            return;
        }
        // Checked under the lock: an invalidation counts before it takes it,
        // so one that lands after this check still clears what is written.
        if let Ok(mut guard) = self.entry.lock() {
            if self.epoch() == epoch {
                *guard = Some((now, value));
            }
        }
    }

    /// Drop the cached outcome (after a 401).
    pub fn invalidate(&self) {
        self.invalidations.fetch_add(1, Ordering::SeqCst);
        if let Ok(mut guard) = self.entry.lock() {
            *guard = None;
        }
    }

    /// Drop the cached outcome only when there is nothing to use in it. A
    /// deliberate user action (focus hint, Refresh) uses this so a fresh
    /// sign-in is noticed without waiting out the TTL.
    pub fn invalidate_if_missing(&self) {
        self.invalidations.fetch_add(1, Ordering::SeqCst);
        if let Ok(mut guard) = self.entry.lock() {
            if guard.as_ref().is_some_and(|(_, value)| value.is_missing()) {
                *guard = None;
            }
        }
    }

    /// The cached outcome, or `f`'s result. Concurrent callers share one run.
    pub async fn resolve<F: Future<Output = T>>(&self, f: impl FnOnce() -> F) -> T {
        let _resolving = self.resolving.lock().await;
        if let Some(cached) = self.get(Instant::now()) {
            return cached;
        }
        let value = f().await;
        self.put(Instant::now(), value.clone());
        value
    }

    /// Run `f` whatever is cached and store its result.
    pub async fn refresh<F: Future<Output = T>>(&self, f: impl FnOnce() -> F) -> T {
        let _resolving = self.resolving.lock().await;
        let value = f().await;
        self.put(Instant::now(), value.clone());
        value
    }

    /// Drop the cached outcome once any resolution in flight has finished.
    pub async fn invalidate_after_inflight(&self) {
        let _resolving = self.resolving.lock().await;
        self.invalidate();
    }
}

impl<T: CachedOutcome> Default for CredentialCache<T> {
    fn default() -> Self {
        Self::new(ACCOUNT_CACHE_TTL)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[derive(Clone, Debug, PartialEq)]
    enum Outcome {
        Accounts(u8),
        Missing,
        Transient,
    }

    impl CachedOutcome for Outcome {
        fn cacheable(&self) -> bool {
            !matches!(self, Self::Transient)
        }

        fn is_missing(&self) -> bool {
            matches!(self, Self::Missing)
        }
    }

    #[test]
    fn transient_is_not_cached() {
        let cache = CredentialCache::default();
        let now = Instant::now();
        cache.put(now, Outcome::Transient);
        assert_eq!(cache.get(now), None);
    }

    #[test]
    fn entries_expire_after_the_ttl() {
        let cache = CredentialCache::new(Duration::from_secs(600));
        let now = Instant::now();
        cache.put(now, Outcome::Accounts(1));
        assert_eq!(
            cache.get(now + Duration::from_secs(599)),
            Some(Outcome::Accounts(1))
        );
        assert_eq!(cache.get(now + Duration::from_secs(601)), None);
    }

    #[test]
    fn invalidate_if_missing_keeps_accounts() {
        let cache = CredentialCache::default();
        let now = Instant::now();
        cache.put(now, Outcome::Missing);
        cache.invalidate_if_missing();
        assert_eq!(cache.get(now), None);
        cache.put(now, Outcome::Accounts(1));
        cache.invalidate_if_missing();
        assert_eq!(cache.get(now), Some(Outcome::Accounts(1)));
    }

    #[test]
    fn a_lookup_started_before_an_invalidation_is_not_cached() {
        let cache = CredentialCache::default();
        let now = Instant::now();
        let epoch = cache.epoch();
        cache.invalidate();
        cache.put_since(epoch, now, Outcome::Missing);
        assert_eq!(cache.get(now), None);
        cache.put_since(cache.epoch(), now, Outcome::Accounts(1));
        assert_eq!(cache.get(now), Some(Outcome::Accounts(1)));
    }

    #[tokio::test]
    async fn concurrent_resolves_run_the_resolver_once() {
        let cache = CredentialCache::default();
        let calls = AtomicUsize::new(0);
        let run = || async {
            calls.fetch_add(1, Ordering::SeqCst);
            tokio::task::yield_now().await;
            Outcome::Accounts(1)
        };
        let (a, b) = tokio::join!(cache.resolve(run), cache.resolve(run));
        assert_eq!((a, b), (Outcome::Accounts(1), Outcome::Accounts(1)));
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn a_transient_refresh_keeps_the_old_entry() {
        let cache = CredentialCache::default();
        cache.put(Instant::now(), Outcome::Accounts(1));
        let got = cache.refresh(|| async { Outcome::Transient }).await;
        assert_eq!(got, Outcome::Transient);
        assert_eq!(cache.get(Instant::now()), Some(Outcome::Accounts(1)));
    }

    #[test]
    fn account_debug_redacts_the_token() {
        let account = ForgeAccount {
            login: "alice".into(),
            token: Some("secret-token".into()),
        };
        let text = format!("{account:?}");
        assert!(text.contains("alice"), "{text}");
        assert!(!text.contains("secret-token"), "{text}");
    }
}
