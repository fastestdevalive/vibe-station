import type { ReactNode } from "react";
import { Folder, Orbit } from "lucide-react";
import { ProjectIcon } from "@/components/projects/ProjectIcon";
import { WorktreeIcon } from "@/components/shared/WorktreeIcon";
import { placeText, type PlaceLabel } from "@/lib/placeLabel";
import "@/styles/place.css";

const SIZE = 12;

export function PlaceIcon({ place }: { place: PlaceLabel }) {
  if (place.icon === "worktree") return <WorktreeIcon size={SIZE} className="place__icon" />;
  if (place.project) {
    return (
      <span className="place__icon">
        <ProjectIcon project={place.project} size={SIZE} />
      </span>
    );
  }
  const Icon = place.icon === "vibe" ? Orbit : Folder;
  return <Icon size={SIZE} className="place__icon" aria-hidden />;
}

/** `[icon] place /`, the part of a name that is cut first when there is no room. */
export function PlacePrefix({ place }: { place: PlaceLabel }) {
  return (
    <>
      <span className="place">
        <PlaceIcon place={place} />
        <span className="place__text">{placeText(place)}</span>
      </span>
      <span className="place__slash"> / </span>
    </>
  );
}

/** An agent's name, with its place in front when it has one to show. */
export function PlacedName({ place, children }: { place: PlaceLabel | null | undefined; children: ReactNode }) {
  if (!place) return <>{children}</>;
  return (
    <span className="placed-name">
      <PlacePrefix place={place} />
      <span className="placed-name__name">{children}</span>
    </span>
  );
}
