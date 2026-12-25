import { describe, expect, it } from "vitest";
import {
  BUSY_REASON,
  NOT_SAVED_REASON,
  OLDER_REASON,
  TOO_LARGE_REASON,
  turnActions,
  type TurnActionSet,
  type TurnRow,
} from "./turnActionsModel";

const user: TurnRow = { kind: "user", turnId: "t", seq: 10 };
const on = { enabled: true };
const off = (reason: string) => ({ enabled: false, reason });
const meta = { fromSeq: 10 };

describe("turnActions", () => {
  it.each<[string, TurnRow, Parameters<typeof turnActions>[1], boolean, TurnActionSet]>([
    ["covered message", user, meta, false, { fork: on, revert: on }],
    ["agent reply", { kind: "agent", turnId: "t" }, meta, false, { fork: on }],
    ["daemon without checkpoints", user, undefined, false, { fork: on }],
    ["agent busy", user, meta, true, { fork: off(BUSY_REASON), revert: off(BUSY_REASON) }],
    ["before the first checkpoint", { ...user, seq: 9 }, meta, false, { fork: on, revert: off(OLDER_REASON) }],
    ["older chat", user, { offReason: "older_chat" }, false, { fork: on, revert: off(OLDER_REASON) }],
    ["folder too large", user, { offReason: "folder_too_large" }, false, { fork: on, revert: off(TOO_LARGE_REASON) }],
    ["snapshot failed", user, { offReason: "timed_out" }, false, { fork: on, revert: off(NOT_SAVED_REASON) }],
    ["running", { ...user, running: true }, meta, true, {}],
    ["queued", { ...user, queued: true }, meta, false, {}],
    ["cancelled", { ...user, cancelled: true }, meta, false, {}],
    ["steered", { ...user, steered: true }, meta, false, {}],
  ])("%s", (_name, row, revert, busy, expected) => {
    expect(turnActions(row, revert, busy)).toEqual(expected);
  });
});
