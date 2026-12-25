import { Banner } from "@/components/ui/Banner";
import { openExternal } from "@/lib/openExternal";

/** "This page can't open here", for a navigation the UI's CSP refused. */
export function BlockedNavigationNotice({
  blocked,
  onBack,
}: {
  blocked: { url: string; host: string };
  onBack: () => void;
}) {
  return (
    <Banner
      tone="error"
      actions={
        <>
          {/^https?:\/\//i.test(blocked.url) ? (
            <button type="button" className="comment-btn" onClick={() => openExternal(blocked.url)}>
              Open in system browser
            </button>
          ) : null}
          <button type="button" className="comment-btn comment-btn--ghost" onClick={onBack}>
            Back to page
          </button>
        </>
      }
    >
      This page can’t open here: {blocked.host}
    </Banner>
  );
}
