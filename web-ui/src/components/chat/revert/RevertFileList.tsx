import { useEffect, useMemo, useRef, useState } from "react";
import type { RevertDiff, RevertFile } from "@/api/types";
import { DiffView } from "@/components/preview/DiffView";
import { diffPatch, overwrites, rowWords, totals, type RevertMode } from "./revertModel";
import type { RevertDialogState, RevertFlow } from "./useRevertFlow";

const fileName = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const folderName = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));

function Counts({ additions, deletions }: { additions: number; deletions: number }) {
  if (!additions && !deletions) return null;
  return (
    <span className="revert-counts">
      <span className="revert-counts__add">+{additions}</span>
      <span className="revert-counts__del">−{deletions}</span>
    </span>
  );
}

/** The diff of an opened row, loaded when it opens. */
function RowDiff({ path, load }: { path: string; load: () => Promise<RevertDiff> }) {
  const [diff, setDiff] = useState<RevertDiff | "failed">();
  // Loaded once per opening; the list is re-keyed when the plan changes.
  const first = useRef(load);
  useEffect(() => {
    let live = true;
    first.current().then(
      (d) => live && setDiff(d),
      () => live && setDiff("failed"),
    );
    return () => {
      live = false;
    };
  }, []);
  // Once per loaded diff: it is slow on a large rewrite.
  const patch = useMemo(
    () =>
      diff && diff !== "failed" && !diff.omitted
        ? diffPatch(path, diff.oldText ?? "", diff.newText ?? "")
        : undefined,
    [diff, path],
  );
  if (!diff) return <p className="revert-diff__note">Loading…</p>;
  if (diff === "failed") return <p className="revert-diff__note">Couldn't load the diff.</p>;
  if (patch === undefined) return <p className="revert-diff__note">No preview</p>;
  return (
    <div className="revert-diff">
      {/* Hunk headers show where unchanged lines were left out. */}
      <DiffView diffText={patch} filePath={path} />
    </div>
  );
}

function FileRow(props: {
  mode: RevertMode;
  file: RevertFile;
  ticked: boolean;
  onToggle: () => void;
  open: boolean;
  onOpen: () => void;
  load: () => Promise<RevertDiff>;
}) {
  const { mode, file, ticked, open } = props;
  const ref = useRef<HTMLDivElement>(null);
  // An opened row moves to the top of the list, so its diff is in view.
  useEffect(() => {
    const row = ref.current;
    const list = row?.parentElement;
    if (open && row && list) list.scrollTop += row.getBoundingClientRect().top - list.getBoundingClientRect().top;
  }, [open]);
  const name = file.oldPath ? `${fileName(file.oldPath)} → ${fileName(file.path)}` : fileName(file.path);
  return (
    <div className="revert-row" ref={ref}>
      <div className="revert-row__head">
        <label className="revert-row__tick">
          <input
            type="checkbox"
            checked={ticked}
            onChange={props.onToggle}
            aria-label={`${mode === "revert" ? "Revert" : "Restore"} ${file.path}`}
          />
        </label>
        <button type="button" className="revert-row__open" aria-expanded={open} onClick={props.onOpen}>
          <span className="revert-row__title">
            <span className="revert-row__name">{name}</span>
            <span className="revert-row__folder">{folderName(file.path)}</span>
            {file.binary ? <span className="revert-counts">Binary</span> : <Counts {...file} />}
          </span>
          <span className={`revert-row__words${overwrites(file) ? " revert-row__words--warn" : ""}`}>
            {rowWords(mode, file, ticked)}
          </span>
        </button>
      </div>
      {open ? <RowDiff path={file.path} load={props.load} /> : null}
    </div>
  );
}

/** The "Revert file changes" box and the files under it, at one fixed height. */
export function RevertFileList({
  dialog,
  flow,
  checkboxLabel,
}: {
  dialog: RevertDialogState;
  flow: RevertFlow;
  checkboxLabel: string;
}) {
  const [openPath, setOpenPath] = useState<string>();
  const { preview, ticks, filesOn, mode, refreshed } = dialog;
  if (!preview) return <div className="revert-list revert-list--empty">Checking files…</div>;
  const { files } = preview;
  if (files.length === 0) return <div className="revert-dialog__line">This agent changed no files</div>;

  const safe = files.filter((f) => !overwrites(f));
  const allOn = safe.length > 0 && safe.every((f) => ticks.has(f.path));
  const someOn = !allOn && safe.some((f) => ticks.has(f.path));
  const sum = totals(files, ticks);
  return (
    <>
      <label className="revert-dialog__check">
        <input type="checkbox" checked={filesOn} onChange={(e) => flow.setFilesOn(e.target.checked)} />
        {checkboxLabel}
      </label>
      <fieldset className="revert-list" disabled={!filesOn}>
        <div className="revert-list__header">
          <label className="revert-dialog__check">
            <input
              type="checkbox"
              aria-label="All files"
              checked={allOn}
              ref={(el) => {
                if (el) el.indeterminate = someOn;
              }}
              onChange={(e) => flow.toggleAll(e.target.checked)}
            />
            {filesOn ? `${sum.count} of ${files.length} files` : "Files stay as they are"}
          </label>
          {filesOn ? <Counts {...sum} /> : null}
        </div>
        <div className="revert-list__rows">
          {files.map((file) => (
            <FileRow
              key={`${refreshed}:${file.path}`}
              mode={mode}
              file={file}
              ticked={ticks.has(file.path)}
              onToggle={() => flow.toggle(file.path)}
              open={openPath === file.path}
              onOpen={() => setOpenPath((p) => (p === file.path ? undefined : file.path))}
              load={() => flow.loadDiff(file.path)}
            />
          ))}
        </div>
      </fieldset>
    </>
  );
}
