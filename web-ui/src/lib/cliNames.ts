/** User-facing CLI names. The CliId (`codex`, `pi`, …) stays the wire/storage
 *  value; only what is rendered goes through here. Unknown ids pass through. */
const CLI_DISPLAY_NAMES: Record<string, string> = {
  claude: "Claude",
  cursor: "Cursor",
  opencode: "OpenCode",
  agy: "Antigravity",
  codex: "Codex",
  pi: "Pi",
  omp: "oh-my-pi",
  grok: "Grok Build",
  muse: "Muse Code",
};

export function cliDisplayName(cli: string): string {
  return CLI_DISPLAY_NAMES[cli] ?? cli;
}
