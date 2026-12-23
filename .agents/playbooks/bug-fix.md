---
extends: bug-fix
when: kitcn bug report or regression (cRPC, ORM, auth, CLI, codegen, scaffold, failing scenario, recording), or "diagnose <report>".
---

# Bug fix

- **Before** "Reproduce it yourself on the matching surface via the driver skill": read `udecode/kitcn` issues and comments via `gh`; external comments/labels/closes follow `.agents/pstack/rules/messages.md`.
- **In** "Reproduce it yourself on the matching surface via the driver skill": transcribe recordings via `video-transcripts`. Reproduce at the layer hit through `verify`: focused test for package behavior, CLI `--json` in a prepared scenario for commands, or `scenario:test` for runtime/auth/scaffold (never run `fixtures/**` in place). For regressions, reproduce on the named release tag/commit in a detached worktree first.
- **In** "Binary-search the cause": check `docs/solutions/**` first, tighten repro to seconds (pinned time/seeded RNG), rule out test contamination (`verify` `references/testing.md`), and read deps from local clones in `..`. Find the introducing commit (`git log -L`/`blame`/`bisect`) and cite `Introduced-by: <sha>` (or `none`) in `fix` commits.
- **After** "Binary-search the cause": `diagnose` stops here with root cause, evidence, and introducing commit.
- **In** "Plan the fix": fix at the owning package/template layer (`VISION.md`), never by patching `example/` or `fixtures/**` output. Keep Convex function entry static imports narrow. Apply Pokayoke: fix the violated invariant and what let it escape across all governed candidates.
- **After** "Verify on the same surface":
  - Remove debug probes; run `bun --cwd packages/kitcn build` + changeset for package edits, and `bun run fixtures:sync && bun run fixtures:check` for template/scaffold edits.
  - **Failed-fix recovery:** failed replay revokes green claims; classify failure and fix proof/readiness gaps at their owner. On 2nd failed fix (or cross-layer workarounds / 2+ failure kinds on 1 owner), run `pstack:recall` + `verdict.md` before patching again.
- **Replace** "Stage the commits so the failing repro lands before the fix": land test + fix together via `land.mjs`.
- **Replace** "Run **Opening a PR**": run diff panel if `reviews` or user asks; land via `land.mjs`.
