/**
 * Standalone local transcriber. Independent of daemon/server health: never
 * calls the API — an already-loaded composer can select it after a health
 * failure. load() explicitly permits the pinned model downloads (verified
 * + OPFS-cached by modelCache.ts); transcribe() takes 16 kHz Float32 PCM
 * in [-1, 1], mirroring the Silero gate's sample contract.
 */
import { createWorkerClient } from "./workerClient";

export interface StandaloneTranscriber {
  load(): Promise<void>;
  transcribe(samples: Float32Array): Promise<{ text: string }>;
  dispose(): void;
}

export function createStandaloneTranscriber(): StandaloneTranscriber {
  const client = createWorkerClient(new URL("./moonshine.worker.ts", import.meta.url), {
    disposedMessage: "Transcriber is disposed",
  });
  return {
    async load(): Promise<void> {
      await client.call("load");
    },
    async transcribe(samples: Float32Array): Promise<{ text: string }> {
      return client.call<{ text: string }>("transcribe", samples);
    },
    dispose(): void {
      client.dispose();
    },
  };
}
