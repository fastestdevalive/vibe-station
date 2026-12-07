//! `shared_prefs` table: Unchanged vs Written, revision monotonicity, reopen.

use vst_store::shared_prefs::PrefPutOutcome;
use vst_store::StoreHandle;

const T0: &str = "2026-01-01T00:00:00.000Z";
const T1: &str = "2026-01-01T00:00:01.000Z";
const KEY: &str = "dashboardGrouping";

#[tokio::test]
async fn absent_key_reads_none() {
    let dir = tempfile::tempdir().unwrap();
    let store = StoreHandle::open(dir.path().join("t.db")).unwrap();
    assert!(store.get_shared_pref(KEY).await.unwrap().is_none());
}

#[tokio::test]
async fn first_write_is_revision_1_then_unchanged_then_incremented() {
    let dir = tempfile::tempdir().unwrap();
    let store = StoreHandle::open(dir.path().join("t.db")).unwrap();

    let PrefPutOutcome::Written(a) = store
        .put_shared_pref(KEY, "worktrees", "c1", T0)
        .await
        .unwrap()
    else {
        panic!("new key must be Written");
    };
    assert_eq!(a.revision, 1);
    assert_eq!(a.value, "worktrees");
    assert_eq!(a.client_id.as_deref(), Some("c1"));

    // Same value from another client: row untouched.
    let PrefPutOutcome::Unchanged(u) = store
        .put_shared_pref(KEY, "worktrees", "c2", T1)
        .await
        .unwrap()
    else {
        panic!("equal value must be Unchanged");
    };
    assert_eq!(u.revision, 1);
    assert_eq!(u.client_id.as_deref(), Some("c1"));
    assert_eq!(u.updated_at, T0);

    let PrefPutOutcome::Written(b) = store
        .put_shared_pref(KEY, "agents", "c2", T1)
        .await
        .unwrap()
    else {
        panic!("changed value must be Written");
    };
    assert_eq!(b.revision, 2);
    assert_eq!(b.client_id.as_deref(), Some("c2"));
    assert_eq!(b.updated_at, T1);
    assert_eq!(store.get_shared_pref(KEY).await.unwrap().unwrap(), b);
}

#[tokio::test]
async fn row_survives_reopen() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("t.db");
    {
        let store = StoreHandle::open(&path).unwrap();
        store
            .put_shared_pref(KEY, "worktrees", "c1", T0)
            .await
            .unwrap();
        store
            .put_shared_pref(KEY, "agents", "c1", T1)
            .await
            .unwrap();
    }
    let store = StoreHandle::open(&path).unwrap();
    let row = store.get_shared_pref(KEY).await.unwrap().unwrap();
    assert_eq!(row.value, "agents");
    assert_eq!(row.revision, 2);
}
