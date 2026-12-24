import type { Vibe, VibeIconKey } from "@/api/types";
import { LINE_ART, lineOf } from "./vibeLines";
import "@/styles/vibes.css";

/** A Vibe character; `svg` is static markup from `vibeLines` (never user input). */
export function BotGlyph({ icon, size }: { icon: VibeIconKey | string; size: number }) {
  const line = lineOf(icon);
  if (!line) return null;
  const { color, svg } = LINE_ART[line];
  return (
    <svg
      className={`vibe-bot vibe-bot--${color}`}
      width={size}
      height={size}
      viewBox="0 0 64 64"
      aria-hidden="true"
      data-bot={line}
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}

export function isBotKey(icon: string): icon is VibeIconKey {
  return lineOf(icon) !== null;
}

export function vibeInitial(name: string): string {
  return (name.match(/[\p{L}\p{N}]/u)?.[0] ?? "?").toUpperCase();
}

/** A Vibe's face: its character, or its initial in a disc when the icon key is unknown. */
export function VibeAvatar({ vibe, size = 20 }: { vibe: Pick<Vibe, "name" | "icon">; size?: number }) {
  const bot = isBotKey(vibe.icon);
  return (
    <span className={bot ? "vibe-avatar vibe-avatar--bot" : "vibe-avatar"} style={{ width: size, height: size }} aria-hidden="true">
      {bot ? (
        <BotGlyph icon={vibe.icon} size={size} />
      ) : (
        <span className="vibe-avatar__initial" style={{ fontSize: Math.max(10, Math.round(size * 0.45)) }}>
          {vibeInitial(vibe.name)}
        </span>
      )}
    </span>
  );
}
