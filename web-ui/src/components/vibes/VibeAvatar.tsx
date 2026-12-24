import type { Vibe, VibeIconKey } from "@/api/types";
import { BOT_ICONS } from "./botIcons";
import "@/styles/vibes.css";

/** A bot's line drawing; `svg` is static markup from `botIcons` (never user input). */
export function BotGlyph({ icon, size }: { icon: VibeIconKey; size: number }) {
  return (
    <svg
      className="vibe-bot"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      data-bot={icon}
      dangerouslySetInnerHTML={{ __html: BOT_ICONS[icon].svg }}
    />
  );
}

export function isBotKey(icon: string): icon is VibeIconKey {
  return Object.prototype.hasOwnProperty.call(BOT_ICONS, icon);
}

export function vibeInitial(name: string): string {
  return (name.match(/[\p{L}\p{N}]/u)?.[0] ?? "?").toUpperCase();
}

/** A Vibe's round face: its bot, or its initial when the icon key is unknown. Only Vibes are round. */
export function VibeAvatar({ vibe, size = 20 }: { vibe: Pick<Vibe, "name" | "icon">; size?: number }) {
  return (
    <span className="vibe-avatar" style={{ width: size, height: size }} aria-hidden="true">
      {isBotKey(vibe.icon) ? (
        <BotGlyph icon={vibe.icon} size={Math.round(size * 0.7)} />
      ) : (
        <span className="vibe-avatar__initial" style={{ fontSize: Math.max(10, Math.round(size * 0.45)) }}>
          {vibeInitial(vibe.name)}
        </span>
      )}
    </span>
  );
}
