import { AlertCircle, CheckCircle2, Clock, GitPullRequest, Play } from "lucide-react";
import type { DashboardBucket } from "@/lib/bucketForRollup";

export type BucketIcon = React.ComponentType<{
  size?: number;
  className?: string;
  "aria-hidden"?: boolean | "true" | "false";
}>;

export interface BucketDef {
  key: DashboardBucket;
  label: string;
  /** Kanban empty-column text (worktrees grouping). */
  empty: string;
  icon: BucketIcon;
  /** Modifier of `dashboard-kanban__col--<colClass>` (camelCase for needs-you). */
  colClass: string;
}

/** The one label / icon / empty-text / column-class table for every dashboard bucket, in column order. */
export const BUCKETS: ReadonlyArray<BucketDef> = [
  { key: "working", label: "working", empty: "Nothing working", icon: Play, colClass: "working" },
  { key: "needs-you", label: "needs you", empty: "Nothing waiting on you", icon: AlertCircle, colClass: "needsYou" },
  { key: "idle", label: "idle", empty: "Nothing idle", icon: Clock, colClass: "idle" },
  { key: "pr", label: "pr created", empty: "No open or merged PRs", icon: GitPullRequest, colClass: "pr" },
  { key: "finished", label: "finished", empty: "Nothing finished", icon: CheckCircle2, colClass: "finished" },
];

export const BUCKET_BY_KEY: Readonly<Record<DashboardBucket, BucketDef>> = Object.fromEntries(
  BUCKETS.map((b) => [b.key, b]),
) as Record<DashboardBucket, BucketDef>;
