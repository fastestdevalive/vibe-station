import { useEffect, useState } from "react";
import type { ApiInstance } from "@/api";
import type { CliId, SupportedCli } from "@/api/types";
import { Select } from "@/components/ui/Select";
import { cliDisplayName } from "@/lib/cliNames";
import { ensureLoaded, useModesStore } from "@/store/modesStore";

/** What a Vibe starts new chats with. `""` = none. */
export interface VibeSetup {
  cli: CliId;
  model: string;
  modeId: string;
}

/** Harness, model and optional mode, as set in New Vibe and "New chats start on". */
export function VibeSetupFields({
  api,
  value,
  onChange,
}: {
  api: ApiInstance;
  value: VibeSetup;
  onChange: (next: VibeSetup) => void;
}) {
  const [clis, setClis] = useState<SupportedCli[]>([]);
  const [models, setModels] = useState<{ cli: CliId; list: string[] }>({ cli: value.cli, list: [] });
  const modes = [...useModesStore((s) => s.modes).values()].filter((m) => m.cli === value.cli);

  useEffect(() => {
    void ensureLoaded(api);
    void api.getSupportedClis().then(setClis).catch(() => {});
  }, [api]);

  useEffect(() => {
    let cancelled = false;
    void api
      .listCliModels(value.cli)
      .then((r) => !cancelled && setModels({ cli: value.cli, list: r.models }))
      .catch(() => !cancelled && setModels({ cli: value.cli, list: [] }));
    return () => {
      cancelled = true;
    };
  }, [api, value.cli]);

  const list = models.cli === value.cli ? models.list : [];
  // A saved model the CLI no longer lists stays selectable, so saving does not drop it.
  const options = value.model && !list.includes(value.model) ? [value.model, ...list] : list;
  const cliIds = clis.length ? clis.map((c) => c.id as CliId) : [value.cli];

  return (
    <>
      <label className="vibe-field">
        <span>Harness</span>
        <Select value={value.cli} onChange={(e) => onChange({ cli: e.target.value as CliId, model: "", modeId: "" })}>
          {cliIds.map((id) => (
            <option key={id} value={id}>
              {cliDisplayName(id)}
            </option>
          ))}
        </Select>
      </label>
      <label className="vibe-field">
        <span>Model</span>
        <Select value={value.model} disabled={!options.length} onChange={(e) => onChange({ ...value, model: e.target.value })}>
          <option value="">{value.cli === "cursor" ? "Cursor default" : "Default"}</option>
          {options.map((m) => (
            <option key={m} value={m}>
              {m}
            </option>
          ))}
        </Select>
      </label>
      <label className="vibe-field">
        <span>
          Mode <span className="vibe-muted">optional</span>
        </span>
        <Select
          value={value.modeId}
          onChange={(e) => {
            const mode = modes.find((m) => m.id === e.target.value);
            onChange({ ...value, modeId: e.target.value, model: mode?.model ?? value.model });
          }}
        >
          <option value="">No mode</option>
          {modes.map((m) => (
            <option key={m.id} value={m.id}>
              {m.model ? `${m.name} · ${m.model}` : m.name}
            </option>
          ))}
        </Select>
      </label>
    </>
  );
}
