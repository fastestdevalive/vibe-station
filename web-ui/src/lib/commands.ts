/**
 * Command dispatch contract: the key handler, `⋯` menu, Quick Open `>` and buttons all go through here.
 * Whoever owns an action registers it. An unregistered id is a no-op.
 */
import { useSyncExternalStore } from "react";

/** Every dispatchable command. */
export type CommandId =
  | "quickOpen"
  | "commandPalette"
  | "searchInFiles"
  | "saveSpace"
  | "addToSpace"
  | "toggleTerminal"
  | "splitRight"
  | "splitDown"
  | "hidePanel"
  | "toggleTools"
  | "toggleFileTree"
  | "toggleToolSplit"
  | "toggleMapView"
  | "findInChat"
  | "newAgent"
  | "newWorktree";

/** One registration. `enabled` defaults to true; re-register to change it. */
export interface Command {
  run: () => void;
  enabled?: boolean;
  /** It acts on Tabs: an open map is left first. */
  leavesMap?: boolean;
}

/** What `useCommandState` returns. */
export interface CommandState {
  registered: boolean;
  enabled: boolean;
}

const registry = new Map<CommandId, Command[]>();
const listeners = new Set<() => void>();
const NONE: CommandState = { registered: false, enabled: false };
const ON: CommandState = { registered: true, enabled: true };
const OFF: CommandState = { registered: true, enabled: false };

const emit = () => listeners.forEach((l) => l());
const current = (id: CommandId) => registry.get(id)?.at(-1);

/** Register a command; the newest registration wins and unregistering restores the previous one. */
export function registerCommand(id: CommandId, command: Command): () => void {
  registry.set(id, [...(registry.get(id) ?? []), command]);
  emit();
  return () => {
    registry.set(id, (registry.get(id) ?? []).filter((c) => c !== command));
    emit();
  };
}

/**
 * Register today's behaviour for a command: used only while nothing else registered it, whatever the
 * order of registration.
 */
export function registerFallbackCommand(id: CommandId, command: Command): () => void {
  registry.set(id, [command, ...(registry.get(id) ?? [])]);
  emit();
  return () => {
    registry.set(id, (registry.get(id) ?? []).filter((c) => c !== command));
    emit();
  };
}

let leaveMap: () => void = () => {};

/** The map says how to leave it, so this module needs nothing of the map's. */
export function setLeaveMap(leave: () => void): void {
  leaveMap = leave;
}

/** Run a command; false when it is unregistered or disabled. */
export function runCommand(id: CommandId): boolean {
  const c = current(id);
  if (!c || c.enabled === false) return false;
  if (c.leavesMap) leaveMap();
  c.run();
  return true;
}

/** Snapshot of a command's state. */
export function commandState(id: CommandId): CommandState {
  const c = current(id);
  return !c ? NONE : c.enabled === false ? OFF : ON;
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => void listeners.delete(l);
}

/** Reactive `commandState` for menus and buttons. */
export function useCommandState(id: CommandId): CommandState {
  return useSyncExternalStore(subscribe, () => commandState(id));
}
