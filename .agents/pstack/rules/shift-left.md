# Shift Left

- **Shift Left.** Catch architecture, invariant, and verification defects before multi-wave edits or landing.
  - **Front-load design:** finish primary-source SOTA research, target architecture, and budget or invariant math before multi-wave implementation rather than repairing large diffs afterward.
  - **Front-load gates:** encode recurring async-CI, cross-browser, and perf failure modes as fast pre-land gates or canaries (`verify` or repo check scripts, within `tests.md`'s fast land-check cap) rather than relying on post-land CI auto-reverts or closeout passes.
