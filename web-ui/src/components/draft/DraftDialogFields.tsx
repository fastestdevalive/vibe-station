/** The "Folder" row (the folder the agent starts in) of the draft composer. */
import { useEffect, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import type { ApiInstance } from "@/api";
import type { FolderBaseKind } from "@/api/types";
import { folderListKey, useFoldersStore } from "@/store/foldersStore";
import { agentsInCheckout, useDashboardAgents, useFolderRows } from "../dashboard/useBaseDashboardData";
import { Select } from "../ui/Select";
import { DraftFieldRow } from "./DraftFieldRow";
import { DRAFT_SELECT_STYLE } from "./draftComposerHelpers";
import { FolderPathPicker } from "./FolderPathPicker";

const ANOTHER = "?";

interface WhereFieldProps {
  api: ApiInstance;
  baseKind: FolderBaseKind;
  baseId: string;
  rootLabel: string;
  /** "" = the checkout root. */
  dir: string;
  onChange: (dir: string) => void;
  /** A path no agent can start in (null when fine); Start stays blocked while set. */
  onError: (error: string | null) => void;
  disabled?: boolean;
  /** Open with the folder list showing. */
  startTyping?: boolean;
}

export function WhereField({ api, baseKind, baseId, rootLabel, dir, onChange, onError, disabled, startTyping }: WhereFieldProps) {
  const folders = useFoldersStore((s) => s.byBase[folderListKey(baseKind, baseId)]);
  const all = useDashboardAgents();
  const rows = useFolderRows(baseKind, baseId, agentsInCheckout(all, baseKind, baseId));
  const [typing, setTyping] = useState(startTyping === true);

  // This row is remounted or removed when the checkout changes or the row hides. A path it refused goes with it,
  // or Start would stay blocked with no message.
  const refused = useRef(false);
  const report = (error: string | null) => {
    refused.current = error !== null;
    onError(error);
  };
  useEffect(
    () => () => {
      if (!refused.current) return;
      onError(null);
      onChange("");
    },
    // `onChange`/`onError` are the parent's state setters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  useEffect(() => {
    if (folders) return;
    const load = baseKind === "project" ? api.listProjectFolders : api.listWorktreeFolders;
    void load
      ?.call(api, baseId)
      .then((list) => useFoldersStore.getState().setFolders(baseKind, baseId, list))
      .catch(() => {});
  }, [api, baseKind, baseId, folders]);

  // A preset folder with no agents yet is not in the list; show it anyway.
  const extra = !typing && dir && !rows.some((f) => f.dir === dir) ? dir : null;
  // Folder values carry their leading slash, so none can collide with the two fixed options.
  const value = typing ? ANOTHER : dir ? `/${dir}` : "";

  return (
    <DraftFieldRow
      label="Folder"
      className="draft-row--folder"
      message={
        typing ? (
          <FolderPathPicker
            api={api}
            baseKind={baseKind}
            baseId={baseId}
            initialDir={dir}
            onChange={onChange}
            onError={report}
            {...(disabled ? { disabled } : {})}
          />
        ) : undefined
      }
    >
      <span className="draft-select">
        <Select
          aria-label="Folder"
          disabled={disabled}
          value={value}
          onChange={(e) => {
            const next = e.target.value;
            if (next === ANOTHER) {
              setTyping(true);
              return;
            }
            setTyping(false);
            report(null);
            onChange(next.slice(1));
          }}
          style={DRAFT_SELECT_STYLE}
        >
          <option value="">{rootLabel}</option>
          {rows.map((f) => (
            <option key={f.dir} value={`/${f.dir}`}>
              /{f.dir}
              {f.count > 0 ? ` · ${f.count} agent${f.count === 1 ? "" : "s"}` : ""}
            </option>
          ))}
          {extra ? <option value={`/${extra}`}>/{extra}</option> : null}
          <option value={ANOTHER}>Choose folder…</option>
        </Select>
        <ChevronDown size={14} aria-hidden className="draft-select__chev" />
      </span>
    </DraftFieldRow>
  );
}
