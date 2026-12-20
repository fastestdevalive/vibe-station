//! A support probe that has not finished (`AskSupport::Pending`) is not a
//! "can't ask": an agent that inherits Ask must be refused at launch, never
//! relaunched on Auto-approve while omp / OpenCode are still being checked.

use vst_agents::permissions::{resolve_launch_level, LaunchKind};
use vst_store::StoreHandle;
use vst_types::{AskSupport, PermissionLevel};

const PENDING: AskSupport = AskSupport::Pending {
    reason: "Still checking.",
};
const CANT_ASK: AskSupport = AskSupport::Unsupported {
    reason: "Can't ask here.",
};

#[tokio::test]
async fn inherited_ask_is_refused_while_the_probe_is_pending() {
    let dir = tempfile::tempdir().unwrap();
    let store = StoreHandle::open(dir.path().join("test.db")).unwrap();
    store
        .set_global_permission_level(PermissionLevel::Ask)
        .await
        .unwrap();

    // Inherited Ask (from global) + a finished "can't ask" keeps the existing
    // behaviour: the relaunch runs on Auto-approve.
    assert_eq!(
        resolve_launch_level(&store, "s1", None, CANT_ASK, LaunchKind::Relaunch).await,
        Ok(PermissionLevel::AutoApprove)
    );
    // The same inherited Ask while the probe is pending is refused, for a new
    // launch and a relaunch alike.
    for kind in [LaunchKind::New, LaunchKind::Relaunch] {
        assert!(
            resolve_launch_level(&store, "s1", None, PENDING, kind)
                .await
                .is_err(),
            "{kind:?} must not run Auto-approve while the probe is pending"
        );
    }
    // Once the probe says Ask is supported, it runs on Ask.
    assert_eq!(
        resolve_launch_level(
            &store,
            "s1",
            None,
            AskSupport::Supported,
            LaunchKind::Relaunch
        )
        .await,
        Ok(PermissionLevel::Ask)
    );

    // Auto-approve never waits on a probe.
    store
        .set_global_permission_level(PermissionLevel::AutoApprove)
        .await
        .unwrap();
    assert_eq!(
        resolve_launch_level(&store, "s1", None, PENDING, LaunchKind::Relaunch).await,
        Ok(PermissionLevel::AutoApprove)
    );
}
