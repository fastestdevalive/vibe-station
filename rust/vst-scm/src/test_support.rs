use tokio::sync::{Mutex, MutexGuard};

// Mockito 0.31 shares one registry across all unit tests in this process.
pub(crate) async fn mockito_guard() -> MutexGuard<'static, ()> {
    static LOCK: Mutex<()> = Mutex::const_new(());
    let guard = LOCK.lock().await;
    mockito::reset();
    guard
}
