# kitcn agent rules

Repo-root paths. Read `VISION.md` before product, public API, architecture, CLI, or DX decisions (`CONTEXT.md` is the local glossary when present).

<!-- pstack:begin (rendered by the sync-pstack skill from udecode/ustack; edit that source, or add a rule outside this block) -->
## How work runs

- `poteto-mode` (`pstack@pstack-claude` `v1.0.0`) routes multi-file, design, and unexplained-bug work into playbooks; questions, 1-file, and known-line edits run directly and verify live.
- Project playbooks (`.agents/playbooks/`, check via `check-playbooks.mjs`):
  - `.agents/playbooks/babysit.md`, on top of pstack's `babysit`. Finish, clean up, or merge an open kitcn PR or the current tree, or "review PR <N>" on someone else's PR.
  - `.agents/playbooks/bug-fix.md`, on top of pstack's `bug-fix`. kitcn bug report or regression (cRPC, ORM, auth, CLI, codegen, scaffold, failing scenario, recording), or "diagnose <report>".
  - `.agents/playbooks/build.md`, on top of pstack's `feature`. Execute an accepted kitcn plan ("go", "build now", `execute <plan>`) or remove a feature (hard cut).
  - `.agents/playbooks/plan.md`, on top of pstack's `multi-phase-plan`. Pursue verdict continuation, "plan", `plan <goal>`, "design plan", a PRD plan, or a kitcn architecture/API adoption plan.
  - `.agents/playbooks/refactoring.md`, on top of pstack's `refactoring`. Audit or simplify kitcn code ownership ("clean up <surface>", "simplify <package>", exports, Convex import graphs, plugins, CLI, scaffolds).
  - `.agents/playbooks/verdict.md`, on top of pstack's `investigation`. Judge any input (`verdict`, "what would you do from <material>", kitcn API/architecture/DX proposal, or "again" after a verdict).
- Missing `pstack:*` skills: ask user to install `pstack@pstack-claude` `v1.0.0`.
- Precedence: latest user correction > project rules > this block > pstack. Never hand-edit this block (managed by `sync-pstack`).
- **Orchestration and effort.** T3 Antigravity leads on `gemini-4-neon @high` (`xhigh` only for `strongest judgment`); Claude on `opus` (`@.claude/pstack-models.md`); Codex on `gpt-6.3-astra`. Never call `define_subagent`. Read `.agents/pstack/rules/orchestration.md` before delegating.
- **Effort cap.** Max `xhigh` (`.agents/pstack.json`, enforced by `cross.mjs`).
- Use the words in `CONTEXT.md`.

## pstack overrides

- **Delivery.** Work in a worktree from `origin/main`; land only via `node .agents/pstack/land.mjs` (`.agents/pstack/rules/land.md`). Update docs when changing promises; production deploys/releases need explicit approval.
- **Git.** Check `git branch --show-current` before nontrivial edits. Read `.agents/pstack/rules/git.md` before branch/worktree edits.
- **Proof.** `verify` is the driver skill; repro/verify bugs through it.
- **Calls.** Batch parallel tool calls; read `< 5` files directly, route `>= 5`-file lookups/logs to `gemini-4-hydrogen @medium` (`@low` small lookups). Started sessions read `.agents/pstack/rules/linked.md`.
- **Panel review.** Run panels/arenas/`architect` for reviews below, contested designs, or user asks (skip prose-only edits). Read `.agents/pstack/rules/panel.md` first. Reviews:
  - `api-plan`: A plan that changes a public API runs architect to pick the target, then a panel on the finished plan.
  - `api-build`: A build of an api-plan plan gets a panel on its diff.
  - `push`: A push that changes a public API or deletes behavior gets a panel on its diff first.
  - `external-pr`: Someone else's PR, asked for as "review PR <number>", gets a review-only panel on its diff, briefed with its body, linked issue and plan.
- **Messages and shared resources.** "Can we X?" gets a proposal. Read `.agents/pstack/rules/messages.md` before external messages or access grants.
- **Shift Left.** Front-load SOTA research, architecture, and budget/invariant math before multi-wave builds; encode recurring failures as fast pre-land gates (`.agents/pstack/rules/shift-left.md`).
- **Tests.** Read `.agents/pstack/rules/tests.md` before editing tests.
- **Browser drives.** Read `.agents/pstack/rules/browser.md` before typing or frame/clipboard/undo checks.
- **Plans, runs and hand-backs.** Plans/logs default to git-ignored `docs/plans/artifacts/<slug>/` (dated only for `api-plan` or owner ask). Read `.agents/pstack/rules/pages.md`.
- **Autopilot.** Run to completion; stop only per `.agents/pstack/rules/autopilot.md` (prod deploy/release, push `main`, force-push, data delete, missing sign-in, blocked model, third plan).
- **Fast.** `"fast"` runs on the main lane with no subagents/seats (`.agents/pstack/rules/fast.md`).
- **Time budget.** Max 1h per command/proof; never wait on host load (`.agents/pstack/rules/time.md`).
- **Todo list and close.** Reread user messages before final reply; finish/skip every ask (no `.todo.md`).
- **Session title.** Read `.agents/pstack/rules/title.md`; retitle only on state change.
- **Writing.** Read `.agents/pstack/rules/writing.md` before first reply and compaction (`deslop` + inline `no-comments` on code, `unslop` on long-form).
- **Auto-merge.** Arm `gh pr merge <url> --auto` on every PR opened anywhere.
- **Principles.** Name a pstack principle only when it explains a non-obvious choice.
- **Blocked.** Max 2 informed attempts or 10m on unclear tool/access failures, then repair, ask once under Needs you, or continue.
- **Improve the workflow mid-task.** Fix blocking helpers in a separate commit; `/pstack:reflect` only when asked (`.agents/pstack/rules/reflect.md`).
<!-- pstack:end -->

## kitcn rules

- **Trunk on `main`:** `main` is kitcn's trunk. `node .agents/pstack/land.mjs` pushes directly to `main` when `pstack.delivery=push` and opens a PR otherwise (overrides Autopilot's `main`-push stop; direct pushes outside `land.mjs`, releases, and force-pushes still stop). Explicit "merge" merges immediately.
- **Closed alpha / hard cuts:** Breaking changes for a better design are default (hard cut: delete old shapes, no compatibility shims/aliases or old-API tests unless asked).
- **Sources & deps:** Read user-named source first; challenge GitHub/Linear items. Never browse GitHub files: inspect deps at `../<repo>` beside the main checkout (clone there if missing; study Drizzle, tRPC, shadcn, better-auth clones before API design).
- **Convex bundles:** Convex forbids dynamic imports and bundles every static import per entry. Keep per-module callers/plugins narrow; avoid namespace imports except `import * as z from "zod"` when needed for tree-shaking. Prefer inline Zod schemas unless reused.
- **Published skill & docs:** `packages/kitcn/skills/kitcn/**` is the published end-user skill (edit there, never `.agents/skills/kitcn/**`). Docs in `www/` describe the latest state only (no changelog or migration prose). Update `www/` and `packages/kitcn/skills/kitcn/**` together (plugin changes also update `references/features/create-plugins.md`), then run `bun tooling/sync-kitcn-skill.ts` and `bun run intent:check`.
- **Scaffolds, fixtures & changesets:** Never edit `example/` output or `fixtures/**` first; fix the package scaffold/plugin source, then regenerate (`kitcn add ... --overwrite`, `bun run fixtures:sync && bun run fixtures:check`). Never run `fixtures/**` in place; use `bun run scenario:prepare -- <name>` / `scenario:dev -- <name>`. Package changes need a `.changeset/*.md` entry and `bun --cwd packages/kitcn build`.
- **Checks & landing:** Typecheck runs from source (`bun typecheck`). Land with `--check 'bun check --affected'` (skips agent/doc-only paths via `NO_STEP` in `tooling/check.mjs`; `test:e2e` is auth-only, outside default `bun check`). Run `bun lint:fix` (Biome/Ultracite) before final checks.
- **Agent files:** Only `kitcn` and `verify` live in `.agents/skills/` (`.claude/skills/*` symlinks synced by `bun tooling/sync-kitcn-skill.ts` on `bun install`; see [agent-skills.md](docs/development/agent-skills.md)).
