/**
 * Capability probe for on-device voice: the standalone clients need a
 * Worker (inference runs off the main thread) and OPFS
 * (`navigator.storage.getDirectory`, the verified model cache).
 * Single owner so the hook and any future caller agree on "supported".
 */
export function supportsStandaloneVoice(): boolean {
  return (
    typeof Worker !== "undefined" &&
    typeof navigator !== "undefined" &&
    !!navigator.storage?.getDirectory
  );
}
