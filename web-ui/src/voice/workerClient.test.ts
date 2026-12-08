import { describe, expect, it } from "vitest";
import { createWorkerClient } from "./workerClient";

interface SentMessage {
  id: number;
  type: string;
  samples?: Float32Array;
}

function createHarness() {
  const sent: SentMessage[] = [];
  let terminated = false;
  const fake = {
    postMessage: (message: SentMessage) => sent.push(message),
    terminate: () => {
      terminated = true;
    },
    onmessage: undefined as ((event: MessageEvent) => void) | undefined,
    onerror: undefined as (() => void) | undefined,
  } as unknown as Worker;
  const client = createWorkerClient("fake.worker.ts", {
    failedMessage: "Voice worker failed",
    disposedMessage: "Transcriber is disposed",
    createWorker: () => fake,
  });
  const messageEvent = (data: unknown) => ({ data }) as MessageEvent;
  return { client, sent, fake, messageEvent, terminated: () => terminated };
}

describe("createWorkerClient", () => {
  it("resolves with the worker value keyed by id", async () => {
    const { client, sent, fake, messageEvent } = createHarness();
    const promise = client.call<{ text: string }>("transcribe", new Float32Array(2));
    expect(sent).toHaveLength(1);
    expect(sent[0]?.type).toBe("transcribe");
    fake.onmessage?.(messageEvent({ id: sent[0]?.id, value: { text: "hello" } }));
    await expect(promise).resolves.toEqual({ text: "hello" });
    client.dispose();
  });

  it("rejects with the worker error message", async () => {
    const { client, sent, fake, messageEvent } = createHarness();
    const promise = client.call("load");
    fake.onmessage?.(messageEvent({ id: sent[0]?.id, error: "Model verification failed" }));
    await expect(promise).rejects.toThrow("Model verification failed");
    client.dispose();
  });

  it("rejects every pending request on worker error", async () => {
    const { client, fake } = createHarness();
    const first = client.call("load");
    const second = client.call("transcribe");
    const firstAssertion = expect(first).rejects.toThrow("Voice worker failed");
    const secondAssertion = expect(second).rejects.toThrow("Voice worker failed");
    fake.onerror?.(new ErrorEvent("error"));
    await firstAssertion;
    await secondAssertion;
    client.dispose();
  });

  it("rejects pendings and refuses new calls after dispose", async () => {
    const { client, terminated } = createHarness();
    const pending = client.call("load");
    const assertion = expect(pending).rejects.toThrow("Transcriber is disposed");
    client.dispose();
    await assertion;
    expect(terminated()).toBe(true);
    await expect(client.call("load")).rejects.toThrow("Transcriber is disposed");
  });
});
