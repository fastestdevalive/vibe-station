/**
 * Shared main-thread ↔ worker plumbing for the on-device voice clients.
 * Owns Worker construction, request ids, the pending map and disposal so
 * `moonshine.ts` / `silero.ts` stay thin typed wrappers with no duplicated
 * message boilerplate. Protocol: `{ id, type, samples? }` → `{ id, value? , error? }`.
 */
export interface WorkerClient {
  call<T = unknown>(type: string, samples?: Float32Array): Promise<T>;
  dispose(): void;
}

export interface WorkerClientOptions {
  failedMessage?: string;
  disposedMessage?: string;
  /** Injectable for tests; defaults to `new Worker(url, { type: "module" })`. */
  createWorker?: (url: string | URL) => Worker;
}

interface WorkerReply {
  id: number;
  value?: unknown;
  error?: string;
}

export function createWorkerClient(
  url: string | URL,
  options: WorkerClientOptions = {},
): WorkerClient {
  const failedMessage = options.failedMessage ?? "Voice worker failed";
  const disposedMessage = options.disposedMessage ?? "Voice worker is disposed";
  const createWorker =
    options.createWorker ?? ((target) => new Worker(target, { type: "module" }));
  const worker = createWorker(url);
  let next = 0;
  let disposed = false;
  const pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();

  worker.onmessage = ({ data }: MessageEvent<WorkerReply>) => {
    const request = pending.get(data.id);
    if (!request) return;
    pending.delete(data.id);
    if (data.error) request.reject(new Error(data.error));
    else request.resolve(data.value);
  };
  worker.onerror = () => {
    for (const request of pending.values()) request.reject(new Error(failedMessage));
    pending.clear();
  };

  function call<T>(type: string, samples?: Float32Array): Promise<T> {
    if (disposed) return Promise.reject(new Error(disposedMessage));
    return new Promise((resolve, reject) => {
      const id = ++next;
      pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      worker.postMessage({ id, type, samples });
    });
  }

  return {
    call,
    dispose(): void {
      disposed = true;
      worker.terminate();
      for (const request of pending.values()) request.reject(new Error(disposedMessage));
      pending.clear();
    },
  };
}
