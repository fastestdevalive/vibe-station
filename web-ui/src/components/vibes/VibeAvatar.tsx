import type { Vibe, VibeIconKey } from "@/api/types";
import { LINE_ART } from "./vibeLines";
import "@/styles/vibes.css";

/** A Vibe character; `svg` is static markup from `vibeLines` (never user input). */
export function BotGlyph({ icon, size }: { icon: VibeIconKey | string; size: number }) {
  if (!isBotKey(icon)) return null;
  const { color, svg } = LINE_ART[icon];
  return (
    <svg
      className={`vibe-bot vibe-bot--${color}`}
      width={size}
      height={size}
      viewBox="0 0 64 64"
      aria-hidden="true"
      data-bot={icon}
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}

export function isBotKey(icon: string): icon is VibeIconKey {
  return Object.prototype.hasOwnProperty.call(LINE_ART, icon);
}

export function vibeInitial(name: string): string {
  return (name.match(/[\p{L}\p{N}]/u)?.[0] ?? "?").toUpperCase();
}

/** A Vibe's face: its character (bare, or on a disc), or its initial in a disc when the icon key is unknown. */
export function VibeAvatar({
  vibe,
  size = 20,
  disc = false,
}: {
  vibe: Pick<Vibe, "name" | "icon">;
  size?: number;
  /** A round backing with a smaller character, for the sidebar and rail where a bare one crowds its neighbours. */
  disc?: boolean;
}) {
  const bot = isBotKey(vibe.icon);
  return (
    <span className={bot ? `vibe-avatar vibe-avatar--${disc ? "disc" : "bot"}` : "vibe-avatar"} style={{ width: size, height: size }} aria-hidden="true">
      {bot ? (
        <BotGlyph icon={vibe.icon} size={disc ? Math.round(size * 0.6) : size} />
      ) : (
        <span className="vibe-avatar__initial" style={{ fontSize: Math.max(10, Math.round(size * 0.45)) }}>
          {vibeInitial(vibe.name)}
        </span>
      )}
    </span>
  );
}
