# Time budget

- **Time budget.** Max 1 hour per command/proof (except `--stress`). `cross.mjs` stops seats after 1,200s idle (or `--timeout`).
  - **Core pool (`proof.mjs`).** Never wait for host load to drop. `land.mjs`, Local CI, and long suites share `proof.mjs`'s core pool (0.5 core/worker, 1 core/worker under `--stress`, 3,600s cap); run routine checks directly.
  - **Slow measurements.** Time one sample first and narrow to fit 1 hour. Log host-load noise as `inconclusive`. Record over-hour soaks in `## Open work` (`owner:`, `stop:`, command, budget) and close claiming only what ran.
- **Timing misses.** A wall-clock miss with flat work counts on new-code input does not pivot non-perf runs: land on correctness proof and record a post-landing re-measure in `## Open work`.
