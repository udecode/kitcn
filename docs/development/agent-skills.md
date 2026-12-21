# kitcn agent skills

This repository runs on `pstack@pstack-claude` (`v1.0.0`, pinned in [`.claude/settings.json`](../../.claude/settings.json)) with shared overrides synced from `udecode/ustack` (`sync-pstack`) and project laws in [AGENTS.md](../../AGENTS.md).

## Installed project skills

| Skill | Owner / Job |
| --- | --- |
| [kitcn](../../.agents/skills/kitcn/SKILL.md) | Published end-user skill (source in `packages/kitcn/skills/kitcn/**`; synced by `bun tooling/sync-kitcn-skill.ts`) |
| [verify](../../.agents/skills/verify/SKILL.md) | Proof driver for packages, CLI, scaffolds, scenarios, Concave, `www`, `example`, and auth lanes |

## Edit rules

- Edit the published skill in `packages/kitcn/skills/kitcn/**`, never `.agents/skills/kitcn/**`.
- Edit `verify` directly in `.agents/skills/verify/SKILL.md`.
- Run `bun tooling/sync-kitcn-skill.ts` (also runs on `bun install`) to sync `.agents/skills/kitcn` and `.claude/skills/*` symlinks.
- Shared pstack overrides in `AGENTS.md` and `.agents/pstack/` are managed by `sync-pstack` (`autoSync: false` by default; name this repo explicitly to resync). Retired commands stay blocked by `dropped` in [`.agents/pstack.json`](../../.agents/pstack.json).
