---
"kitcn": patch
---

## Features

- Add `--table-ids` and `codegen.tableIds` to generate lightweight typed table IDs decoupled from the full data model.
- Add `--contracts` and `codegen.contracts` to generate domain-sharded `.d.ts` API contracts decoupled from backend modules for faster frontend typechecking.
- Add `--offline` to `kitcn codegen` to regenerate outputs locally without a running backend or deploy key.
- Add `--check` to `kitcn codegen` to verify generated outputs and Convex bundle compatibility without modifying repository files.
- Add `--json` and `--silent` to `kitcn codegen` for structured machine-readable output in CI and scripts.
