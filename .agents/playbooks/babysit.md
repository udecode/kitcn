---
extends: babysit
when: Finish, clean up, or merge an open kitcn PR or the current tree, or "review PR <N>" on someone else's PR.
---

# Babysit

Finishes started work and never starts the next feature.

- **Before** "Declare the mode in your first line, before any poll":
  - `"review PR <N|URL>"` on someone else's PR is review-only: run Neon-only `pstack` review (`verdict`, `thermo-nuclear-review`, `thermo-nuclear-code-quality-review`; no cross-model panel seats) briefed with the PR body, linked issue, and any plan in `docs/plans`; return findings and stop without editing or commenting.
  - Otherwise resolve the PR (`gh`) or current worktree diff. Lead with a candid verdict and strongest cut (`verdict.md` if public API or architecture changes). Run single-model `pstack` review on Neon (`gemini-4-neon @high`, or `@xhigh` when asked; no cross-model panel seats). Repair at the owning layer so callers, exports, `www` docs, `packages/kitcn/skills/kitcn/**`, scaffold templates, regenerated `fixtures/**`, and changesets stay coherent, and prove through `verify`.
  - **Releases and sensitive paths:** `changeset-release/main` ("[Release] Version packages"), any PR with a checked `auto-release` box, and any PR touching `.github/workflows/**`, `.agents/**`, or publish scripts stop for the owner and never auto-merge unless the request explicitly names the release. Keep the `auto-release` block intact when rewriting a PR body.
  - **Public PRs:** push repairs to the PR's head branch (never `main`); on interactive sessions, leave comments, thread replies, closes, and history rewrites on other people's PRs as drafts until approved. Automated webhook babysits only run local checkout/autofix on allowlisted authors (`zbeyens`, `EfficiencyCorp`, `dependabot[bot]`) or `babysit`-labeled PRs, push at most 1 `[kitcn-babysit]` autofix pass when `maintainerCanModify` is true, submit `request-changes` (never auto-close) on hard `Stop` verdicts, and squash-merge green non-release PRs.
- **Before** "Owner approval is a wait. Babysitting never authorizes merging.":
  - Run `pstack:thermo-nuclear-review` and `pstack:thermo-nuclear-code-quality-review` on Neon (`refactoring.md` split law overrides size splits; no cross-model panels).
  - PR babysits (except review-only and release-held PRs) run `drive` and merge green with `--squash` (mark green drafts ready with `gh pr ready`). Arm `gh pr merge <N> --squash --auto --match-head-commit <headRefOid>` (or merge directly with `--squash --match-head-commit <headRefOid>` when `CI` is already green and no release/hard-stop guard applies).

## Current-tree closure

Clean means: 0 unresolved in-scope findings, code-shape review clean, no shims/aliases or new broad static imports in Convex function entries, regenerated outputs up to date (`bun run fixtures:sync && bun run fixtures:check`, `bun tooling/sync-kitcn-skill.ts`), `www` docs matching `packages/kitcn/skills/kitcn/**`, changeset present for package edits, and focused proof green.
