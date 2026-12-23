---
extends: babysit
when: Finish, clean up, or merge an open kitcn PR or the current tree, or "review PR <N>" on someone else's PR.
---

# Babysit

Finishes started work and never starts the next feature.

- **Before** "Declare the mode in your first line, before any poll":
  - `"review PR <N|URL>"` on someone else's PR is review-only: run Neon-only `pstack` review (`verdict`, `thermo-nuclear-review`, `thermo-nuclear-code-quality-review`; no cross-model panel seats) briefed with the PR body, linked issue, and any plan in `docs/plans`; return findings and stop without editing or commenting.
  - Otherwise resolve the PR (`gh`) or current worktree diff. Lead with a candid verdict and strongest cut (`verdict.md` if public API or architecture changes). Run single-model `pstack` review on Neon (`gemini-4-neon @high`, or `@xhigh` when asked; no cross-model panel seats). Repair at the owning layer so callers, exports, `www` docs, `packages/kitcn/skills/kitcn/**`, scaffold templates, regenerated `fixtures/**`, and changesets stay coherent, and prove through `verify`.
  - **Releases and sensitive paths:** `minor`/`major` `changeset-release/main` ("[Release] Version packages") PRs, `minor`/`major` PRs with a checked `auto-release` box, and any PR touching `.github/workflows/**`, `.agents/hooks.json`, `.agents/pstack/**`, `.agents/playbooks/**`, `.agents/pstack.json`, or publish scripts stop for the owner and never auto-merge (`.agents/skills/kitcn/**` is synced user docs, not a stop path). Patch-only release PRs (when `main` CI is green and only version/changelog/changeset files changed) and patch `auto-release` PRs may auto-merge. Keep the `auto-release` block intact when rewriting a PR body.
  - **Public PRs:** push repairs to the PR's head branch (never `main`); on interactive sessions, leave comments, thread replies, closes, and history rewrites on other people's PRs as drafts until approved. Automated webhook babysits only run hands-free local checkout/autofix on `zbeyens`, `dependabot[bot]`, or `babysit`-labeled PRs; every other external PR runs a read-only sandboxed Babysit Plan and stops unsettled for owner approval before executing code, pushing at most 1 `[kitcn-babysit]` autofix pass when `maintainerCanModify` is true, submitting `request-changes` (never auto-close) on hard `Stop` verdicts, and squash-merging green approved PRs.
- **Before** "Owner approval is a wait. Babysitting never authorizes merging.":
  - Run `pstack:thermo-nuclear-review` and `pstack:thermo-nuclear-code-quality-review` on Neon (`refactoring.md` split law overrides size splits; no cross-model panels).
  - PR babysits (except review-only and release-held PRs) run `drive` and merge green with `--squash` (mark green drafts ready with `gh pr ready`). Arm `gh pr merge <N> --squash --auto --match-head-commit <headRefOid>` (or merge directly with `--squash --match-head-commit <headRefOid>` when `CI` is already green and no release/hard-stop guard applies).

## Current-tree closure

Clean means: 0 unresolved in-scope findings, code-shape review clean, no shims/aliases or new broad static imports in Convex function entries, regenerated outputs up to date (`bun run fixtures:sync && bun run fixtures:check`, `bun tooling/sync-kitcn-skill.ts`), `www` docs matching `packages/kitcn/skills/kitcn/**`, changeset present for package edits, and focused proof green.
