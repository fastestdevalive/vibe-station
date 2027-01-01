import { FileEdit, Folder, FolderGit2, GitBranch, GitMerge, Plus, SquareTerminal } from "lucide-react";
import type { ApiInstance } from "@/api";
import type { Vibe } from "@/api/types";
import { PrChip } from "@/components/layout/PrChip";
import { VibeAvatar } from "@/components/vibes/VibeAvatar";
import type { BaseRef } from "@/lib/baseLayout";
import { navigateTo, pathForBase } from "@/lib/baseRoutes";
import { openNewAgentDraft } from "@/lib/projectDraft";
import type { FocusLitState } from "../camera/focus";
import { frame } from "../mapNavigation";
import { statusMeta } from "../model/placeMeta";
import type { MapLayout, MapGroup, MapPlace, MapScope } from "../model/types";
import { cutDir, lastDir } from "../layout/geometry";


interface MapLabelsProps {
  api: ApiInstance;
  currentBase: BaseRef;
  scopeKind: MapScope["kind"];
  layout: MapLayout;
  placesById: Map<string, MapPlace>;
  directCountByPlace: Map<string, number>;
  noGitByProject: Map<string, boolean>;
  focusLit?: FocusLitState;
  vibe?: Pick<Vibe, "id" | "name" | "icon">;
  vibeColor?: string;
}

export function MapLabels({
  api,
  currentBase,
  scopeKind,
  layout,
  placesById,
  directCountByPlace,
  noGitByProject,
  focusLit,
  vibe,
  vibeColor,
}: MapLabelsProps) {
  const openPlace = (dest: BaseRef) => {
    frame(currentBase, dest);
    navigateTo(pathForBase(dest));
  };
  return (
    <>
      {layout.directPlates.map((plate, i) => (
        <div
          key={`dp:${i}`}
          className="map-plat"
          style={{
            left: plate.x,
            top: plate.y,
            width: plate.w,
            height: plate.h,
          }}
        />
      ))}

      {layout.mainLabels.map((ml, i) => (
        <div
          key={`ml:${i}`}
          className="map-mainlb"
          style={{ left: ml.x, top: ml.y }}
        >
          <b>{ml.text}</b>
          {!ml.below ? <span>older commits</span> : null}
        </div>
      ))}

      {layout.vibeHead ? (
        <div
          className="map-vhead"
          style={{
            left: layout.vibeHead.x,
            top: layout.vibeHead.y,
            ...(vibeColor ? { ["--vc" as string]: vibeColor } : {}),
          }}
        >
          <VibeAvatar vibe={vibe ?? { name: layout.vibeHead.name, icon: "" }} size={64} />
          <b>{layout.vibeHead.name}</b>
        </div>
      ) : null}

      {layout.lineHeaders?.map((lh) => (
        <div key={`lh:${lh.projectId}`} className="map-linehd" style={{ left: lh.x, top: lh.y }}>
          <FolderGit2 size={14} aria-hidden />
          <b>{lh.name}</b>
          <span>{`${lh.agentCount} agent${lh.agentCount === 1 ? "" : "s"} here`}</span>
          <button
            type="button"
            className="btn map-linehd__btn"
            onClick={() => openPlace({ kind: "project", id: lh.projectId, dir: "" })}
          >
            Project map
          </button>
        </div>
      ))}

      {layout.folds.map((f) => {
        const isOn = !!focusLit?.focused && focusLit.litFoldKeys.has(f.key);
        const isDm =
          !!focusLit?.focused &&
          !isOn &&
          !(focusLit.focusPlaceId === f.placeId && !focusLit.focusDir && !focusLit.directOn);
        const place = placesById.get(f.placeId);
        const dest: BaseRef | null = place
          ? place.kind === "worktree"
            ? { kind: "worktree", id: place.id, dir: f.dir }
            : place.kind === "main"
              ? { kind: "project", id: place.projectId, dir: f.dir }
              : null
          : null;
        return (
          <div key={`fold:${f.key}`} style={{ display: "contents" }}>
            <div
              className={`map-fold${f.isOutside ? " is-out" : ""}${isOn ? " is-on" : ""}${isDm ? " is-dimmed" : ""}`}
              data-foldbox={f.key}
              // Grows with the label scale, so a wrapped name stays inside.
              style={{ left: f.x, top: f.y, width: f.w, height: `calc(${f.h}px + 44px * (var(--k) - 1))` }}
            />
            <button
              type="button"
              className={`map-label map-folder-label${f.isOutside ? " is-out" : ""}${isOn ? " is-on" : ""}${isDm ? " is-dimmed" : ""}`}
              data-fold={f.key}
              style={{ left: f.labelX, top: f.labelY, maxWidth: f.labelMaxW }}
              aria-label={`Folder /${f.dir}`}
              title={`/${f.dir}`}
              onClick={() => dest && openPlace(dest)}
            >
              <span className="map-label__plate">
                <Folder size={13} aria-hidden />
                <b>
                  <span className="map-folder-label__lg">{cutDir(f.dir)}</span>
                  <span className="map-folder-label__shr">{lastDir(f.dir)}</span>
                </b>
              </span>
            </button>
          </div>
        );
      })}

      {layout.groups.map((g) => (
        <div
          key={`grp:${g.groupId}`}
          className={`map-outb${g.kind === "done" ? " is-gone" : ""}`}
          style={{ left: g.x, top: g.y, width: g.w, height: g.h }}
        >
          <span className="map-outb__hd">
            {g.kind === "vibe" ? (
              <VibeAvatar vibe={{ name: g.name, icon: (placesById.get(g.groupId) as MapGroup | undefined)?.icon ?? "" }} size={16} />
            ) : g.kind === "done" ? (
              <GitMerge size={13} aria-hidden />
            ) : (
              <FolderGit2 size={13} aria-hidden />
            )}
            <b>{g.name}</b>
            {g.kind === "vibe" ? (
              <span className="map-outb__sub">Vibe</span>
            ) : g.kind === "project" ? (
              <span className="map-outb__sub">{scopeKind === "vibe" ? "project" : "other project"}</span>
            ) : null}
          </span>
        </div>
      ))}

      {layout.labels.map((l) => {
        const place = placesById.get(l.placeId);
        if (!place) return null;
        const basePlace = place.baseId ? placesById.get(place.baseId) : undefined;
        let meta = statusMeta(place, basePlace);
        if (place.kind === "main") {
          const directCount = directCountByPlace.get(place.id) ?? 0;
          const noGit = noGitByProject.get(place.projectId) ?? false;
          const mainText = directCount > 0 ? `${directCount} direct agent${directCount === 1 ? "" : "s"}` : "project folder";
          meta = noGit ? `${mainText}, no git` : mainText;
        }
        const isDm = !!focusLit?.focused && !focusLit.litPlaceIds.has(l.placeId);
        const isDirectOn = l.kind === "main" && !!focusLit?.directOn;
        const dest: BaseRef | null =
          place.kind === "worktree"
            ? { kind: "worktree", id: place.id, dir: "" }
            : place.kind === "main"
              ? { kind: "project", id: place.projectId, dir: "" }
              : null;
        return (
          <button
            key={`lbl:${l.placeId}`}
            type="button"
            className={`map-label${l.kind === "main" ? " on-plate" : ""}${isDirectOn ? " is-on" : ""}${l.finished ? " is-finished" : ""}${isDm ? " is-dimmed" : ""}`}
            data-place={l.placeId}
            style={{ left: l.x, top: l.y, width: l.w }}
            aria-label={[
              `${l.kind === "main" ? "Project folder" : "Branch"} ${place.name}`,
              place.pr ? `${place.pr.state} PR #${place.pr.number}` : "",
              meta,
              place.terminals > 0 ? `${place.terminals} terminal${place.terminals === 1 ? "" : "s"}` : "",
              place.drafts > 0 ? `${place.drafts} draft${place.drafts === 1 ? "" : "s"}` : "",
            ]
              .filter(Boolean)
              .join(", ")}
            onClick={() => dest && openPlace(dest)}
          >
            <span className="map-label__plate">
              {l.kind === "main" ? <FolderGit2 size={13} aria-hidden /> : <GitBranch size={13} aria-hidden />}
              <b>{place.name}</b>
              <PrChip pr={place.pr} className="map-pr" />
              {place.terminals > 0 ? (
                <span className="map-tmc" title={`${place.terminals} terminal${place.terminals === 1 ? "" : "s"}`}>
                  <SquareTerminal size={11} aria-hidden />
                  {place.terminals}
                </span>
              ) : null}
              {place.drafts > 0 ? (
                <span className="map-tmc" title={`${place.drafts} draft${place.drafts === 1 ? "" : "s"}`}>
                  <FileEdit size={11} aria-hidden />
                  {place.drafts}
                </span>
              ) : null}
              {meta ? <span className="map-label__status">{meta}</span> : null}
            </span>
          </button>
        );
      })}

      {layout.addButtons.map((btn) => {
        const place = placesById.get(btn.placeId);
        const isDm = !!focusLit?.focused && focusLit.focusPlaceId !== btn.placeId;
        return (
          <button
            key={`add:${btn.placeId}`}
            type="button"
            className={`map-stop map-stop--ghost${isDm ? " is-dimmed" : ""}`}
            data-add={btn.placeId}
            style={{ left: btn.x, top: btn.y, ["--nw" as string]: "120px" }}
            aria-label={`Add an agent to ${btn.name}`}
            onClick={() => {
              if (!place) return;
              void openNewAgentDraft(api, {
                base:
                  place.kind === "worktree"
                    ? { kind: "worktree", id: place.id, dir: "" }
                    : { kind: "project", id: place.projectId, dir: "" },
              });
            }}
          >
            <span className="map-stop__tile">
              <Plus size={16} aria-hidden />
            </span>
            <span className="map-stop__lab">
              <span className="map-stop__nm">Add agent</span>
            </span>
          </button>
        );
      })}
    </>
  );
}
