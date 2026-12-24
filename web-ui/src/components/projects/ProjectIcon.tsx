import { BookOpen, Box, Code, Film, FlaskConical, Folder, FolderOpen, Globe, Palette, PenTool, Rocket, Smartphone, SquareTerminal } from "lucide-react";
import { useEffect, useState, type ComponentType, type ReactNode } from "react";
import { api } from "@/api";
import type { Project } from "@/api/types";

export const PLACEHOLDER_GLYPHS: Record<string, ComponentType<{ size?: number; "aria-hidden"?: boolean }>> = {
  term: SquareTerminal,
  code: Code,
  globe: Globe,
  phone: Smartphone,
  box: Box,
  rocket: Rocket,
  flask: FlaskConical,
  book: BookOpen,
  pen: PenTool,
  palette: Palette,
  film: Film,
};

/** Object URLs of fetched icons, by project and icon path. The route needs auth, so a bare `src` cannot load it. */
const cache = new Map<string, Promise<string>>();

function useIconUrl(id: string, icon: string | null | undefined): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    setUrl(null);
    if (!icon) return undefined;
    let live = true;
    const key = `${id}|${icon}`;
    let next = cache.get(key);
    if (!next) {
      next = api.getProjectIconBlob(id).then((blob) => URL.createObjectURL(blob));
      cache.set(key, next);
      next.catch(() => cache.delete(key));
    }
    next.then((u) => live && setUrl(u)).catch(() => {});
    return () => {
      live = false;
    };
  }, [id, icon]);
  return url;
}

/** A project's icon: its own image, else the chosen glyph, else `fallback` (a folder). Images only ever in `<img>`. */
export function ProjectIcon({
  project,
  size = 14,
  open,
  fallback,
}: {
  project: Pick<Project, "id" | "name" | "icon" | "iconPlaceholder">;
  size?: number;
  /** The folder fallback shows open. */
  open?: boolean;
  fallback?: ReactNode;
}) {
  const url = useIconUrl(project.id, project.icon);
  if (url) return <img src={url} alt="" width={size} height={size} className="sb-picon" draggable={false} />;
  const Glyph = project.iconPlaceholder ? PLACEHOLDER_GLYPHS[project.iconPlaceholder] : undefined;
  if (Glyph) return <Glyph size={size} aria-hidden />;
  if (fallback !== undefined) return <>{fallback}</>;
  return open ? <FolderOpen size={size} aria-hidden /> : <Folder size={size} aria-hidden />;
}
