/** Ring buffer of the page's console output and uncaught errors. */
export interface ConsoleEntry {
  seq: number;
  level: string;
  text: string;
}

const MAX_CONSOLE_ENTRIES = 1000;

const consoleBuffer: ConsoleEntry[] = [];
let consoleSeq = 0;
let consoleHooked = false;

function consoleArgToString(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.stack || `${value.name}: ${value.message}`;
  if (value === undefined) return "undefined";
  if (value === null) return "null";
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value);
  if (typeof value === "function") return `[Function ${value.name || "anonymous"}]`;
  try {
    const json = JSON.stringify(value);
    if (typeof json === "string") return json;
  } catch {
    /* circular */
  }
  try {
    return String(value);
  } catch {
    return "[value]";
  }
}

function pushConsole(level: string, args: unknown[]): void {
  consoleSeq += 1;
  const text = args.map(consoleArgToString).join(" ").slice(0, 4000);
  consoleBuffer.push({ seq: consoleSeq, level, text });
  if (consoleBuffer.length > MAX_CONSOLE_ENTRIES) consoleBuffer.shift();
}

export function installConsoleHooks(): void {
  if (consoleHooked) return;
  consoleHooked = true;
  const levels = ["log", "info", "warn", "error", "debug"] as const;
  for (const level of levels) {
    try {
      const original = console[level] as unknown as (...args: unknown[]) => void;
      if (typeof original !== "function") continue;
      console[level] = ((...args: unknown[]) => {
        pushConsole(level, args);
        try {
          original.apply(console, args);
        } catch {
          /* ignore */
        }
      }) as typeof console[typeof level];
    } catch {
      /* frozen console */
    }
  }
  window.addEventListener("error", (event) => {
    const message = event && typeof event.message === "string" ? event.message : "Script error";
    pushConsole("error", [message]);
  });
  window.addEventListener("unhandledrejection", (event) => {
    pushConsole("error", ["Unhandled rejection:", event?.reason ?? "unknown"]);
  });
}

export function readConsole(level?: string, since?: number): ConsoleEntry[] {
  const min = typeof since === "number" && Number.isFinite(since) ? since : 0;
  return consoleBuffer.filter((entry) => entry.seq > min && (!level || entry.level === level));
}
