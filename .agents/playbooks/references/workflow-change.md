# Changing agent instructions, commands or tooling

- **Keep every method:** verify every changed route works end-to-end; trace 1 intended and 1 out-of-scope request.
- **Playbook `when:` edits:** re-run `sync-pstack.mjs apply .` from `udecode/ustack` so `AGENTS.md` matches.
- **Skill ownership:** keep only `kitcn` (generated from `packages/kitcn/skills/kitcn`) and `verify` in this repo; shared workflows belong in `udecode/ustack`.
