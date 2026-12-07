import type { Session } from "@/api/types";

/** Agent sessions split into the dashboard's five Agents-mode buckets. */
export interface SessionBuckets {
  working: Session[];
  needsYou: Session[];
  idle: Session[];
  pr: Session[];
  finished: Session[];
}
