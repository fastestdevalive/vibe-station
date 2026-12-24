import { Box, BookOpen, Code, Film, FlaskConical, Globe, LayoutGrid, Palette, Pen, Rocket, Smartphone, SquareTerminal, type LucideIcon } from "lucide-react";
import type { Space } from "@/api/types";
import { spaceInitials } from "@/lib/spaceMembership";
import "@/styles/spaces.css";

/** The icons a space can take; the key is what the daemon stores. */
export const SPACE_ICONS: Record<string, LucideIcon> = {
  grid: LayoutGrid,
  term: SquareTerminal,
  code: Code,
  globe: Globe,
  phone: Smartphone,
  box: Box,
  rocket: Rocket,
  flask: FlaskConical,
  book: BookOpen,
  pen: Pen,
  palette: Palette,
  film: Film,
};

/** A space's face: a framed rounded square holding its icon, or its initials. Decorative; the name carries the label. */
export function SpaceIcon({ space, size = 16 }: { space: Pick<Space, "name" | "icon">; size?: number }) {
  const Icon = space.icon ? SPACE_ICONS[space.icon] : undefined;
  return (
    <span className="space-icon" aria-hidden="true" style={{ width: size, height: size }}>
      {Icon ? (
        <Icon size={Math.round(size * 0.65)} />
      ) : (
        <span className="space-icon__initials" style={{ fontSize: Math.max(8, Math.round(size * 0.45)) }}>
          {spaceInitials(space.name)}
        </span>
      )}
    </span>
  );
}
