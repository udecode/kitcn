---
extends: babysit
when: Finish, clean up, or merge an open kitcn PR or the current tree, or "review PR <N>" on someone else's PR.
---

# Babysit

Finishes started work and never starts the next feature.

- **Before** "Declare the mode in your first line, before any poll":
  - `"review PR <N|URL>"` on someone else's PR is review-only (reviews: external-pr): run a panel briefed with the PR body, linked issue, and any plan in `docs/plans`; return findings and stop without editing or commenting.
  - Otherwise resolve the PR (`gh`) or current worktree diff. Lead with a candid verdict and strongest cut (`verdict.md` if public API or architecture changes). Repair at the owning layer so callers, exports, `www` docs, `packages/kitcn/skills/kitcn/**`, scaffold templates, regenerated `fixtures/**`, and changesets stay coherent, and prove through `verify`.
  - **Releases:** `changeset-release/main` ("[Release] Version packages") and any PR with a checked `auto-release` box publish to npm and stop for the owner under Autopilot unless the request explicitly names the release. Keep the `auto-release` block intact when rewriting a PR body.
  - **Public PRs:** push repairs to the PR's head branch (never `main`); leave comments, thread replies, closes, and history rewrites on other people's PRs as drafts until approved.
- **Before** "Owner approval is a wait. Babysitting never authorizes merging.":
  - Run `pstack:thermo-nuclear-code-quality-review` (`refactoring.md` split law overrides size splits).
  - PR babysits (except review-only and release-held PRs) run `drive` and merge green with `--squash` (mark green drafts ready with `gh pr ready`). For `zbeyens`, merge with `gh pr merge <N> --squash --admin --match-head-commit <headRefOid>` once checks are green and only `review-required`/draft remains; for others, arm `gh pr merge <N> --squash --auto` and stop.

## Current-tree closure

Clean means: 0 unresolved in-scope findings, code-shape review clean, no shims/aliases or new broad static imports in Convex function entries, regenerated outputs up to date (`bun run fixtures:sync && bun run fixtures:check`, `bun tooling/sync-kitcn-skill.ts`), `www` docs matching `packages/kitcn/skills/kitcn/**`, changeset present for package edits, and focused proof green.
