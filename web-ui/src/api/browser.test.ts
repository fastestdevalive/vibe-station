import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { resolveBrowserClientHost } from "./browser";

const __dirname = dirname(fileURLToPath(import.meta.url));
const originalLocation = window.location;

function setLocation(protocol: string, hostname: string): void {
  Object.defineProperty(window, "location", {
    value: { ...originalLocation, protocol, hostname },
    configurable: true,
    writable: true,
  });
}

describe("resolveBrowserClientHost", () => {
  afterEach(() => {
    Object.defineProperty(window, "location", {
      value: originalLocation,
      configurable: true,
      writable: true,
    });
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  });

  it("maps tauri://localhost to loopback", () => {
    setLocation("tauri:", "localhost");
    expect(resolveBrowserClientHost()).toBe("127.0.0.1");
  });

  it("maps http://tauri.localhost to loopback", () => {
    setLocation("http:", "tauri.localhost");
    expect(resolveBrowserClientHost()).toBe("127.0.0.1");
  });

  it("maps the Tauri internals marker to loopback even on localhost", () => {
    setLocation("http:", "localhost");
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    expect(resolveBrowserClientHost()).toBe("127.0.0.1");
  });

  it("keeps localhost in Vite dev", () => {
    setLocation("http:", "localhost");
    expect(resolveBrowserClientHost()).toBe("localhost");
  });

  it("keeps a LAN/Tailscale hostname", () => {
    setLocation("http:", "192.168.1.5");
    expect(resolveBrowserClientHost()).toBe("192.168.1.5");
  });

  it("falls back to loopback when the hostname is empty", () => {
    setLocation("http:", "");
    expect(resolveBrowserClientHost()).toBe("127.0.0.1");
  });
});

describe("desktop Tauri CSP", () => {
  it("allows framing both 127.0.0.1 and localhost listener origins in csp and devCsp", () => {
    const confPath = resolve(__dirname, "../../../desktop/src-tauri/tauri.conf.json");
    const conf = JSON.parse(readFileSync(confPath, "utf8")) as {
      app: { security: { csp: string; devCsp: string } };
    };
    for (const key of ["csp", "devCsp"] as const) {
      expect(conf.app.security[key]).toContain("frame-src http://127.0.0.1:* http://localhost:*");
    }
  });
});
