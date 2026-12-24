import { useEffect, useRef, useState } from "react";
import { VIBE_ICON_KEYS, type VibeIconKey } from "@/api/types";
import { Dialog } from "@/components/dialogs/Dialog";
import { BotGlyph, isBotKey } from "./VibeAvatar";
import { BOT_ICONS } from "./botIcons";

export function randomBot(): VibeIconKey {
  return VIBE_ICON_KEYS[Math.floor(Math.random() * VIBE_ICON_KEYS.length)]!;
}

/** The grid of bots; the daemon rejects an empty icon, so one is always chosen. */
export function BotGrid({ value, onChange }: { value: string; onChange: (icon: VibeIconKey) => void }) {
  const gridRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    gridRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest" });
  }, [value]);
  return (
    <div ref={gridRef} className="vibe-bots" role="listbox" aria-label="Bot icons">
      {VIBE_ICON_KEYS.map((key) => (
        <button
          key={key}
          type="button"
          role="option"
          aria-selected={key === value}
          aria-label={BOT_ICONS[key].name}
          title={BOT_ICONS[key].name}
          className="vibe-bots__item"
          onClick={() => onChange(key)}
        >
          <BotGlyph icon={key} size={24} />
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
