use vst_store::transcript::{open_transcript_store, CodexDiagnostic, CodexTelemetry};

#[test]
fn telemetry_round_trips_and_repeated_updates_are_idempotent() {
    let dir = tempfile::tempdir().unwrap();
    let store = open_transcript_store(dir.path(), "session").unwrap();
    assert_eq!(store.codex_telemetry().unwrap(), None);
    let value = CodexTelemetry {
        input: Some(12),
        diagnostic: Some(CodexDiagnostic::Compaction),
        ..Default::default()
    };
    store.set_codex_telemetry(&value).unwrap();
    store.set_codex_telemetry(&value).unwrap();
    assert_eq!(store.codex_telemetry().unwrap(), Some(value));
    drop(store);
    let store = open_transcript_store(dir.path(), "session").unwrap();
    assert_eq!(store.codex_telemetry().unwrap().unwrap().input, Some(12));
}
