/** Independent local speech gate. load() explicitly permits the model download. */
import { createWorkerClient } from "./workerClient";

export function createSileroGate() {
  const client = createWorkerClient(new URL("./silero.worker.ts", import.meta.url), {
    disposedMessage: "Gate is disposed",
  });
  return {
    async load(): Promise<void> {
      await client.call("load");
    },
    async process(samples: Float32Array): Promise<{ speechProbability: number }> {
      return client.call<{ speechProbability: number }>("process", samples);
    },
    async reset(): Promise<void> {
      await client.call("reset");
    },
    dispose(): void {
      client.dispose();
    },
  };
}
