import { useEffect, useRef, useState } from "react";
import type { VibeIconKey } from "@/api/types";
import { Dialog } from "@/components/dialogs/Dialog";
import { BotGlyph, isBotKey } from "./VibeAvatar";
import { LINE_ART, LINE_KEYS, lineOf } from "./vibeLines";

export function randomBot(): VibeIconKey {
  return LINE_KEYS[Math.floor(Math.random() * LINE_KEYS.length)]!;
}

/** The grid of bots; the daemon rejects an empty icon, so one is always chosen. */
export function BotGrid({ value, onChange }: { value: string; onChange: (icon: VibeIconKey) => void }) {
  const gridRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    gridRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest" });
  }, [value]);
  return (
    <div ref={gridRef} className="vibe-bots" role="listbox" aria-label="Bot icons">
      {LINE_KEYS.map((key) => (
        <button
          key={key}
          type="button"
          role="option"
          aria-selected={key === lineOf(value)}
          aria-label={LINE_ART[key].name}
          title={LINE_ART[key].name}
          className="vibe-bots__item"
          onClick={() => onChange(key)}
        >
          <BotGlyph icon={key} size={32} />
        </button>
      ))}
    </div>
  );
}

export function BotPickerDialog({
  name,
  icon,
  onClose,
  onUse,
}: {
  name: string;
  icon: string;
  onClose: () => void;
  onUse: (icon: VibeIconKey) => void;
}) {
  const [pick, setPick] = useState(icon);
  return (
    <Dialog
      open
      title={`${name}'s look`}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn vibe-foot-start" onClick={() => setPick(randomBot())}>
            Surprise me
          </button>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn btn--primary" disabled={!isBotKey(pick)} onClick={() => isBotKey(pick) && onUse(pick)}>
            Use it
          </button>
        </>
      }
    >
      <BotGrid value={pick} onChange={setPick} />
    </Dialog>
  );
}
