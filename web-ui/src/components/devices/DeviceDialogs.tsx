/** Follow-up menus and the "Open a link" box of the device tabs. Rendered once, by the route. */
import { useRef, useState, type FormEvent } from "react";
import type { ApiInstance } from "@/api";
import { Dialog } from "@/components/dialogs/Dialog";
import { PointMenu } from "@/components/layout/GroupTabsStrip";
import { useDeviceUiStore } from "@/store/deviceUiStore";
import { openLink } from "./extras";

function LinkDialog({ api, ids }: { api: ApiInstance; ids: string[] }) {
  const [url, setUrl] = useState("");
  const close = () => useDeviceUiStore.setState({ linkIds: null });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!url.trim()) return;
    close();
    void openLink(api, ids, url);
  };
  return (
    <Dialog
      open
      title={ids.length > 1 ? "Open a link on all" : "Open a link on the device"}
      onClose={close}
      footer={
        <>
          <button type="button" onClick={close}>
            Cancel
          </button>
          <button type="submit" form="dv-link" disabled={!url.trim()}>
            Open
          </button>
        </>
      }
    >
      <form id="dv-link" onSubmit={submit}>
        <input
          className="input"
          aria-label="Deep link or URL"
          placeholder="https://… or myapp://…"
          value={url}
          autoFocus
          onChange={(e) => setUrl(e.target.value)}
        />
      </form>
    </Dialog>
  );
}

export function DeviceDialogs({ api }: { api: ApiInstance }) {
  const subMenu = useDeviceUiStore((s) => s.subMenu);
  const linkIds = useDeviceUiStore((s) => s.linkIds);
  const close = useRef(() => useDeviceUiStore.setState({ subMenu: null })).current;
  return (
    <>
      {subMenu ? <PointMenu key={subMenu.label} menu={{ ...subMenu, className: "dv-menu" }} onClose={close} /> : null}
      {linkIds ? <LinkDialog api={api} ids={linkIds} /> : null}
    </>
  );
}
