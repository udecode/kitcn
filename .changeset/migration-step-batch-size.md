---
"kitcn": patch
---

## Patches

- Fix `kitcn migrate up`, `migrate down`, `deploy` and `dev` so each migration step runs with its own `batchSize`. The CLI sends a batch size only when `--migrations-batch-size` or `batchSize` in the `kitcn.json` migrations config sets one, and a step without `batchSize` runs 128 documents per batch.
