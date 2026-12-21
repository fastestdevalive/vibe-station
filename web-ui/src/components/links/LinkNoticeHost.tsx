import React, { useEffect, useState } from "react";
import { subscribeLinkNotice } from "@/lib/links/linkNotice";

export const LinkNoticeHost: React.FC = () => {
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsub = subscribeLinkNotice((msg) => {
      setNotice(msg);
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        setNotice(null);
      }, 4000);
    });

    return () => {
      unsub();
      if (timer) clearTimeout(timer);
    };
  }, []);

  // The live region stays mounted so assistive tech announces text changes reliably.
  return (
    <div className="link-notice-host" role="status" aria-live="polite">
      {notice ? <div className="link-notice-toast">{notice}</div> : null}
    </div>
  );
};
