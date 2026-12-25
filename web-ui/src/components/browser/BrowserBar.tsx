import { useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, ArrowRight, MoreHorizontal, RotateCw, X } from "lucide-react";
import { PointMenu, type MenuState } from "@/components/layout/GroupTabsStrip";
import { ToolActionsHost } from "@/components/layout/TopActionsSlot";
import { currentUrl, type BrowserNav } from "@/lib/browserNav";
import { openExternal } from "@/lib/openExternal";

interface BrowserBarProps {
  nav: BrowserNav;
  loading: boolean;
  onStep: (delta: 1 | -1) => void;
  onReload: () => void;
  onStop: () => void;
  /** An address was typed and entered. */
  onSubmit: (address: string) => void;
  /** Offered in the menu for a preview tab. */
  onKeepOpen?: () => void;
  /** True moves the keyboard to the address field. */
  focusAddress?: boolean;
  onAddressFocused?: () => void;
  /** Set in the tools pane, whose Browser panel hosts the pane controls in this row. */
  toolHost: { visible: boolean } | null;
  /** The comment buttons, at the right end. */
  trailing?: ReactNode;
}

/** Back, Forward, Reload or Stop, the address and the ⋯ menu. */
export function BrowserBar(props: BrowserBarProps) {
  const { nav, loading, toolHost, focusAddress, onAddressFocused } = props;
  const url = currentUrl(nav);
  /** Address-bar text while the user edits it; null shows the current entry. */
  const [draft, setDraft] = useState<string | null>(null);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!focusAddress) return;
    inputRef.current?.focus();
    onAddressFocused?.();
  }, [focusAddress, onAddressFocused]);

  const openMenu = (button: HTMLElement) => {
    const r = button.getBoundingClientRect();
    setMenu({
      x: r.right - 220,
      y: r.bottom,
      label: "Page actions",
      items: [
        ...(props.onKeepOpen ? [{ label: "Keep open", onSelect: props.onKeepOpen }] : []),
        { label: "Open in system browser", disabled: !url, onSelect: () => openExternal(url ?? "") },
      ],
    });
  };

  return (
    // `cm-bar`: the comment button joins this row.
    <div className={`browser-bar cm-bar${toolHost ? " actions-row" : ""}`}>
      <button
        type="button"
        className="browser-bar__btn"
        aria-label="Back"
        title="Back"
        disabled={nav.index <= 0}
        onClick={() => props.onStep(-1)}
      >
        <ArrowLeft size={15} />
      </button>
      <button
        type="button"
        className="browser-bar__btn"
        aria-label="Forward"
        title="Forward"
        disabled={nav.index < 0 || nav.index >= nav.entries.length - 1}
        onClick={() => props.onStep(1)}
      >
        <ArrowRight size={15} />
      </button>
      <button
        type="button"
        className="browser-bar__btn"
        aria-label={loading ? "Stop" : "Reload"}
        title={loading ? "Stop" : "Reload"}
        disabled={!url}
        onClick={loading ? props.onStop : props.onReload}
      >
        {loading ? <X size={14} /> : <RotateCw size={14} />}
      </button>
      <form
        className="browser-bar__form"
        onSubmit={(e) => {
          e.preventDefault();
          props.onSubmit(draft ?? url ?? "");
          setDraft(null);
        }}
      >
        <input
          ref={inputRef}
          className="browser-bar__url"
          type="text"
          aria-label="Browser URL"
          placeholder="http://localhost:3000"
          value={draft ?? url ?? ""}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => setDraft((d) => (d === url ? null : d))}
          onKeyDown={(e) => {
            if (e.key === "Escape") setDraft(null);
          }}
          spellCheck={false}
          autoComplete="off"
        />
      </form>
      <button
        type="button"
        className="browser-bar__btn"
        aria-label="Page actions"
        title="Page actions"
        aria-haspopup="menu"
        onClick={(e) => openMenu(e.currentTarget)}
      >
        <MoreHorizontal size={14} />
      </button>
      {props.trailing}
      {toolHost ? <ToolActionsHost when={toolHost.visible} /> : null}
      {menu ? <PointMenu menu={menu} onClose={() => setMenu(null)} /> : null}
    </div>
  );
}
