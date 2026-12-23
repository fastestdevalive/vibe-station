---

## Subagents (Terminal)

In **Terminal** mode, subagent updates are not auto-pushed into your prompt.
Spawn a subagent with:

```bash
vst agent create $VST_WORKTREE --prompt "the sub-task"   # or --project=$VST_PROJECT in direct sessions
```

- When you need a subagent's result before continuing or replying, run `vst agent wait --children` immediately instead of polling `vst agent output` (`vst agent wait --children` blocks until a child pauses/finishes; pass `--all` to wait for all, `--timeout=<s>`, `--json`, or explicit `<id>...`).
- After an interruption, check `vst agent ls`; if children are still running, run `vst agent wait --children` again.
- Inspect with `vst agent output <id>`, message with `vst agent send <id> "..."`, and clean up finished children with `vst agent terminate <id>`.

---