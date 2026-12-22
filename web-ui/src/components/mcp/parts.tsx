import { useEffect, useRef, useState, type ReactNode } from "react";
import { ExternalLink, Monitor } from "lucide-react";
import type { McpAccess, McpHostKind } from "@/api/types";
import { ModeIcon } from "@/components/agent/ModeIcon";
import { usePortalRoot } from "@/context/DemoEnv";
import { copyText } from "@/lib/copyText";
import { openExternal } from "@/lib/openExternal";
import { ACCESS_OPTIONS } from "./mcpLabels";

export type Tone = "info" | "warn" | "error" | "busy" | "ok";

const GLYPH: Record<Exclude<Tone, "busy">, string> = { info: "ℹ", warn: "⚠", error: "✕", ok: "●" };

export function StatusLine({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <div className={`mcp-status mcp-status--${tone} selectable`} role={tone === "error" ? "alert" : "status"}>
      <span className="mcp-status__glyph" aria-hidden="true">
        {tone === "busy" ? <span className="mcp-spinner" /> : GLYPH[tone]}
      </span>
      <span>{children}</span>
    </div>
  );
}

export function CopyButton({ text }: { text: string }) {
  const portalRoot = usePortalRoot();
  const [copied, setCopied] = useState<"Copy" | "Copied" | "Copy failed">("Copy");
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  return (
    <button
      type="button"
      className="btn btn--secondary mcp-btn-sm"
      onClick={() => {
        void copyText(text, portalRoot).then((ok) => {
          setCopied(ok ? "Copied" : "Copy failed");
          clearTimeout(timer.current);
          timer.current = setTimeout(() => setCopied("Copy"), 1500);
        });
      }}
    >
      {copied}
    </button>
  );
}

/** A monospace address with a Copy button (`dim` = unusable right now, no Copy). */
export function AddressBox({ url, dim = false }: { url: string; dim?: boolean }) {
  return (
    <div className={`mcp-address${dim ? " mcp-address--dim" : ""}`}>
      <code className="selectable">{url}</code>
      {dim ? null : <CopyButton text={url} />}
    </div>
  );
}

export function GuideLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a
      className="btn btn--secondary mcp-btn-sm mcp-guide"
      href={href}
      target="_blank"
      rel="noreferrer"
      onClick={(e) => {
        e.preventDefault();
        openExternal(href);
      }}
    >
      {children}
      <ExternalLink size={11} aria-label="opens in the browser" />
    </a>
  );
}

/** Claude's icon only for a redirect to Claude: an app can call itself anything. */
export function AppIcon({ name, redirectHost, hostKind }: { name: string; redirectHost: string; hostKind?: McpHostKind }) {
  if (redirectHost === "claude.ai" || redirectHost === "claude.com") return <ModeIcon iconKey="claude" channel="json" size={14} />;
  if (hostKind === "local") {
    return (
      <span className="mcp-mono-icon" aria-hidden="true" title={name}>
        <Monitor size={10} />
      </span>
    );
  }
  const letter = redirectHost === "gemini.google.com" ? "G" : "?";
  return (
    <span className="mcp-mono-icon" aria-hidden="true" title={name}>
      {letter}
    </span>
  );
}

/** The three access levels as a radio list (a new connect code and a connected app's menu). */
export function AccessOptions({ value, onPick }: { value: McpAccess; onPick: (a: McpAccess) => void }) {
  return (
    <div className="mcp-options" role="radiogroup" aria-label="Access">
      {ACCESS_OPTIONS.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={value === o.value}
          className="mcp-option"
          onClick={() => onPick(o.value)}
        >
          <span>
            {o.label}
            <small>{o.description}</small>
          </span>
        </button>
      ))}
    </div>
  );
}
