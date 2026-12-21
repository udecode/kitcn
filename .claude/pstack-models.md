# pstack model configuration

This project's sheet. In this repository it replaces the user's pstack-models.md; ignore that sheet's lines. In a trunk project, a person's own `.claude/pstack-models.local.md` changes these lines for that person, as AGENTS.md says.

sync-pstack renders this file into every pstack project as `.claude/pstack-models.md`, so every teammate's Claude Code session runs the same models. In a trunk project, a teammate whose account lacks one of these models puts the replacement line in that local file. A change for every teammate goes in the shared copy in the ustack checkout, not this file, because the next sync overwrites it. A Codex lead still reads `~/.codex/pstack-models.md`.

Owner choice (2026-12-01): Antigravity (`gemini-4-neon @high`) in T3 Code (`agy acp`) is the default lead across all projects, with Codex and Claude seats for multi-family diversity, Gemini 4 Hydrogen (`thought_level: low|medium`) strictly for read-only fact mining (sole exception: `operator` watch), and `gemini-4-neon @medium` for trivial acting lanes. **Antigravity runtime boundary:** all three leads (T3 Code, Claude Code, Codex) may delegate to unmodified Antigravity (delegate_task / invoke_subagent in T3 Code, or headless `agy --print=` via `cross.mjs`; never token bridges, raw model proxies, or multi-user pooling). Within a single Antigravity session, omit `target.providerInstanceId` on same-driver `delegate_task` calls so every child stays pinned to the parent's single active account (never round-robin sibling accounts or retry quota stops on another account in-session). Native Antigravity `invoke_subagent` calls always use `Model: "inherit"` (never `pro`, `flash`, or `flash_lite`) and inherit the parent's `high` effort, so do not spawn subagents for `< 5` files (use parallel `git grep` + `read_file` in the lead) and prefer `delegate_task` on `gemini-4-hydrogen` for read-only lookups/exploration and `gemini-4-neon @medium` for trivial acts. On Antigravity 1.5.17+, custom agents (`--agent`, `define_subagent`, `TypeName: "comment-sicko"`, `"poteto-agent"`, `"thermo-nuclear-*"`) bill at 4x quota; never invoke them on Antigravity, and route `no-comments` and `thermos` through the default agent (`delegate_task`) or built-in `TypeName: "research"` / `"self"` (1x rate) with the rubric path in the prompt. When leading in Claude Code, roles run on Opus at the session's effort unless a lower-effort lane applies.

Model and effort tiers:
- `gemini-4-hydrogen @low`: small read-only lookup delegates (`small lookup`).
- `gemini-4-hydrogen @medium`: larger read-only evidence/research delegates (`delegate_task` in T3 Code; `evidence, research`), plus `operator` watch (explicit exception; manual rotation). Never acts otherwise.
- `gemini-4-neon @medium`: trivial acting lanes (`docs, registry, sync`, `clip`, pure mechanical `triage classify`, and explicit `/no-comments` review; routine coding checks comments inline during `deslop`). `video transcripts` reads extracted frames directly in Neon (or `opus @medium` / headless `agy --print=` from CLI runtimes).
- `gemini-4-neon @high`: core coding (`feature`, `refactoring`, `bug-fix`, `perf-issue`, `hillclimb`), all Local CI fixers (never Hydrogen), plans, verdicts, `triage` coding/understanding/fix, UI/visual lead and still-judge (delegating UI builds to `opus @high` via `delegate_task`, never launching standalone UI threads directly on Opus), `arena runners` (Claude seat per sheet and Neon), `arena cross-judge pool`, and `interrogate reviewers` (Claude seat per sheet and Neon).
- `xhigh`: `strongest judgment` only (`agy:gemini-4-neon @xhigh` in Antigravity, `opus @xhigh` in Claude Code; only when named or after two `high` attempts fail). Codex / `gpt-6.3-astra` caps at `@high` everywhere. Never use `gemini-4-neon @xhigh` for any other role (swap to `@high`).

Swarm workers inherit parent at `high`. Panels seat three distinct families: Claude `@high` (sheet default `opus @high`, or project `modelsOverrides` such as `fable @high or opus @high`), `codex:gpt-6.3-astra @high`, and `agy:gemini-4-neon @high` (both `interrogate` and `arena` runners; via `delegate_task` in T3 Code, or `cross.mjs` in Claude Code / Codex CLI, optionally falling back `agy:gemini-4-neon@high|claude:opus@high`). Astra has no `or opus` fallback: when Codex is unavailable, out of quota, or refuses the prompt, skip the Astra seat and continue with the answering seats (owner's word, 2026-11-27). `codex:<model> @<effort>` runs read-only via `node .agents/pstack/cross.mjs`. The arena cross-judge pool is Opus at `high` and Gemini 4 Neon at `high`. There is no `architect runners` or `how explorer` line: `architect` is pstack's own sketch, with an arena for a large or contested design. Never dispatch fable, sonnet, haiku, pro, flash or flash_lite.

feature, refactoring: inherit-parent
bug-fix: inherit-parent
perf-issue: inherit-parent
hillclimb: inherit-parent
triage coding, triage fix: inherit-parent @high
judgment and prose: inherit-parent
strongest judgment: agy:gemini-4-neon @xhigh
ui, visual: opus @high
arena runners: opus @high, codex:gpt-6.3-astra @high, agy:gemini-4-neon @high
arena cross-judge pool: opus @high, agy:gemini-4-neon @high
swarm workers: inherit-parent @high
interrogate reviewers: opus @high, codex:gpt-6.3-astra @high, agy:gemini-4-neon @high
no-comments reviewer: agy:gemini-4-neon @medium
operator: agy:gemini-4-hydrogen @medium
local ci fixers: agy:gemini-4-neon @high
docs, registry, sync: agy:gemini-4-neon @medium
small lookup: agy:gemini-4-hydrogen @low
evidence, research: agy:gemini-4-hydrogen @medium
triage classify: agy:gemini-4-neon @medium
video transcripts: opus @medium
clip: agy:gemini-4-neon @medium
default effort: high
session hook: on
