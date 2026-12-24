import { useEffect, useId, useState, type FormEvent } from "react";
import { Pin } from "lucide-react";
import { useNavigate } from "react-router-dom";
import type { ApiInstance } from "@/api";
import type { Vibe } from "@/api/types";
import { Dialog } from "@/components/dialogs/Dialog";
import { PermissionChip } from "@/components/permissions/PermissionChip";
import { inheritOptionProps } from "@/components/permissions/permissionLabels";
import { useGlobalPermissionDefault } from "@/components/permissions/useGlobalPermissionDefault";
import { Input } from "@/components/ui/Input";
import { showToast } from "@/lib/toast";
import { useVibesStore } from "@/store/vibesStore";
import { BotPickerDialog } from "./BotPicker";
import { DeleteVibeDialog } from "./DeleteVibeDialog";
import { attempt } from "./TextEditor";
import { VibeAvatar } from "./VibeAvatar";
import { VibeMenu } from "./VibeMenu";
import { tildePath } from "./vibeModel";

function RenameDialog({ vibe, onClose, onRename }: { vibe: Vibe; onClose: () => void; onRename: (name: string) => void }) {
  const formId = useId();
  const [name, setName] = useState(vibe.name);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (name.trim()) onRename(name.trim());
  };
  return (
    <Dialog
      open
      title="Rename Vibe"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" form={formId} className="btn btn--primary" disabled={!name.trim()}>
            Rename
          </button>
        </>
      }
    >
      <form id={formId} className="vibe-form" onSubmit={submit}>
        <label className="vibe-field">
          <span>Name</span>
          <Input data-autofocus value={name} autoComplete="off" onFocus={(e) => e.target.select()} onChange={(e) => setName(e.target.value)} />
        </label>
        <p className="vibe-note">Its folder stays {tildePath(vibe.folder)}.</p>
      </form>
    </Dialog>
  );
}

/** Avatar, name, permission for its chats, Pin and ⋯. */
export function VibeHeader({ api, vibe, chatCount, waiting }: { api: ApiInstance; vibe: Vibe; chatCount: number; waiting: number }) {
  const navigate = useNavigate();
  const [dialog, setDialog] = useState<"rename" | "look" | "delete" | null>(null);
  const global = useGlobalPermissionDefault(api);
  const choice = vibe.permissionChoice ?? "inherit";
  const pinned = !!vibe.pinnedAt;
  useEffect(() => setDialog(null), [vibe.id]);
  const close = () => setDialog(null);

  const patch = async (body: { name?: string; icon?: string }) => {
    const ok = await attempt(async () => {
      useVibesStore.getState().upsertVibe(await api.patchVibe(vibe.id, body));
    }, "Couldn't change the Vibe.");
    if (ok) close();
  };
  const togglePin = () =>
    void attempt(() => api.pinVibe(vibe.id, !pinned), "Couldn't pin the Vibe.").then((ok) => {
      if (ok) showToast(pinned ? `${vibe.name} is unpinned.` : `${vibe.name} is pinned: it comes first on the rail and in the sidebar.`);
    });

  return (
    <header className="vibe-head">
      <button type="button" className="vibe-head__avatar" aria-label="Change icon" title={`Change ${vibe.name}'s look`} onClick={() => setDialog("look")}>
        <VibeAvatar vibe={vibe} size={44} />
      </button>
      <div className="vibe-head__title">
        <h2>
          <button type="button" className="vibe-head__name" title="Rename" onClick={() => setDialog("rename")}>
            {vibe.name}
          </button>
        </h2>
        <div className="vibe-meta">
          {waiting ? (
            <>
              <span className="vibe-head__waiting">
                {waiting} {waiting === 1 ? "needs" : "need"} you
              </span>
              {" · "}
            </>
          ) : null}
          {chatCount} {chatCount === 1 ? "chat" : "chats"} · <span className="vibe-head__path" title={vibe.folder}>
            {tildePath(vibe.folder)}
          </span>
        </div>
      </div>
      <div className="vibe-head__actions">
        <PermissionChip
          effectiveLevel={choice === "inherit" ? global.level : choice}
          permissionChoice={choice}
          {...inheritOptionProps(undefined, global.level)}
          onSelectChoice={async (c) => {
            await api.patchVibePermissions(vibe.id, c);
          }}
        />
        <button
          type="button"
          className={`icon-btn${pinned ? " icon-btn--active" : ""}`}
          aria-label={pinned ? "Unpin" : "Pin"}
          aria-pressed={pinned}
          title={pinned ? "Unpin" : "Pin: first on the rail and in the sidebar"}
          onClick={togglePin}
        >
          <Pin size={14} aria-hidden="true" />
        </button>
        <VibeMenu label={`More for ${vibe.name}`}>
          {(done) => (
            <>
              {(
                [
                  ["Rename…", () => setDialog("rename")],
                  ["Change look…", () => setDialog("look")],
                  [pinned ? "Unpin" : "Pin", togglePin],
                ] as const
              ).map(([label, run]) => (
                <button
                  key={label}
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    done();
                    run();
                  }}
                >
                  {label}
                </button>
              ))}
              <button
                type="button"
                role="menuitem"
                className="menu-pop__item--danger"
                onClick={() => {
                  done();
                  setDialog("delete");
                }}
              >
                Delete Vibe…
              </button>
            </>
          )}
        </VibeMenu>
      </div>
      {dialog === "rename" ? <RenameDialog vibe={vibe} onClose={close} onRename={(name) => void patch({ name })} /> : null}
      {dialog === "look" ? <BotPickerDialog name={vibe.name} icon={vibe.icon} onClose={close} onUse={(icon) => void patch({ icon })} /> : null}
      {dialog === "delete" ? <DeleteVibeDialog api={api} vibe={vibe} onClose={close} onDeleted={() => navigate("/vibes")} /> : null}
    </header>
  );
}
