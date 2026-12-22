import { useId, useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import type { McpAddressKind, McpEnableBody, McpStatus } from "@/api/types";
import { Chip } from "@/components/ui/Chip";
import { AddressBox, GuideLink } from "./parts";
import { DEFAULT_PORT, GUIDES, KIND_NAMES } from "./mcpLabels";

const MORE: McpAddressKind[] = ["cloudflare_quick", "custom", "local"];

/** "Where can apps reach it?": five choices, each showing only its own fields, and Turn on. */
export function McpAddressPicker({
  status,
  busy,
  onTurnOn,
  onChoose,
}: {
  status: McpStatus;
  busy: boolean;
  onTurnOn: (body: McpEnableBody) => void;
  /** Another choice was picked: an error about the last one no longer applies. */
  onChoose?: () => void;
}) {
  const ids = useId();
  const [kind, setKind] = useState<McpAddressKind>(status.kind);
  const [more, setMore] = useState(MORE.includes(status.kind));
  const [hostname, setHostname] = useState(status.hostname ?? "");
  const [token, setToken] = useState("");
  const [replaceToken, setReplaceToken] = useState(false);
  const [customUrl, setCustomUrl] = useState(status.customUrl ?? "");
  const tokenSaved = status.tokenSaved && !replaceToken;
  // Kept unless the user asks for the usual one: a port never changes by itself.
  const [usualPort, setUsualPort] = useState(false);
  const port = usualPort ? DEFAULT_PORT : status.port;

  const ready =
    kind === "cloudflare_named"
      ? hostname.trim() !== "" && (tokenSaved || token.trim() !== "")
      : kind === "custom"
        ? customUrl.trim() !== ""
        : true;

  function submit() {
    if (!ready || busy) return;
    onTurnOn({
      kind,
      ...(kind === "cloudflare_named" ? { hostname: hostname.trim() } : {}),
      ...(kind === "cloudflare_named" && !tokenSaved ? { tunnelToken: token.trim() } : {}),
      ...(kind === "custom" ? { customUrl: customUrl.trim() } : {}),
      ...(usualPort ? { port: DEFAULT_PORT } : {}),
    });
  }

  function option(value: McpAddressKind, title: string, description: string, fields?: ReactNode, chip?: string) {
    return (
      <div>
        <button type="button" role="radio" aria-checked={kind === value} className="mcp-option"
          onClick={() => {
            if (value !== kind) onChoose?.();
            setKind(value);
          }}
        >
          <span>
            {title}
            {chip ? <Chip size="sm">{chip}</Chip> : null}
            <small>{description}</small>
          </span>
        </button>
        {fields && kind === value ? <div className="mcp-fields">{fields}</div> : null}
      </div>
    );
  }

  const pointAt = (label: string) => (
    <div className="mcp-field">
      <span>{label}</span>
      <AddressBox url={status.localUrl.replace(/:\d+$/, `:${port}`)} />
    </div>
  );

  return (
    <form
      className="mcp-picker"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <div className="mcp-options" role="radiogroup" aria-label="Publish with">
        {option("tailscale", "Tailscale", "Permanent address, separate from phone access. Needs a free account.", undefined, "Recommended")}
        {option(
          "cloudflare_named",
          "Cloudflare with your own domain",
          "Permanent address on a domain you already have on Cloudflare.",
          <>
            <div className="mcp-field">
              <label htmlFor={`${ids}-host`}>Hostname</label>
              <input
                id={`${ids}-host`}
                className="input"
                value={hostname}
                placeholder="mcp.example.com"
                autoComplete="off"
                spellCheck={false}
                onChange={(e) => setHostname(e.target.value)}
              />
            </div>
            <div className="mcp-field">
              <label htmlFor={tokenSaved ? undefined : `${ids}-token`}>Tunnel token</label>
              {tokenSaved ? (
                <div className="mcp-saved">
                  <span>Saved</span>
                  <button type="button" className="btn btn--secondary mcp-btn-sm" onClick={() => setReplaceToken(true)}>
                    Replace
                  </button>
                </div>
              ) : (
                <input
                  id={`${ids}-token`}
                  className="input"
                  type="password"
                  value={token}
                  placeholder="Paste from Cloudflare"
                  autoComplete="off"
                  onChange={(e) => setToken(e.target.value)}
                />
              )}
              {status.tokenSaved && replaceToken ? (
                <button
                  type="button"
                  className="mcp-link mcp-keep"
                  onClick={() => {
                    setReplaceToken(false);
                    setToken("");
                  }}
                >
                  Keep saved
                </button>
              ) : null}
            </div>
            {pointAt("In Cloudflare, send the hostname to")}
            <span className="mcp-guides">
              <GuideLink href={GUIDES.cloudflare}>Cloudflare guide</GuideLink>
            </span>
          </>,
        )}
      </div>
      <button type="button" className="mcp-more" aria-expanded={more} onClick={() => setMore(!more)}>
        <ChevronRight size={12} aria-hidden="true" />
        More options{!more && MORE.includes(kind) ? ` · ${KIND_NAMES[kind]}` : ""}
      </button>
      {more ? (
        <div className="mcp-options" role="radiogroup" aria-label="More options">
          {option("cloudflare_quick", "Cloudflare quick tunnel", "No account. New address every time it starts, so you add it to your apps again.")}
          {option(
            "custom",
            "Custom address",
            "You already have a tunnel or proxy.",
            <>
              <div className="mcp-field">
                <label htmlFor={`${ids}-url`}>Address</label>
                <input
                  id={`${ids}-url`}
                  className="input"
                  type="url"
                  value={customUrl}
                  placeholder="https://agents.example.net"
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(e) => setCustomUrl(e.target.value)}
                />
              </div>
              {pointAt("Point it at")}
            </>,
          )}
          {option("local", "This computer only", "No public address. For apps on this computer, such as Claude Code.")}
        </div>
      ) : null}
      {status.port !== DEFAULT_PORT ? (
        <p>
          Uses port {port}.{" "}
          <button type="button" className="mcp-link" onClick={() => setUsualPort(!usualPort)}>
            Use port {usualPort ? status.port : DEFAULT_PORT}
          </button>
        </p>
      ) : null}
      <p>No app can use it until you connect it with a code from here.</p>
      <div className="mcp-actions">
        <button type="submit" className="btn btn--primary" disabled={!ready || busy}>
          Turn on
        </button>
      </div>
    </form>
  );
}
