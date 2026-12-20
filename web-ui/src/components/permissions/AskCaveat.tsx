import { Info, TriangleAlert } from "lucide-react";
import type { SupportedCli } from "@/api/types";
import "./permissions.css";

/**
 * One quiet info line: what Ask does not cover for a harness. Never blocks anything.
 * `cantAsk` marks the other kind: a harness that cannot ask at all (warning colour, as in
 * the Settings table), so it never reads like a caveat on a harness that does ask.
 */
export function AskCaveat({ text, cantAsk = false }: { text: string; cantAsk?: boolean }) {
  const Icon = cantAsk ? TriangleAlert : Info;
  return (
    <div className={cantAsk ? "perm-caveat perm-caveat--cant" : "perm-caveat"} role="note">
      <Icon size={13} aria-hidden="true" className="perm-caveat__icon" />
      <span>{text}</span>
    </div>
  );
}

/** The distinct Ask caveats the daemon reports across harnesses (empty when none has one). */
export function askCaveatsOf(clis: SupportedCli[] | null | undefined): string[] {
  const out = new Set<string>();
  for (const c of clis ?? []) {
    if (c.supportsJson && c.askCaveatJson && !c.askUnsupportedJson) out.add(c.askCaveatJson);
    if (c.askCaveatTmux && !c.askUnsupportedTmux) out.add(c.askCaveatTmux);
  }
  return [...out];
}

/** The distinct reasons Ask is unsupported across harnesses (empty when none). */
export function askUnsupportedOf(clis: SupportedCli[] | null | undefined): string[] {
  const out = new Set<string>();
  for (const c of clis ?? []) {
    if (c.supportsJson && c.askUnsupportedJson) out.add(c.askUnsupportedJson);
    if (c.askUnsupportedTmux) out.add(c.askUnsupportedTmux);
  }
  return [...out];
}

/** Several caveats stacked, or nothing. */
export function AskCaveats({ texts }: { texts: string[] }) {
  return (
    <>
      {texts.map((t) => (
        <AskCaveat key={t} text={t} />
      ))}
    </>
  );
}
