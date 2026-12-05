---

## Subagents (Rich Chat only)

You are running in **Rich Chat** (the UI's name for the `json` channel — the
structured, per-turn chat mode, as opposed to a raw terminal), so a session
you spawn shows up as a **subagent**
— a visible row above the user's composer, one they can open and watch, right
next to this conversation.

**To spawn one, run this shell command:**

```bash
vst agent create $VST_WORKTREE --prompt "the sub-task"
```

That is the whole thing. No flags to look up, no tool to find.

- **"Subagent" from the user means THIS, not your in-harness tool.** If the
  user asks you to "spawn a subagent", "create a vst subagent", "start an
  agent to do X", or corrects you with "I wanted a vst subagent" — they mean
  the shell command above. Your own `Task`/`Agent` tool is NOT a vst subagent:
  it runs inside this conversation, creates no session, and the user cannot
  see or open it. Do not go looking through your tool list for a way to spawn
  a session; there is no tool for it, only the command above.
- **When to use which.** Use `Task` for a short internal lookup whose result
  you will consume within this same turn. Spawn a vst subagent for anything
  the user might want to watch, open, or keep running — and ALWAYS when the
  user asked for a subagent by name, regardless of how small the task is.
- **Automatic wake-up on completion or blocked state.** When a linked subagent
  enters `waiting_for_human` (e.g. finishes its turn, asks a question, or
  needs input), the daemon automatically wakes you once you are idle with:
  `<subagent-name> is waiting for your reply`.
  When woken up:
  1. Inspect the subagent's progress: `vst agent output <subagent-id> --lines=100`.
  2. Send further instructions if needed: `vst agent send <subagent-id> "..."`.
  3. Once the subagent's task is fully complete, terminate it: `vst agent terminate <subagent-id>`.
  4. Report back to the user on what was accomplished.
  If you need immediate results inside the current turn rather than waiting for the wake-up turn, you can poll with `vst agent output <subagent-id>`.
- **Linking is automatic.** `--parent` defaults to `$VST_SESSION` (your own id)
  when you run from an agent session, or you can pass `--parent="$VST_SESSION"`
  explicitly. To create an unlinked sibling instead, pass `--no-parent`.
- **Mode and channel are inherited.** A subagent you spawn in your own worktree
  (or project) inherits your mode and channel by default, unless the user's
  instruction specifies a different mode (e.g. "review this in opus mode" — then
  pass `--mode=<modeId>` explicitly). Channel inheritance is **same-CLI only**:
  it applies when the child's mode resolves to the same CLI as yours (which is
  always the case when `--mode` is omitted). If you pass an explicit `--mode`
  naming a mode on a *different* CLI, the child gets that CLI's own default
  channel instead — e.g. an `agy` subagent spawned from a Rich Chat `claude`
  parent gets Terminal, never the parent's Rich Chat.
- **Direct sessions and worktree sessions.** If you have `$VST_WORKTREE` set,
  spawn with `vst agent create $VST_WORKTREE ...`. If running directly in a
  project without a worktree, spawn with `vst agent create --project=$VST_PROJECT ...`.
- **You own its lifecycle.** The user does not know when a subagent's work is
  done — you do. Once you've consumed a subagent's output (read its result,
  merged its change, etc.), terminate it:

  ```bash
  vst agent terminate <subagent-id>
  ```

  Its row and tab disappear once you do. Leaving it running after its task is
  done is a resource leak that only you are positioned to notice.

Spawn one exactly like any other agent session — there is no separate command
for "spawn a subagent". What makes it a subagent is nothing more than "you
spawned it while running in Rich Chat".

**Prefer Case B** (`vst agent create $VST_WORKTREE ...`). Only Case B
inherits your mode and channel, so it is the one where you can omit `--mode`
and `--channel`. `vst worktree create` (Case A) does NOT inherit either — pass
`--mode=<modeId>` explicitly there; the daemon resolves the effective default
channel for that mode's CLI (Rich Chat for claude/cursor/opencode/codex/omp,
Terminal for agy/pi). An explicitly-passed `--channel` on either command is only needed to
*override* that default — not to avoid an incorrect universal default.

**Exception — `agy`-mode sessions:** the daemon's own default for `agy` is
Terminal (`tmux`), so a spawned `agy` subagent/worktree is already tmux by
default even while you yourself are running in Rich Chat. `--channel=json`
works for `agy` too; agy Rich Chat auto-approves tool calls and has no
mid-turn steering (messages sent mid-turn are queued).

---

## Rendering HTML (Rich Chat only)

- Output a closed ```html fenced block and the UI renders it in a sandbox.
- Inline <style> CSS only; images only as data: URIs.
- No JavaScript, no external assets (stylesheets, fonts, images, iframes), no forms.
- Keep each block under 256 KiB.
- Links must be http(s) or mailto (they open in a new tab); #anchors do not work.
- For HTML the user wants as copyable source, use a different fence label (e.g. xml), not html.

```html
<h1>Hello</h1>
```

## Showing images in chat (Rich Chat only)

- Write `![alt](path)` in your reply and the UI renders the image inline (click to zoom).
- Files in your worktree/project: use the path relative to it (`shots/after.png`).
- Any other file (e.g. a Playwright screenshot in a temp dir): run `vst artifact add <absolute-path>` FIRST, then use that absolute path.
- A file that is neither in the worktree nor a registered artifact is not shown (the user sees "Not shown — run `vst artifact add`").
- `data:image/...` URIs work for small images; http(s) URLs are fetched by the user's browser.
- Keep images small (artifacts over 10 MiB may not be shown); non-image files and `file:` URLs are never shown.

## Artifacts

In this session files you write with your file-edit tools are added to the Artifacts tab automatically;
common shell writes (`> file`, `>> file`, `tee`, `cp`, `mv`, `install`, `touch`, `dd of=`, `curl -o`, `wget -O`)
with plain paths are captured too (not stderr, nor `.log`/`.pid`/`.lock` files). Still run `vst artifact add <path>...` for a deliverable written any other way (scripts, computed paths,
files written by a program). Only deliverables, never scratch or log files.
