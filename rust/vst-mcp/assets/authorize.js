// Sends the pasted code. A wrong one can be retried until the sign-in expires.
(() => {
  const id = document.body.dataset.requestId;
  const form = document.querySelector("form");
  const input = form.elements.code;
  const button = form.querySelector("button");
  const problem = document.getElementById("problem");
  let done = false;

  const show = (name) => {
    for (const section of document.querySelectorAll("section")) {
      section.hidden = section.id !== name;
    }
  };

  const expire = () => {
    if (done) return;
    done = true;
    show("expired");
  };

  const fail = (message) => {
    problem.textContent = message;
    problem.hidden = false;
    button.disabled = false;
    input.select();
  };

  const unreachable = "vibe-station can't be reached. Check that it is running and the MCP server is on.";

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (done || button.disabled) return;
    button.disabled = true;
    problem.hidden = true;
    const abort = new AbortController();
    const deadline = setTimeout(() => abort.abort(), 10000);
    try {
      const response = await fetch("/authorize/code", {
        method: "POST",
        body: new URLSearchParams({ request_id: id, code: input.value }),
        cache: "no-store",
        signal: abort.signal,
      });
      if (response.status === 429) {
        fail("Too many tries. Wait a minute, then try again.");
        return;
      }
      if (response.status === 503) {
        fail(unreachable);
        return;
      }
      if (!response.ok) {
        fail("That didn't work. Reload the page.");
        return;
      }
      const body = await response.json();
      if (body.status === "approved") {
        done = true;
        show("approved");
        // Web addresses only, never a script or data URL.
        const to = body.redirectTo;
        if (typeof to === "string" && /^https?:\/\//i.test(to)) {
          // Long enough to read the message.
          setTimeout(() => window.location.replace(to), 1200);
        }
      } else if (body.status === "expired") {
        expire();
      } else {
        fail("That code is wrong or has expired. Create a new one in vibe-station and paste it here.");
      }
    } catch {
      fail(unreachable);
    } finally {
      clearTimeout(deadline);
    }
  });

  setTimeout(expire, Number(document.body.dataset.expiresIn) * 1000);
  button.disabled = false;
})();
