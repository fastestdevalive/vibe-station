import type { ApiInstance } from "@/api";
import { useServerStore } from "@/hooks/useServerStore";
import { apiErrorText } from "@/lib/apiErrorText";
import { sessionLabel } from "@/lib/sessionLabel";
import { showToast } from "@/lib/toast";
import { currentLead, leadRefusal } from "./leadRules";

/** Write who `childId` reports to (null: nobody), showing it at once and taking it back if the daemon says no. */
function write(api: ApiInstance, childId: string, leadId: string | null, done: () => void): void {
  const store = useServerStore.getState();
  const child = store.sessions.find((s) => s.id === childId);
  if (!child) return;
  const before = child.parentSessionId;
  store.applySessionUpdated(childId, { parentSessionId: leadId ?? undefined });
  void api.patchSessionParent(childId, { parentSessionId: leadId }).then(done, (err) => {
    useServerStore.getState().applySessionUpdated(childId, { parentSessionId: before });
    showToast(apiErrorText(err, `Couldn't change who ${sessionLabel(child)} reports to.`));
  });
}

/** Give an agent a lead, or take it away with null. The toast offers Undo. */
export function setLead(api: ApiInstance, childId: string, leadId: string | null): void {
  const { sessions } = useServerStore.getState();
  const child = sessions.find((s) => s.id === childId);
  if (!child) return;
  const name = sessionLabel(child);
  const was = currentLead(child, sessions);
  const target = leadId ? sessions.find((s) => s.id === leadId) : null;
  if (leadId) {
    if (!target) return;
    const why = leadRefusal(child, target, sessions);
    if (why) return showToast(why.text);
  } else if (!was) return;
  const before = child.parentSessionId ?? null;
  const text = target
    ? `${name} now reports to ${sessionLabel(target)}${was ? ` (was ${sessionLabel(was)})` : ""}. It stays where it is.`
    : `${name} no longer reports to ${sessionLabel(was!)}. Nothing else changes.`;
  write(api, childId, leadId, () =>
    showToast(text, { action: { label: "Undo", run: () => write(api, childId, before, () => showToast("Undone.")) } }),
  );
}
