import { useEffect, useState } from "react";
import { apiFetch } from "@/api/client";

/**
 * The one way a saved picture reaches an `<img>`. The desktop app authenticates with a Bearer header, which a
 * plain `<img src>` to the daemon cannot send, so the bytes go through `apiFetch` into an object URL (as
 * `background/useWallpaperImage.ts` does). `data:` and `blob:` URLs (mock, unsaved pictures) are used as they are.
 */
export function usePictureSrc(url: string | undefined): string | undefined {
  const local = !url || /^(data|blob):/.test(url);
  const [loaded, setLoaded] = useState<{ url: string; src: string }>();
  useEffect(() => {
    if (local) return;
    const controller = new AbortController();
    let src: string | undefined;
    apiFetch(url, { signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) return;
        const blob = await res.blob();
        if (controller.signal.aborted) return;
        src = URL.createObjectURL(blob);
        setLoaded({ url, src });
      })
      .catch(() => {});
    return () => {
      controller.abort();
      if (src) URL.revokeObjectURL(src);
    };
  }, [url, local]);
  if (local) return url || undefined;
  return loaded?.url === url ? loaded.src : undefined;
}
