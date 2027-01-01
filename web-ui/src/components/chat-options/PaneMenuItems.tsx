/** The ⋮ rows of an agent whose bar stands in for its split's tab strip: arranging the split. */
import type { MouseEvent } from "react";
import { ChevronRight } from "lucide-react";
import { useAgentPaneActions, type AddSide, type AgentPane } from "@/components/layout/agentPanes";

export type PaneMenuView = "add-tab" | "add-right" | "add-below";

export const ADD_AGENT: Record<PaneMenuView, { label: string; side: AddSide }> = {
  "add-tab": { label: "Add agent as a tab", side: "tab" },
  "add-right": { label: "Add agent on the right", side: "right" },
  "add-below": { label: "Add agent below", side: "bottom" },
};

export const isPaneView = (view: string): view is PaneMenuView => view in ADD_AGENT;

interface PaneMenuItemsProps {
  pane: AgentPane;
  /** Open the second level that lists agents. */
  onView: (view: PaneMenuView, e: MouseEvent<HTMLElement>) => void;
  /** Marks a row that has a second level. */
  subRow: (view: PaneMenuView) => Record<string, unknown>;
  onDone: () => void;
}

export function PaneMenuItems({ pane, onView, subRow, onDone }: PaneMenuItemsProps) {
  const actions = useAgentPaneActions(pane.tab.sessionId);
  if (!actions) return null;
  const views = actions.addable(pane).length > 0 ? (Object.keys(ADD_AGENT) as PaneMenuView[]) : [];
  const items = actions.paneItems(pane);
  if (views.length === 0 && items.length === 0) return null;
  return (
    <>
      <hr className="chat-options__sep" />
      {!pane.inMap ? <div className="chat-options__caption">Split</div> : null}
      {views.map((view) => (
        <button
          key={view}
          type="button"
          role="menuitem"
          className="chat-options__item"
          data-co-item
          {...subRow(view)}
          onClick={(e) => onView(view, e)}
        >
          <span className="chat-options__ellip">{ADD_AGENT[view].label}</span>
          <span className="chat-options__count">
            <ChevronRight size={14} />
          </span>
        </button>
      ))}
      {items.map((item) => (
        <button
          key={item.label}
          type="button"
          role="menuitem"
          className="chat-options__item"
          data-co-item
          onClick={() => {
            onDone();
            item.onSelect?.();
          }}
        >
          <span className="chat-options__ellip">{item.label}</span>
        </button>
      ))}
    </>
  );
}

/** The place's other agents, to bring one into this view. */
export function PaneAgentList({ pane, side, onDone }: { pane: AgentPane; side: AddSide; onDone: () => void }) {
  const actions = useAgentPaneActions(pane.tab.sessionId);
  if (!actions) return null;
  return (
    <div className="chat-options__list">
      {actions.addable(pane).map((a) => (
        <button
          key={a.id}
          type="button"
          role="menuitem"
          className="chat-options__item"
          data-co-item
          onClick={() => {
            onDone();
            actions.addAgent(pane, a.id, side);
          }}
        >
          <span className="chat-options__ellip">{a.label}</span>
        </button>
      ))}
    </div>
  );
}
