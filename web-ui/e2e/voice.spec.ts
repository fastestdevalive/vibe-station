import { test, expect } from "@playwright/test";

test.use({
  launchOptions: { args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"] },
});

for (const transport of ["PCM fallback after a socket drop", "Opus WebSocket"]) {
  test(`voice via ${transport} appends an editable draft and leaves sending to the user`, async ({ page }) => {
    test.setTimeout(60_000);
    await page.route("**/api/voice/health", (route) =>
      route.fulfill({ json: { ok: true, models_loaded: true, manifest_id: "fixture" } }),
    );
    let uploadedPcm = Buffer.alloc(0);
    let opusPackets = 0;
    await page.routeWebSocket("**/api/voice/stream", (socket) => {
      socket.send(JSON.stringify({ type: "ready" }));
      socket.onMessage((frame) => {
        if (typeof frame !== "string") {
          expect(frame.byteLength).toBeGreaterThan(0);
          expect(frame.byteLength).toBeLessThanOrEqual(1275);
          opusPackets += 1;
          if (transport === "PCM fallback after a socket drop") socket.close();
          return;
        }
        expect(JSON.parse(frame)).toEqual({ type: "finish" });
        socket.send(JSON.stringify({
          type: "final", text: "Check the voice fixture", confidence: null, model_id: "fixture", is_draft: true,
        }));
      });
    });
    await page.route("**/api/voice/transcribe", (route) => {
      const request = route.request();
      expect(request.method()).toBe("POST");
      expect(request.headers()["x-vst-csrf"]).toBeTruthy();
      const body = request.postDataJSON() as { audio_b64: string };
      uploadedPcm = Buffer.from(body.audio_b64, "base64");
      return route.fulfill({
        json: { text: "Check the voice fixture", confidence: null, model_id: "fixture", is_draft: true },
      });
    });
    await page.goto("/worktree/wt-1/sess-main");
    await page.getByTestId("oobe-step1").getByRole("button", { name: "Next", exact: true }).click();
    await page.getByTestId("oobe-step2").getByRole("button", { name: "Next", exact: true }).click();
    await page.getByTestId("oobe-step-background").getByRole("button", { name: "Skip", exact: true }).click();
    await expect(page.getByText("Step 4 of 4")).toBeVisible();
    await expect(page.getByText("All checks pass.")).toBeVisible();
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    await page.getByRole("button", { name: "Chat options", exact: true }).click();
    await page.getByRole("menuitem", { name: /Switch to Rich Chat/i }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Switch to Rich Chat" }).click();

    const editor = page.getByRole("textbox", { name: "Message", exact: true });
    await editor.fill("Please");
    await page.getByRole("button", { name: "Record voice", exact: true }).click();
    const stop = page.getByRole("button", { name: "Stop recording", exact: true });
    await expect(stop).toBeVisible();
    await expect(stop).toHaveAttribute("aria-pressed", "true");
    await expect.poll(() => opusPackets).toBeGreaterThan(0);
    await editor.press("Control+Shift+V");
    await expect(editor).toContainText("Please");
    await expect(editor).toContainText("Check the voice fixture");
    if (transport === "Opus WebSocket") {
      expect(opusPackets).toBeGreaterThan(0);
      expect(uploadedPcm).toHaveLength(0);
    } else {
      expect(uploadedPcm.length).toBeGreaterThan(0);
      expect(uploadedPcm.length % 2).toBe(0);
    }
    await expect(page.locator(".chat-pane__body")).not.toContainText("Check the voice fixture");
    await editor.fill("Check the edited voice fixture");
    await page.getByRole("button", { name: "Send message", exact: true }).click();
    await expect(page.locator(".chat-pane__body")).toContainText("Check the edited voice fixture");
  });
}
