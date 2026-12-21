# Session title

- **Session title.** Rename via `t3_thread_update` (`action: "rename"`, omitting `threadId`) only on state change or step land. Skip if unavailable.

| State | Title | Notes |
| --- | --- | --- |
| Casual / Settled | `<name>` | Plain name, no emoji. |
| Active pstack | `🥔 <name>` or `🥔 <name> (done/total)` | Update on step land. |
| Active Pandora | `🔥 <name>` | Keep `🔥` across rounds; never flip to `🥔`/`⚪`, no `SLOT_FREE`, never auto-settle. |
| Queued | `⏳ <name>` | Behind `maxAutoStart`; `operator` flips to `🥔` on wake. |
| Waiting on owner | `🟠 <name>` or `🟠 <name> (done/total)` | Open ask, proposal, blocked scope, or stop; never auto-settled. |
| Awaiting Local CI | `⚪ <name>` | Landed, zero owner calls; `operator` strips `⚪` and settles when green. |
| Local CI red | `🔴 <name>` | Flip to `🥔` or `⚪` once fixed on `origin/main`. |
| Pinned (`📌`) | Unchanged | Never rename, settle, or archive. |

  - `<name>`: 1-2 words (or `<issue id> <1-2 words>`); keep custom names. Put renames in the final tool turn; skip on compaction.
  - **Slot free ping.** When a non-pinned, non-`🔥` worker finishes (`⚪` or `🟠`), ping `operator` with `SLOT_FREE [<title>] <sha or 🟠>` via `t3_thread_send`.
  - **Settling.** Workers never self-settle; `operator` settles verified `⚪` threads (stripping `⚪`/`🔴`, never auto-archiving).
