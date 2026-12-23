---
extends: feature
when: Execute an accepted kitcn plan ("go", "build now", `execute <plan>`) or remove a feature (hard cut).
---

# Build

Executes an accepted plan or hard cut without reopening design.

- **Replace** "Trace the affected subsystem.": reread the plan and current source, repair stale claims, and reproduce planned guards/refusals through public entries first. Refuse `Status: Done` or superseded plans.
- **Replace** "`architect` for the shape.": skip (Plan already settled the target). A slice that cannot follow the plan returns to Plan (never silently shrink scope).
- **Before** "Delegate code-writing to a subagent": run `pstack:blast-radius` on public API changes so callers across templates, `example/`, `www/`, and `packages/kitcn/skills/kitcn/**` are known before moving code.
- **In** "Delegate code-writing to a subagent": load `verify` before proof gates. Keep edits surgical, port shared-primitive improvements to all consumers, and avoid tests that only assert deleted code stays deleted.
- **After** "Verify on the matching surface":
  - Hard-cut rejected APIs (no shims/aliases) and sweep callers, exports, tests, templates, `example/`, `www/`, and `packages/kitcn/skills/kitcn/**`.
  - Update `www/` (latest state only) and matching `packages/kitcn/skills/kitcn/**` references together (`references/features/create-plugins.md` on plugin changes), then run `bun tooling/sync-kitcn-skill.ts` and `bun run intent:check`.
  - Run `bun --cwd packages/kitcn build` + `.changeset/*.md` on package slices; run `bun run fixtures:sync && bun run fixtures:check` + prepared scenario proof via `verify` on scaffold/template slices.
  - Run `bun typecheck`, focused tests, and `bun lint` before expensive acceptance runs (`bun check`, `bun run test:runtime`) and before diff panels.
- **Replace** "Rebase into small, ordered commits": land via `node .agents/pstack/land.mjs` (intermediate slices skip diff panels per `panel.md`).
- **Replace** "Run **Opening a PR**": run final diff panel when `reviews` (`api-build`, `push`) or user asks, then `land.mjs`. Record durable doctrine in `VISION.md` or `docs/adr/**`.
