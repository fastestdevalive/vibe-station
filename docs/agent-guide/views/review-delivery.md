# Review comment delivery

Evidence revision: `P` = vibe-station@`9082bd73e0f1e648a5e7607ac9877a0e7458e023`.

[vibe-station system map](../system-map.md)

## Comment selection → queued delivery

- **Rich Chat hold** — Comment IDs → `hold_for_turn_impl` → live rows marked `heldBy` and hidden from ordinary readers. The hold ID travels with the turn. [P/hold owner](../../../rust/vst-review/src/holds.rs) · [P/store guard](../../../rust/vst-store/tests/comment_holds.rs)
- **Terminal and schedule** — Comment IDs → `commentsSnapshot` on a scheduled or immediate row. `TerminalDeliveryHandle` owns the tmux row's terminal transitions and reports outcomes to the review owner. [P/schedule snapshot](../../../rust/vst-review/src/schedule.rs) · [P/delivery handle](../../../rust/vst-review/src/delivery.rs)

## Delivery outcome → comment state

- **Persisted turn** — The user row for the held turn commits → `turn_persisted(hold_id)` → held comment rows are deleted. Cancellation before persistence restores the same hold once. [P/hold observer](../../../rust/vst-review/src/holds.rs) · [Review comments](../composing-messages.md#review-comments--rows-leave-on-send-snapshots-restore)
- **Recovery** — On boot, a matching non-cancelled persisted user event consumes the hold. Otherwise restore it. Terminal outcomes `Failed`, `Cancelled` or `Gone` restore comments only while their scope exists. [P/boot reconciliation](../../../rust/vst-review/src/boot.rs) · [P/Terminal outcome observer](../../../rust/vst-review/src/terminal.rs)
