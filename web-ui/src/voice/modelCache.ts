/** Read a pinned model, verifying both cached and downloaded bytes before use. */
export async function verifiedModel(name: string, url: string, size: number, sha256: string): Promise<Uint8Array> {
  const root = await navigator.storage.getDirectory();
  const dir = await root.getDirectoryHandle('vst-voice-v1', { create: true });
  const verify = async (data: Uint8Array) => {
    if (data.byteLength !== size) return false;
    const copy = new Uint8Array(data.byteLength);
    copy.set(data);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', copy));
    return Array.from(digest, b => b.toString(16).padStart(2, '0')).join('') === sha256;
  };
  try {
    const file = await (await dir.getFileHandle(name)).getFile();
    const data = new Uint8Array(await file.arrayBuffer());
    if (await verify(data)) return data;
  } catch (error) {
    if (!(error instanceof DOMException && error.name === 'NotFoundError')) throw error;
  }
  const response = await fetch(url, { credentials: 'omit', referrerPolicy: 'no-referrer' });
  if (!response.ok) throw new Error(`Model download failed: ${response.status}`);
  const data = new Uint8Array(await response.arrayBuffer());
  if (!await verify(data)) throw new Error('Model verification failed');
  const handle = await dir.getFileHandle(name, { create: true });
  const writable = await handle.createWritable();
  try { await writable.write(data); await writable.close(); } catch (error) { await writable.abort(); throw error; }
  return data;
}
