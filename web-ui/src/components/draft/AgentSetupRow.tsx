/** The one `Harness · Model · Mode` row of every composer (page, dialog, subagent, Vibe). */
import type { ReactNode } from "react";
import { ChevronDown, TriangleAlert } from "lucide-react";
import type { ApiInstance } from "@/api";
import type { CliId, Mode, SupportedCli } from "@/api/types";
import { useCliModels } from "@/hooks/useCliModels";
import { useIsMobile } from "@/hooks/useIsMobile";
import { cliDisplayName } from "@/lib/cliNames";
import { deriveModeIcon } from "@/lib/modeIcon";
import { ModeIcon } from "../agent/ModeIcon";
import { ModelLoadError, useFocusAfterRetry } from "../shared/ModelLoadError";
import { rememberModel } from "../shared/ModelPicker";
import { ModePopover } from "./ModePopover";
import type { AgentSetupState } from "./useAgentSetup";

interface ChipSelectProps {
  label: string;
  /** What the closed control shows; the native select lies over it, so the control is only as wide as this. */
  shown: ReactNode;
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
  className: string;
  title?: string | undefined;
  children: ReactNode;
}

function ChipSelect({ label, shown, value, disabled, onChange, className, title, children }: ChipSelectProps) {
  return (
    <span className={"draft-chip-select " + className} title={title}>
      <span className="draft-chip-select__shown" aria-hidden="true">
        {shown}
        <ChevronDown size={12} />
      </span>
      <select aria-label={label} disabled={disabled} value={value} onChange={(e) => onChange(e.target.value)}>
        {children}
      </select>
    </span>
  );
}

interface AgentSetupRowProps {
  api: ApiInstance;
  setup: AgentSetupState;
  modes: Mode[];
  clis: SupportedCli[];
  channel: "json" | "pty";
  disabled?: boolean;
  /** A subagent still running its parent's setup: said on the row, and in the empty Model option. */
  inherited?: boolean;
  /** The values are still a Vibe's "New chats start on" (not the last-used ones): said on the row. */
  fromVibe?: boolean;
  /** Called with the CLI the pick moves to, so the caller can drop its account. */
  onCliChange: (next: string | undefined) => void;
  onNewMode: () => void;
}

export function AgentSetupRow({
  api,
  setup,
  modes,
  clis,
  channel,
  disabled,
  inherited,
  fromVibe,
  onCliChange,
  onNewMode,
}: AgentSetupRowProps) {
  const { cli } = setup;
  const { models, loading, error: modelError, retry } = useCliModels(api, (cli as CliId | undefined) ?? null);
  const phone = useIsMobile();
  const { rowRef, onRetry } = useFocusAfterRetry(loading, modelError, retry);
  const ids = clis.map((c) => c.id as string);
  // A saved CLI the daemon no longer lists stays selectable rather than silently showing another.
  const options = cli && !ids.includes(cli) ? [cli, ...ids] : ids;
  const source = inherited ? "from parent" : fromVibe ? "from this Vibe" : null;
  const model = setup.shownModel;
  // Flagged only against a list that loaded.
  const unlisted = !!model && !loading && !modelError && !models.includes(model);
  const defaultLabel = inherited ? (phone ? "Parent's" : "Parent's model") : phone ? "Default" : "Default model";
  const pickModel = (next: string) => {
    if (cli) rememberModel(cli, next);
    setup.pickModel(next);
  };
  return (
    <div ref={rowRef} className={"draft-row draft-agent-row" + (source ? " draft-agent-row--sourced" : "")}>
      <div className="draft-row__line">
        <span className="draft-row__label">
          Agent
          {source ? <span className="draft-agent-row__note"> {source}</span> : null}
        </span>
        <div className="draft-agent-row__chips" role="group" aria-label="Agent">
          <ChipSelect
            label="Harness"
            className="draft-chip-select--harness"
            shown={
              <>
                <ModeIcon iconKey={deriveModeIcon((cli as CliId | undefined) ?? "", model)} channel={channel} size={14} />
                <span className="draft-chip-select__text">{cli ? cliDisplayName(cli) : "Harness"}</span>
              </>
            }
            disabled={!!disabled || options.length === 0}
            value={cli ?? ""}
            onChange={(next) => {
              onCliChange(next);
              setup.pickHarness(next);
            }}
          >
            {options.map((id) => (
              <option key={id} value={id}>
                {cliDisplayName(id)}
              </option>
            ))}
          </ChipSelect>
          {modelError ? (
            <ModelLoadError reason={modelError} loading={loading} disabled={disabled} compact={phone} onRetry={onRetry} />
          ) : (
            <ChipSelect
              label="Model"
              className="draft-chip-select--model"
              title={unlisted ? `${model} is not in the current list` : model || undefined}
              shown={
                <>
                  {unlisted ? <TriangleAlert size={12} className="draft-chip-select__warn" /> : null}
                  <span className={"draft-chip-select__text" + (model ? "" : " draft-chip-select__text--default")}>
                    {model || defaultLabel}
                  </span>
                </>
              }
              disabled={!!disabled || !cli || loading}
              value={model}
              onChange={pickModel}
            >
              <option value="">{defaultLabel}</option>
              {model && !models.includes(model) ? (
                <option value={model}>{unlisted ? `${model} (not in current list)` : model}</option>
              ) : null}
              {/* The CLI may list a literal "default" id; the empty option already means it. */}
              {models
                .filter((m) => m !== "default")
                .map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
            </ChipSelect>
          )}
          <ModePopover
            modes={modes}
            modeId={setup.modeId}
            channel={channel}
            disabled={disabled ?? false}
            onSelect={(id) => {
              const next = modes.find((m) => m.id === id) ?? null;
              onCliChange(next?.cli ?? cli);
              setup.pickMode(next);
            }}
            onNewMode={onNewMode}
          />
        </div>
      </div>
      {modelError ? (
        <div className="draft-agent-row__fallback" role="status">
          {/* Touch has no tooltip, so the reason is printed. */}
          <div>{modelError}</div>
          {model ? (
            <>
              Will start with {model}.
              {setup.model ? (
                <button type="button" className="draft-agent-row__reset" disabled={disabled} onClick={() => setup.pickModel("")}>
                  Use default
                </button>
              ) : null}
            </>
          ) : inherited ? (
            "Will start with the parent's model."
          ) : (
            `Will start with ${cli ? cliDisplayName(cli) : "the harness"}'s default model.`
          )}
        </div>
      ) : null}
    </div>
  );
}
