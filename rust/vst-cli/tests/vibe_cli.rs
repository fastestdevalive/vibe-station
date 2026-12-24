//! Regression test: CLI artifact scope falls back to `VST_VIBE`.

use vst_cli::commands::artifact::resolve_scope_with_vibe;

#[test]
fn artifact_scope_falls_back_to_vst_vibe() {
    let scope = resolve_scope_with_vibe(None, None, None, None, None, Some("v-42".into())).unwrap();
    assert_eq!(scope.segment, "vibes");
    assert_eq!(scope.id, "v-42");
    assert_eq!(scope.list_path(), "/vibes/v-42/artifacts");
}
