// Polls until the request is answered. Network errors are expected (vibe-station
// may be restarting), so they never end the poll.
(() => {
  const POLL_MS = 2000;
  const id = document.body.dataset.pollId;
  // Past this, an unanswered request can't be approved any more.
  const expiresAt = Date.now() + Number(document.body.dataset.expiresIn) * 1000;
  let timer;
  let busy = false;
  let done = false;
  let failures = 0;

  const show = (name) => {
    for (const section of document.querySelectorAll("section")) {
      section.hidden = section.id !== name;
    }
  };

  const finish = (status, redirectTo) => {
    done = true;
    show(status);
    // Web addresses only, never a script or data URL.
    if (typeof redirectTo === "string" && /^https?:\/\//i.test(redirectTo)) {
      // Long enough to read the message.
      setTimeout(() => window.location.replace(redirectTo), 1200);
    }
  };

  const poll = async () => {
    if (done || busy) return;
    busy = true;
    clearTimeout(timer);
    const abort = new AbortController();
    const deadline = setTimeout(() => abort.abort(), 10000);
    try {
      const response = await fetch("/authorize/status?id=" + encodeURIComponent(id), {
        cache: "no-store",
        signal: abort.signal,
      });
      failures = response.ok ? 0 : failures + 1;
      if (response.ok) {
        const body = await response.json();
        if (["approved", "denied", "expired"].includes(body.status)) {
          finish(body.status, body.redirectTo);
        }
      }
    } catch {
      // Keep polling.
      failures += 1;
    } finally {
      clearTimeout(deadline);
      busy = false;
    }
    // One miss is a blip; several mean the page can't be answered right now.
    document.getElementById("unreachable").hidden = failures < 3;
    // Asked first: an approval just before the deadline still wins.
    if (!done && Date.now() >= expiresAt) finish("expired");
    if (!done) timer = setTimeout(poll, POLL_MS);
  };

  // Phones pause timers while the user is in vibe-station approving.
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) poll();
  });
  poll();
})();
