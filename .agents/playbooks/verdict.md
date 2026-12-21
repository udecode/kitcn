---
extends: investigation
when: Judge any input (`verdict`, "what would you do from <material>", kitcn API/architecture/DX proposal, or "again" after a verdict).
---

# Verdict

Judges whether further work is justified. PRs go to Babysit; lone bug reports go to Bug fix.

## Intake vs Proposal path

- **Intake** (multi-item doc, draft, issue, or idea): split into items and assign one outcome each with session-read evidence: **Bug** (verified P0/P1 repro or failing test; max 10m repro), **Settled** (decided in `VISION.md`, ADR, or tested code), **Stop** (false premise or incumbent wins), **Defer** (named prerequisite), or **Open question** (real owner/API tradeoff). Run no `architect`, panel, or code edits; hand back pushback, item table, and order in the reply (save notes under git-ignored `docs/plans/artifacts/<slug>/`).
- **Proposal path** (single API, architecture, or DX question, or mid-run verdict from Build/Bug fix/Babysit): reconcile history in `docs/{plans,adr,solutions}`, trace owning code + consumers (`example/`, scaffolds, `www/`), check prior art in `..`, test >=2 lanes including the strongest deletion/merger, and return **Stop** (keep incumbent), **Pursue** (1 owner -> continue into Plan + Build), or **Defer** (named evidence gap). If a `VISION.md`/ADR rule blocks the best target, include "the rule is wrong" as a lane.

## Steps

- **Before** "Trace the code the question is about": for the proposal path, search `docs/{plans,adr,solutions}` for prior decisions.
- **In** "Trace the code the question is about": for intake, skip `how` and verify cited spans + governing law directly; for proposals, inspect implementation, types, consumers, and Convex bundle impact (run `pstack:why` before deleting code called a workaround).
- **Replace** "Produce the output": write run notes to `docs/plans/artifacts/<slug>/verdict.md` (commit a dated plan only when continuing into an `api-plan` or on explicit owner ask). Pursue continues into Plan + Build unless stopped; Stop and Defer hand back directly per `writing.md`.
- **Replace** "Apply the **unslop** skill to the reply": write replies clean as drafted; run one `unslop` pass on any committed plan.
