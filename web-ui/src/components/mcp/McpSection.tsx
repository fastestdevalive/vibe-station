import type { ApiInstance } from "@/api";
import { McpStatusCard } from "./McpStatusCard";
import { useMcp } from "./useMcp";
import { useNow } from "./useNow";
import "./mcp.css";

/** Settings > Remote Access: the MCP server, separate from opening vibe-station on another device. */
export function McpSection({ api }: { api: ApiInstance }) {
  const { status, canManage, error } = useMcp();
  const nowMs = useNow(status?.apps.length ? 5_000 : 30_000);
  if (!status && !error) return null;
  return (
    <section className="mcp-section" aria-labelledby="mcp-section-title">
      <div>
        <h3 id="mcp-section-title">MCP server</h3>
        <p>
          Lets Claude, Gemini and other apps talk to your agents. It is separate from opening vibe-station on another device:
          turning one on does not turn on the other.
        </p>
      </div>
      {status ? (
        <McpStatusCard api={api} status={status} canManage={canManage} nowMs={nowMs} />
      ) : (
        <div className="mcp-error" role="status">{error}</div>
      )}
    </section>
  );
}
