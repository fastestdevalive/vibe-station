import { useCallback, useEffect, useRef, useState } from "react";
import type { ApiInstance } from "@/api";
import type { PermissionChangeResult, PermissionLevel } from "@/api/types";
import { apiErrorText } from "@/lib/apiErrorText";
import { usePermissionsStore } from "@/store/permissionsStore";

export interface GlobalPermissionDefault {
  level: PermissionLevel;
  loading: boolean;
  saving: boolean;
  error: string | null;
  notice: PermissionChangeResult | null;
  setLevel: (next: PermissionLevel) => Promise<void>;
  dismissNotice: () => void;
}

/**
 * The one global permission default (`settings.permissions.default`): load it,
 * and save changes optimistically with a revert on failure. Shared by Settings
 * and onboarding so the two views cannot drift. Does not fetch supported CLIs.
 */
export function useGlobalPermissionDefault(api: ApiInstance): GlobalPermissionDefault {
  const level = usePermissionsStore((s) => s.globalDefault);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<PermissionChangeResult | null>(null);
  const savingRef = useRef(false);
  const loadingRef = useRef(true);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    loadingRef.current = true;
    void api
      .getSettings()
      .catch(() => null)
      .then((settings) => {
        if (cancelled) return;
        const def = settings?.permissions?.default ?? "auto_approve";
        usePermissionsStore.getState().setGlobalDefault(def);
        loadingRef.current = false;
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [api]);

  const setLevel = useCallback(
    async (next: PermissionLevel) => {
      if (loadingRef.current || next === usePermissionsStore.getState().globalDefault || savingRef.current) return;
      setError(null);
      savingRef.current = true;
      setSaving(true);
      const prev = usePermissionsStore.getState().globalDefault;
      usePermissionsStore.getState().setGlobalDefault(next);
      try {
        const res = await api.updateSettings({ permissions: { default: next } });
        setNotice(res.permissions ?? { permissionChoice: next, cannotAsk: 0, waiting: 0 });
      } catch (err) {
        usePermissionsStore.getState().setGlobalDefault(prev);
        setError(apiErrorText(err, "Failed to update permissions."));
      } finally {
        savingRef.current = false;
        setSaving(false);
      }
    },
    [api],
  );

  const dismissNotice = useCallback(() => setNotice(null), []);

  return { level, loading, saving, error, notice, setLevel, dismissNotice };
}
