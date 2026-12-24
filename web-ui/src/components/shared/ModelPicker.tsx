import type { ApiInstance } from "@/api";
import type { CliId } from "@/api/types";
import { Select } from "@/components/ui/Select";
import { useCliModels } from "@/hooks/useCliModels";
import { cliDisplayName } from "@/lib/cliNames";
import { ModelLoadError, useFocusAfterRetry } from "./ModelLoadError";

export interface ModelPickerProps {
  api: ApiInstance;
  cli: CliId | null;
  value: string | undefined;
  onChange: (model: string | undefined) => void;
}

/** What the user last picked for a CLI: the mode dialogs start from it. */
export function rememberModel(cli: string, model: string) {
  try {
    if (model) localStorage.setItem(`vst-last-model-${cli}`, model);
  } catch { /* ignore */ }
}

export function ModelPicker({ api, cli, value, onChange }: ModelPickerProps) {
  const { models, loading, error: fetchError, retry } = useCliModels(api, cli);
  const { rowRef, onRetry } = useFocusAfterRetry(loading, fetchError, retry);

  function persistAndNotify(nextRaw: string) {
    if (!cli) return;
    const trimmed = nextRaw.trim();
    rememberModel(cli, trimmed);
    onChange(trimmed ? trimmed : undefined);
  }

  if (!cli) {
    return (
      <Select disabled aria-label="Model">
        <option value="">(default)</option>
      </Select>
    );
  }

  if (fetchError) {
    return (
      <div className="model-picker-error" ref={rowRef}>
        <ModelLoadError reason={fetchError} loading={loading} onRetry={onRetry} />
        <div className="model-picker-error__note">{fetchError}</div>
        <div className="model-picker-error__note">
          {value ? (
            <>
              This mode will use {value}.
              <button type="button" className="model-picker-error__reset" onClick={() => persistAndNotify("")}>
                Use default
              </button>
            </>
          ) : (
            `This mode will use ${cliDisplayName(cli)}'s default model.`
          )}
        </div>
      </div>
    );
  }

  const selectValue = value ?? "";
  // If the saved value isn't in the fetched list, include it as an option so
  // the select doesn't silently fall back to "(default)" while state still
  // holds the old value — makes the mismatch visible to the user.
  // While the list loads the value is shown as it is, not flagged as missing.
  const valueInList = !selectValue || models.includes(selectValue);

  return (
    <Select
      disabled={loading}
      aria-label="Model"
      value={selectValue}
      onChange={(e) => persistAndNotify(e.target.value)}
    >
      <option value="">(default)</option>
      {!valueInList && (
        <option value={selectValue}>{loading ? selectValue : `${selectValue} (not in current list)`}</option>
      )}
      {/* The CLI may list a literal "default" id; "(default)" above already means it. */}
      {models.filter((m) => m !== "default").map((m) => (
        <option key={m} value={m}>{m}</option>
      ))}
    </Select>
  );
}
