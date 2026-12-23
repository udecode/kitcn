---
extends: multi-phase-plan
when: Pursue verdict continuation, "plan", `plan <goal>`, "design plan", a PRD plan, or a kitcn architecture/API adoption plan.
---

# Plan

Deliverable is the plan; implement nothing here.

- **Before** "Settle open questions by prototype before you write": pick the target per Architecture decisions below. Public API changes run `pstack:architect` (reviews: api-plan), then a panel on the finished plan with challenge delta recorded.
- **Replace** "Write the plan file. Open with what changes": write to git-ignored `docs/plans/artifacts/<slug>/plan.md` by default (commit `docs/plans/<YYYY-MM-DD>-<slug>.md` only for `api-plan` reviews or explicit owner ask). Include `Status:`, Outcome, Scope, Decisions, `- [ ]` Steps with proofs, Defaults, and Open questions. Name affected `www/` + `packages/kitcn/skills/kitcn/**` pairs, changeset steps for package edits, and `fixtures:sync` + `fixtures:check` steps for scaffold/template edits. Load `verify` before writing proof gates; run one `unslop` pass.
- **After** "Write the plan file. Open with what changes": run each step's cheapest base control in a detached worktree (e.g., failing test or delete-and-typecheck spike) and rewrite any step whose control disagrees.
- **In** "Hand back the plan path and stop.": name Build as the execution playbook. Plan-only requests stop here and reply per `writing.md`; Pursue/Autopilot enters Build unless an open question or "stop at plan" stops it.

## Architecture decisions

State the ideal target before compatibility constraints. Ground comparisons in local clones of Drizzle, tRPC, TanStack Query, better-auth, and shadcn in `..`. Compare >=2 materially different targets plus a no-new-artifact control; targets that grow static imports in Convex function entries lose unless justified. Prove premises via `pstack:blast-radius` pre-panel. Adopt in at most 3 standalone phases, and name the replacement or runtime-proven redundancy for every removed export or behavior.
