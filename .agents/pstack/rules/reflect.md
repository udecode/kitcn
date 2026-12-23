# Improve the workflow, Corrections and Agent files

- **Improve the workflow mid-task.** Fix blocking skills, rules, scripts, or helpers immediately in a separate commit. Run `/pstack:reflect` only when asked.
  - **Subtract before adding:** delete dead rules, redundant validators, and overlapping instructions first; keep prose budgets shrinking.
  - **Guard boundaries only:** check real boundaries (config, CLI args, git pushes, PRs, external APIs); never build regex DSLs over agent notes.
  - **Structure replaces prose:** when architecture, types, lint, or a script enforces a rule, delete the replaced prose in the same commit.
  - **Reflect scope:** read the scoped transcript directly; auto-apply only crash/false-refusal helper fixes and net-zero wording cleanups, sending everything else to Backlog (`owner:`, `stop:`). Shared lessons go to `udecode/ustack`.
- **Corrections.** Fix recurring mistakes at the highest level (architecture > types > lint/gate > test > prose). Prove new checks fail on a real past mistake and pass on the fix. Never raise budgets or quarantine tests to turn red green; lint checks exception reason+expiry.
- **Agent files.** Verify usage and end-to-end replacements before cutting skills. Never edit vendor skills; override outside the pstack block. Shared edits go via `sync-pstack` in `udecode/ustack` (`sync-pstack smoke`). Run user-scope `claude plugin` commands from `$HOME`.
