import { useState, type ReactNode } from "react";
import { Wrench } from "lucide-react";
import type { ApiInstance } from "@/api";
import type { ToolingNotice } from "@/api/types";
import { Dialog } from "@/components/dialogs/Dialog";
import { openExternal } from "@/lib/openExternal";
import { showToast } from "@/lib/toast";
import { refreshDevices } from "@/store/devicesStore";

const ADB_GUIDE = "https://developer.android.com/tools/releases/platform-tools";
const XCODE = "https://apps.apple.com/app/xcode/id497799835";

function Notice({ title, body, children }: { title: string; body: string; children?: ReactNode }) {
  return (
    <div className="dv-need">
      <Wrench size={14} aria-hidden />
      <div>
        <b>{title}</b>
        <span>{body}</span>
        {children ? <div className="dv-need__actions">{children}</div> : null}
      </div>
    </div>
  );
}

/** A platform whose tools are missing; the other platform keeps listing. */
export function DeviceNotices({ api, notices }: { api: ApiInstance; notices: ToolingNotice[] }) {
  const [pathOpen, setPathOpen] = useState(false);
  return (
    <>
      {notices.map((n) =>
        n.kind === "missing_adb" ? (
          <Notice key={n.kind} title="Android tools not found" body="Emulators and Android phones need adb, from Android platform-tools.">
            <button type="button" className="btn btn--secondary dv-btn" onClick={() => openExternal(ADB_GUIDE)}>
              Install guide
            </button>
            <button type="button" className="btn dv-btn dv-btn--ghost" onClick={() => setPathOpen(true)}>
              Set path…
            </button>
          </Notice>
        ) : n.kind === "missing_xcode" ? (
          <Notice key={n.kind} title="Xcode not found" body="Simulators and iPhones need Xcode, from the App Store. Android works without it.">
            <button type="button" className="btn btn--secondary dv-btn" onClick={() => openExternal(XCODE)}>
              Get Xcode
            </button>
          </Notice>
        ) : (
          <Notice key={n.kind} title="idb_companion not found" body={n.detail} />
        ),
      )}
      {pathOpen ? <AdbPathDialog api={api} onClose={() => setPathOpen(false)} /> : null}
    </>
  );
}

function AdbPathDialog({ api, onClose }: { api: ApiInstance; onClose: () => void }) {
  const [path, setPath] = useState("");
  const [error, setError] = useState("");
  const save = async () => {
    try {
      await api.putDeviceSettings({ adbPath: path.trim() });
      showToast("Saved the adb path for this machine.");
      onClose();
      void refreshDevices(api);
    } catch {
      setError("That is not an adb binary on this machine.");
    }
  };
  return (
    <Dialog
      open
      title="Set the adb path"
      onClose={onClose}
      footer={
        <div className="dialog-actions">
          <button type="button" className="btn btn--secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn btn--primary" disabled={!path.trim()} onClick={() => void save()}>
            Save
          </button>
        </div>
      }
    >
      <p>Pick the adb binary. vibe-station remembers it for this machine.</p>
      <input
        className="input"
        aria-label="Path to adb"
        placeholder="/path/to/platform-tools/adb"
        value={path}
        onChange={(e) => setPath(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && path.trim()) void save();
        }}
      />
      {error ? <p role="alert">{error}</p> : null}
    </Dialog>
  );
}
