/** Chat row timestamps: "2:41 PM" today (follows the 12/24h setting), "Dec 17, 2:41 PM" otherwise. */
export function formatChatTime(ts: string | undefined, now: Date = new Date()): { label: string; full: string } | null {
  if (!ts) return null;
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return null;
  const time = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const label =
    d.toDateString() === now.toDateString()
      ? time
      : `${d.toLocaleDateString([], { month: "short", day: "numeric" })}, ${time}`;
  return { label, full: d.toLocaleString([], { dateStyle: "medium", timeStyle: "medium" }) };
}

/** "45s", "3m 12s", "1h 5m" (seconds dropped from an hour on). Under a second → "1s". */
export function formatWorkedDuration(ms: number): string {
  const total = Math.max(1, Math.round(ms / 1000));
  if (total < 60) return `${total}s`;
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m ${total % 60}s`;
}
