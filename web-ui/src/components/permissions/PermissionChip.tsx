import { useEffect, useRef, useState } from "react";
import { Clock, Shield, ShieldOff, X } from "lucide-react";
import type { PermissionChoice, PermissionLevel, ToolKind } from "@/api/types";
import { BottomSheet } from "@/components/ui/BottomSheet";
import { useIsMobile } from "@/hooks/useIsMobile";
import { apiErrorText } from "@/lib/apiErrorText";
import { AskCaveat } from "./AskCaveat";
import { PermissionPicker } from "./PermissionPicker";
import { kindPluralCap, levelLabel } from "./permissionLabels";
import "./permissions.css";

export interface PermissionChipProps {
  effectiveLevel: PermissionLevel;
  permissionChoice: PermissionChoice;
  cannotAskReason?: string | null;
  askCaveat?: string | null;
  allowedKinds?: ToolKind[];
  inheritLabel: string;
  inheritDetail?: string;
  turnRunning?: boolean;
  warnHighlight?: boolean;
  onSelectChoice: (choice: PermissionChoice) => Promise<void> | void;
  onRevokeKind?: (kind: ToolKind) => Promise<void> | void;
}

export function PermissionChip({
  effectiveLevel,
  permissionChoice,
  cannotAskReason,
  askCaveat,
  allowedKinds = [],
  inheritLabel,
  inheritDetail,
  turnRunning = false,
  warnHighlight = false,
  onSelectChoice,
  onRevokeKind,
}: PermissionChipProps) {
  const isMobile = useIsMobile();
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [pendingNextTurn, setPendingNextTurn] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!turnRunning) {
      setPendingNextTurn(false);
    }
  }, [turnRunning]);

  useEffect(() => {
    if (!open || isMobile) return undefined;
    const onPointerDown = (e: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, isMobile]);

  const effectiveAutoBecauseUnsupported = Boolean(cannotAskReason);
  const isAsk = effectiveLevel === "ask" && !effectiveAutoBecauseUnsupported;
  const chipLabel = effectiveAutoBecauseUnsupported
    ? "Auto-approve · can't ask here"
    : isAsk && allowedKinds.length > 0
      ? `Ask · ${allowedKinds.length}`
      : levelLabel(isAsk ? "ask" : "auto_approve");

  const Icon = isAsk ? Shield : ShieldOff;

  async function handleSelect(choice: PermissionChoice) {
    setErrorMsg(null);
    setSaving(true);
    try {
      const wasAuto = effectiveLevel === "auto_approve" || effectiveAutoBecauseUnsupported;
      await onSelectChoice(choice);
      if (turnRunning && wasAuto && choice === "ask") {
        setPendingNextTurn(true);
      } else {
        setPendingNextTurn(false);
      }
    } catch (err) {
      setErrorMsg(apiErrorText(err, "Couldn't update permissions."));
    } finally {
      setSaving(false);
    }
  }

  async function handleRevoke(kind: ToolKind) {
    if (!onRevokeKind) return;
    setErrorMsg(null);
    setSaving(true);
    try {
      await onRevokeKind(kind);
    } catch (err) {
      setErrorMsg(apiErrorText(err, "Couldn't revoke permission."));
    } finally {
      setSaving(false);
    }
  }

  const body = (
    <>
      <div className="perm-popover__head">
        <span className="perm-popover__title">Permissions</span>
      </div>
      <PermissionPicker
        value={permissionChoice}
        inheritLabel={inheritLabel}
        inheritDetail={inheritDetail}
        disabled={saving}
        onChange={(c) => void handleSelect(c)}
      />
      {isAsk && askCaveat ? <AskCaveat text={askCaveat} /> : null}
      {pendingNextTurn && turnRunning ? (
        <>
          <div className="perm-sep" />
          <div className="perm-warn-note" role="status">
            <Clock size={14} aria-hidden="true" style={{ flex: "none", marginTop: 2 }} />
            <span>
              New requests will ask. The agent fully switches to Ask with your next message.
            </span>
          </div>
        </>
      ) : null}
      {errorMsg ? (
        <>
          <div className="perm-sep" />
          <div className="perm-warn-note" role="alert" style={{ color: "var(--fg-danger)" }}>
            <span>{errorMsg}</span>
          </div>
        </>
      ) : null}
      {allowedKinds.length > 0 ? (
        <>
          <div className="perm-sep" />
          <div className="perm-allowed">
            <span className="perm-allowed__cap">Allowed for this agent</span>
            <div className="perm-allowed__list">
              {allowedKinds.map((kind) => {
                const label = kindPluralCap(kind);
                return (
                  <span key={kind} className="perm-allowed__chip">
                    {label}
                    <button
                      type="button"
                      className="perm-allowed__revoke"
                      aria-label={`Stop allowing ${label.toLowerCase()}`}
                      disabled={saving}
                      onClick={() => void handleRevoke(kind)}
                    >
                      <X size={12} aria-hidden="true" />
                    </button>
                  </span>
                );
              })}
            </div>
            <span className="perm-popover__sub">
              Until you start fresh. Never saved to the harness&apos;s settings.
            </span>
          </div>
        </>
      ) : null}
    </>
  );

  return (
    <div ref={wrapRef} style={{ position: "relative", display: "inline-flex" }}>
      <button
        type="button"
        className={`perm-chip${open ? " perm-chip--open" : ""}${isMobile ? " perm-chip--mobile" : ""}${warnHighlight ? " perm-chip--warn" : ""}`}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={`Permissions: ${chipLabel}`}
        title={cannotAskReason ?? `Permissions: ${chipLabel}`}
        onClick={() => {
          setErrorMsg(null);
          setOpen((v) => !v);
        }}
      >
        <Icon size={14} aria-hidden="true" />
        {!isMobile ? <span>{chipLabel}</span> : null}
        {!isMobile && pendingNextTurn && turnRunning ? (
          <Clock size={13} aria-label="pending" style={{ color: "var(--fg-warning)" }} />
        ) : null}
      </button>

      {open && !isMobile ? (
        <div className="perm-popover" role="dialog" aria-label="Permissions">
          {body}
        </div>
      ) : null}

      {isMobile ? (
        <BottomSheet open={open} onClose={() => setOpen(false)} label="Permissions">
          {body}
        </BottomSheet>
      ) : null}
    </div>
  );
}
