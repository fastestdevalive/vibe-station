import { spaceInitials } from "@/lib/spaceMembership";
import { SPACE_ICONS } from "./SpaceIcon";

/** Name and icon of a space, shared by Save, New and Rename. `icon` "" = initials. */
export function SpaceFields({
  name,
  icon,
  onName,
  onIcon,
  onSubmit,
}: {
  name: string;
  icon: string;
  onName: (name: string) => void;
  onIcon: (icon: string) => void;
  onSubmit: () => void;
}) {
  return (
    <>
      <label className="space-field">
        <span className="field-label">Name</span>
        <input
          className="input"
          data-autofocus
          autoComplete="off"
          value={name}
          onChange={(e) => onName(e.target.value)}
          onFocus={(e) => e.target.select()}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              onSubmit();
            }
          }}
        />
      </label>
      <div className="space-field">
        <span className="field-label">Icon</span>
        <div className="space-icons" role="radiogroup" aria-label="Icon">
          <button type="button" role="radio" aria-checked={!icon} title="Initials (default)" onClick={() => onIcon("")}>
            {spaceInitials(name || "?")}
          </button>
          {Object.entries(SPACE_ICONS).map(([key, Icon]) => (
            <button key={key} type="button" role="radio" aria-checked={icon === key} aria-label={key} title={key} onClick={() => onIcon(key)}>
              <Icon size={15} />
            </button>
          ))}
        </div>
      </div>
    </>
  );
}
