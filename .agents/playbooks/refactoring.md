---
extends: refactoring
when: Audit or simplify kitcn code ownership ("clean up <surface>", "simplify <package>", exports, Convex import graphs, plugins, CLI, scaffolds).
---

# Refactoring

Remove source-backed structural friction (delete, merge, inline, simplify, or split only when earned). Public call shapes go to Verdict/Plan, bugs to Bug fix, closure to Babysit, behavior removals (hard cuts) to Build.

- **Before** "Pin the behavior contract first": set authority (Audit = read-only; Implement = behavior-preserving packets).
- **Replace** "Pin the behavior contract first": run `pstack:how`; pin uncovered behavior with one public-boundary or equivalence test (`tests.md`), or `bun run fixtures:check` for scaffold/codegen refactors (no snapshots).
- **Before** "Name the structure the code is missing": inspect >=5 areas (unless narrowed), test a deletion/merger first, and rank by deletion payoff, navigation cost, interface depth, Convex static-import impact, and `VISION.md` fit.
- **In** "Name the target shape": **split law** overrides size-based splits (including `thermo-nuclear-code-quality-review`). Split only for durable behavior/proof ownership and lower navigation cost; otherwise merge or inline. Reject shallow wrappers, pass-through modules, split ownership, over-broad barrels, and single-adapter layers.
- **In** "Move in small behavior-preserving steps": apply only behavior-neutral packets with narrow owners, unchanged public API/CLI/scaffold output, non-growing Convex function entry static imports, and focused proof; end each packet keep, revert, or quarantine.
- **After** "Confirm the change is worth keeping": stop and hand off when the next move is a public API/architecture choice, needs owner review, hits a `VISION.md` gap, or exhausts candidates.
- **Replace** "Rebase into small ordered commits": land via `node .agents/pstack/land.mjs`, listing cuts and proof in the body.
