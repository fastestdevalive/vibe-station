/** Path input plus a browsable list of a checkout's folders, for the draft's "Folder" row. */
import { useEffect, useId, useState } from "react";
import { CornerLeftUp, Folder } from "lucide-react";
import type { ApiInstance } from "@/api";
import type { FolderBaseKind, TreeEntry } from "@/api/types";
import { ApiError } from "@/api/errors";
import { useIsTouch } from "@/hooks/useIsTouch";
import { matchingEntries } from "../dialogs/folderChooserModel";
import { useCompletionKeys } from "../dialogs/useCompletionKeys";
import { Input } from "../ui/Input";
import { DRAFT_FIELD_STYLE } from "./draftComposerHelpers";

const CHECK_DELAY_MS = 300;

/** A typed path as the daemon stores it: no leading or trailing slashes. */
function normalizeDir(raw: string): string {
  return raw.trim().replace(/^\/+|\/+$/g, "");
}

function parentOf(path: string): string {
  return path.slice(0, Math.max(0, path.lastIndexOf("/")));
}

/** The shown form of a folder, open for typing a child: `/a/b/`, or `/` for the root. */
function opened(path: string): string {
  return path ? `/${path}/` : "/";
}

/** Why the path can never be a folder of the checkout, or null. */
function pathProblem(path: string): string | null {
  const bad = path.split("/").some((part) => part === "." || part === ".." || part.toLowerCase() === ".git");
  return bad ? "Pick a folder inside the checkout." : null;
}

interface Listing {
  of: string;
  entries: TreeEntry[];
  /** The listing could not be fetched (not the same as an empty or missing folder). */
  failed: boolean;
}

/** The entries of one folder of the checkout; `dir` null asks for nothing. */
function useListing(api: ApiInstance, baseKind: FolderBaseKind, baseId: string, dir: string | null): Listing | null {
  const [listing, setListing] = useState<Listing | null>(null);
  useEffect(() => {
    if (dir === null || pathProblem(dir)) return;
    let cancelled = false;
    api.tree(baseId, dir, baseKind).then(
      (entries) => !cancelled && setListing({ of: dir, entries, failed: false }),
      (e: unknown) => {
        // A 4xx below the root means there is no such folder, which the note about a new folder covers.
        const absent = dir !== "" && e instanceof ApiError && e.status < 500;
        if (!cancelled) setListing({ of: dir, entries: [], failed: !absent });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [api, baseId, baseKind, dir]);
  return listing;
}

interface FolderPathPickerProps {
  api: ApiInstance;
  baseKind: FolderBaseKind;
  baseId: string;
  /** "" = the checkout root. */
  initialDir: string;
  onChange: (dir: string) => void;
  /** Set only for a path no agent can start in; a missing folder is created by Start. */
  onError: (error: string | null) => void;
  disabled?: boolean;
}

export function FolderPathPicker({ api, baseKind, baseId, initialDir, onChange, onError, disabled }: FolderPathPickerProps) {
  const [text, setText] = useState(() => (initialDir ? opened(initialDir) : ""));
  const [missing, setMissing] = useState<string | null>(null);
  const isTouch = useIsTouch();
  const listId = useId();

  const path = normalizeDir(text);
  // A trailing slash opens the folder itself; otherwise its siblings are listed, filtered by the last name.
  const parent = text.trim().endsWith("/") ? path : parentOf(path);
  const problem = pathProblem(path);
  const listing = useListing(api, baseKind, baseId, parent);
  // With a trailing slash the list shown is the path's own, so ask the folder above whether the path is a file.
  const above = useListing(api, baseKind, baseId, parentOf(path) === parent ? null : parentOf(path));
  const isFile = [listing, above].some(
    (l) => l?.of === parentOf(path) && l.entries.some((e) => e.type === "file" && e.path === path),
  );
  const error = problem ?? (path && isFile ? `/${path} is a file.` : null);

  useEffect(() => {
    onChange(path);
    // `onChange`/`onError` are the parent's state setters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path]);

  useEffect(() => {
    onError(error);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [error]);

  // Ask for the folder itself: listings leave out ignored folders, so absence from one proves nothing.
  useEffect(() => {
    setMissing(null);
    if (!path || problem) return;
    let cancelled = false;
    const t = setTimeout(() => {
      api.tree(baseId, path, baseKind).catch((e: unknown) => {
        if (!cancelled && e instanceof ApiError && e.status < 500) setMissing(path);
      });
    }, CHECK_DELAY_MS);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [api, baseId, baseKind, path, problem]);

  const folders = listing?.of === parent ? listing.entries.filter((e) => e.type === "dir") : [];
  const shown = matchingEntries(folders, text.trim());

  const keys = useCompletionKeys({
    entries: shown,
    ghostEntry: null,
    ...(disabled ? { disabled } : {}),
    onAccept: (entry) => open(entry.path),
    onEnter: (active, e) => {
      if (!active) return;
      e.preventDefault();
      open(active.path);
    },
  });

  function open(next: string) {
    setText(opened(next));
    keys.resetHighlight();
  }

  const optionId = (index: number) => `${listId}-${index}`;
  const activeId = keys.active ? optionId(keys.activeIndex) : undefined;
  useEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView?.({ block: "nearest" });
  }, [activeId]);

  return (
    <div className="draft-folder">
      <Input
        role="combobox"
        aria-label="Folder path"
        aria-expanded={shown.length > 0}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={activeId}
        aria-invalid={error !== null || undefined}
        placeholder="Type or pick a folder"
        autoComplete="off"
        autoCapitalize="off"
        spellCheck={false}
        // On touch the keyboard would cover the list.
        autoFocus={!isTouch}
        disabled={disabled}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          keys.resetHighlight();
        }}
        onKeyDown={keys.onKeyDown}
        style={DRAFT_FIELD_STYLE}
      />
      {parent || shown.length > 0 ? (
        <div className="draft-folder__list">
          {parent ? (
            <button
              type="button"
              className="draft-folder__item draft-folder__item--up"
              disabled={disabled}
              onClick={() => open(parentOf(parent))}
            >
              <CornerLeftUp size={14} aria-hidden />
              <span className="draft-folder__name">Up to {opened(parentOf(parent))}</span>
            </button>
          ) : null}
          <div id={listId} role="listbox" aria-label="Folders">
            {shown.map((entry, i) => (
              <button
                key={entry.path}
                id={optionId(i)}
                type="button"
                role="option"
                aria-selected={i === keys.activeIndex}
                tabIndex={-1}
                className="draft-folder__item"
                disabled={disabled}
                onClick={() => open(entry.path)}
              >
                <Folder size={14} aria-hidden />
                <span className="draft-folder__name">{entry.name}</span>
              </button>
            ))}
          </div>
        </div>
      ) : null}
      {listing?.of === parent && listing.failed ? (
        <div className="draft-folder__note" role="status">
          Couldn&apos;t load the folders here. You can still type a path.
        </div>
      ) : null}
      {error ? (
        <div className="field-error" role="alert">
          {error}
        </div>
      ) : missing !== null && missing === path ? (
        <div className="draft-folder__note" role="status">
          New folder: /{path} is created when you start.
        </div>
      ) : null}
    </div>
  );
}
