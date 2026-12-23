---
"kitcn": patch
---

## Features

- Add an opt-in `skipZodArgsValidation` option to `zCustomQuery`, `zCustomMutation`, and `zCustomAction` (default `false`).

## Patches

- Improve ORM context creation performance on large schemas by initializing query table builders lazily on first access.
- Improve server startup and cRPC procedure invocation performance by avoiding redundant callsite stack captures and duplicate Zod argument validation.
- Exclude `.vitest.ts` and `.vitest.tsx` files from codegen scans and avoid eager `matchAll` array allocations in `hasPotentialCodegenExports`.
