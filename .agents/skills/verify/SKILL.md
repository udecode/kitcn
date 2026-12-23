---
name: verify
description: Verify kitcn packages, CLI, `kitcn init -t` scaffolds, prepared scenario apps, auth lanes, and www/example apps through their real proof owners. Use before writing proof gates, editing tests, claiming a fix works, closing browser-visible changes, or diagnosing flaky/contaminated tests.
argument-hint: '[package | cli | scaffold | scenario <name> | www | example | auth | testing] <target>'
---

# Verify

Driver skill for `pstack` in `kitcn`. Read [references/testing.md](references/testing.md) before writing, changing, or debugging tests.

## Core rules

- Select the smallest proof owner that observes every required invariant (unit test does not prove scaffold/runtime; committed fixture snapshot does not prove generated app boots; scenario startup does not prove browser auth).
- Fix at the single owner: change package scaffold templates first, then regenerate (`kitcn add ... --overwrite` for plugins, `bun run fixtures:sync` for fixtures). Never patch `example/` output or `fixtures/**` by hand.
- Report local proof separately from npm publication (`bun run intent:pack` checks packed output).

## Canonical inventory

| Surface | Owner | Proof command |
| --- | --- | --- |
| Package behavior | `packages/*`, `convex/**/*.test.ts` | `bun test <file>` or `bunx vitest run <file>`, then `bun run test` |
| Types | Workspace source | `bun typecheck` (source-first; do not build just for types) |
| Package exports/artifact | `packages/kitcn/package.json` | `bun --cwd packages/kitcn build`, `bun run intent:pack` |
| Published skill | `packages/kitcn/skills/kitcn/**` | `bun tooling/sync-kitcn-skill.ts`, `bun run intent:validate`, `bun run intent:stale` |
| CLI commands | `packages/kitcn/src/cli/` | `bun run test:cli`; run CLI commands inside a prepared scenario |
| `kitcn init -t` scaffolds | `tooling/template.config.ts`, `fixtures/*` | `bun run fixtures:sync && bun run fixtures:check` (`fixtures:check:full` for full scope) |
| Runtime scenarios | `tooling/scenario.config.ts`, `tooling/scenarios.ts` | `bun run scenario:test -- <name>` / `bun run test:runtime` |
| Concave backend | `test/concave/` | `bun run test:concave` |
| `kitcn verify` | `package.json` | `bun run test:verify` |
| `www` docs | `www/content/docs/**`, `www/app/` | `bun dev` + browser drive |
| Example app | `example/` | `bun --cwd example convex:dev` + `bun --cwd example dev:app` (avoid `mprocs` in `dev`) |
| Auth flows | `tooling/auth-smoke.ts`, `tooling/auth-e2e.ts` | `bun run test:auth -- <name|url>` and `bun run test:e2e -- <name|url>` |

## Scenario proof

Never run committed `fixtures/*` in place. Materialize into `tmp/scenarios/<name>/project`:

```bash
bun run scenario:prepare -- <name>
bun run scenario:dev -- <name>
bun run scenario:check -- <name>
bun run scenario:test -- <name>
bun run test:runtime
```

Check `resolveScenarioProofPath` in `tooling/scenarios.ts`:
- `runtime`: prepare -> `scenario:dev` until ready URL answers -> stop (`scenario:test` runs all three).
- `auth-demo` (`next-auth`, `start-auth`): runtime + `test:auth`. Run `test:e2e` only when an auth page/flow changed (default `bun check` skips it).
- `auth-runtime` (`expo-auth`, `vite-auth`): runtime only (no `/auth` page).
- `check` (`BOOTSTRAP_CHECK_SCENARIOS`): `bun run scenario:check -- <name>`.

Re-run `scenario:prepare -- <name>` once if package/scaffold source changed or local env/generated files are missing. Run one scenario dev process at a time per checkout (shared local Convex backend port). Before the first scenario or fixture run in a fresh worktree, run `bun run build:pkg` so `packages/resend/dist` exists.

## Doctor & local recovery

1. Confirm port ownership before touching a listener (`lsof -nP -iTCP:<port> -sTCP:LISTEN` and `lsof -a -p <pid> -d cwd -Fn`). Never stop another checkout's process.
2. Check route with `curl --fail --silent --show-error <url>`, then drive in browser and confirm no build/runtime error overlay.
3. **Local env rot** (unexpected missing-module, `Invalid hook call`, null dispatcher, nested `packages/*/node_modules/react`): run `bun install` once; for `vitest.config.mts` load failure, reinstall cleanly.
4. **`fixtures:sync` EPIPE / Convex bootstrap timeout:** kill stale esbuild/Convex workers belonging to this checkout's cwd once, then rerun. If workers hang in `U` state after `kill -9`, ask owner to reboot.

## Drive & evidence

- **Browser:** Use T3 `preview_*` for localhost dev apps (`www`, `example`, scenarios); use OpenCode `browse` (`~/.local/bin/browse`) for signed-in Chrome or native browser behavior (downloads, clipboard, uploads); use `cua-driver` only for native OS dialogs. Never substitute standalone Puppeteer/Playwright for browser proof.
- **CLI:** Run inside a prepared scenario with `--yes` and `--json`; check written files, stdout, and exit code.
- **Evidence:** Save logs and screenshots under the main checkout's git-ignored `docs/plans/artifacts/<task-slug>/` by absolute path. Never commit proof logs.
- **Final gate:** Run `bun lint:fix`, then `bun check` (`bun check --affected` on `land.mjs`). Stop only processes started by this run.
