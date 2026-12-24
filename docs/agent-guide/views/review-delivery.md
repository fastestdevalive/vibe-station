# Review comment delivery

[vibe-station system map](../system-map.md)

Model, tables and state rules: [Comment threads](../../COMMENTS.md).

## Comment selection → queued delivery

- **Begin** — Thread ids → `begin_send` marks their drafts `sending` under one `sendId`, carried by the queued turn, scheduled row or Terminal delivery. Nothing is copied or hidden. [send verbs](../../../rust/vst-review/src/comments/sends.rs) · [store transactions](../../../rust/vst-store/src/comment_sends.rs)
- **Terminal and schedule** — the row stores no comment text (`withComments` only); the block is rendered at fire time. `TerminalDeliveryHandle` owns the tmux row's terminal transitions and reports outcomes to the review owner. [Terminal sends](../../../rust/vst-review/src/comments/terminal_sends.rs) · [delivery handle](../../../rust/vst-review/src/delivery/mod.rs)

## Delivery outcome → comment state

- **Persisted turn** — once the user row is written, `finish_send` makes the messages `sent`. Cancel, release, a dropped turn or a failed launch call `cancel_send`: drafts again. [Review comments](../composing-messages.md#review-comments--threads-stay-a-send-moves-their-state)
- **Recovery** — on boot every `sending` send is finished (live user row, or a sent Terminal row), kept (pending or failed scheduled row of a live session) or cancelled. [boot settle](../../../rust/vst-review/src/comments/sends_boot.rs)
