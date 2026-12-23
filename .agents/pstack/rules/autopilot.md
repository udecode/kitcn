# Autopilot

- **Autopilot.** Run to completion without pausing. Classify noticeable calls (`safe`/`look`/`answer`), pick the recommended/most reversible default, record it in `## Defaults` with its reversal word, and proceed.
  - **Hard stops (`## Open questions`):** production deploy/release, pushing `main`, force-pushing a shared branch, deleting non-run data (outside `cleanup`), missing product sign-in during exploration, or an unrunnable sheet model (except skipped Astra seats).
  - **Third plan stop.** Stop before a third plan on one topic (`pages.md`).
  - **Not stops:** held external drafts (`messages.md`), pending external gates, status questions, prototypes/arenas/`architect` (pick winner and proceed unless asked to stop).
  - **Pivots:** if a proven finding breaks the design (except a `time.md` timing miss), pivot now with a replacement plan instead of deferring.
