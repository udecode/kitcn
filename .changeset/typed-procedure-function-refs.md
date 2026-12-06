---
"kitcn": minor
---

## Breaking changes

- Remove `CRPCFunctionTypeHint` and `__kitcnTypeHint` from `kitcn/server`. Procedures now return standard Convex `RegisteredQuery`, `RegisteredMutation`, and `RegisteredAction` types directly, so read procedure reference types via `FunctionReferenceFromExport<typeof myProcedure>` or native `internal.*` and `api.*` references from `./_generated/api`.
- Type `z.date()` inputs and outputs as `CRPCWireDate` on raw Convex `FunctionReference` signatures (`internal.*` and `api.*`). Raw Convex callers (`cronJobs()`, Workpool, Workflow, `ctx.scheduler`, `ctx.run*`) bypass cRPC transformers, so pass inline `encodeWire({...})` and wrap results with `decodeWire(...)` from `kitcn/server`. Generated cRPC clients and `create<Module>Caller` / `create<Module>Handler` continue to accept and return `Date` automatically.
- Omit `"staticApi": true` from default `convex.json` configs created by `kitcn init` while keeping `"staticDataModel": true`, so Convex generates dynamic `_generated/api` types by default. Very large backends can still opt into `"staticApi": true` in `convex.json`.

```ts
// Before
import type { CRPCFunctionTypeHint } from "kitcn/server";
import { createGeneratedFunctionReference } from "kitcn/server";

type MyHint = typeof myProcedure.__kitcnTypeHint;

const ref = createGeneratedFunctionReference<
  "query",
  "internal",
  typeof import("./jobs/queue").forDispatch
>("jobs/queue:forDispatch");
await step.runQuery(ref, { jobIds: ["job-1"] });

// After
import type { FunctionReferenceFromExport } from "convex/server";
import { decodeWire, encodeWire } from "kitcn/server";
import { internal } from "./_generated/api";

type MyRef = FunctionReferenceFromExport<typeof myProcedure>;

await step.runQuery(internal.jobs.queue.forDispatch, { jobIds: ["job-1"] });

// For procedures using z.date(), pass encodeWire inline and decodeWire the result:
const overdue = decodeWire(
  await step.runQuery(
    internal.todoInternal.getUsersWithOverdueTodos,
    encodeWire({ hoursOverdue: 24, since: new Date() })
  )
);
```

## Features

- Expose exact argument types, return types, and `public` / `internal` visibility for cRPC procedures on Convex's native `api.*` and `internal.*` from `./_generated/api`, including recursive `JsonValue`, inferred outputs, `.paginated()`, and `'use node'` `.tsx` actions.
- Export `CRPCWireDate`, `EncodeWireDate`, `DecodeWireDate`, and typed `encodeWire` / `decodeWire` helpers from `kitcn/server` for raw Convex `FunctionReference` calls.

## Patches

- Support cold `kitcn codegen` on modules importing `./_generated/api` (`api`, `internal`, and `components`) or calling `encodeWire` / `decodeWire` before Convex codegen runs, and ignore exported `_generated/api` proxy references during module scanning.
- Fix stacked `.input()` type inference so redeclared keys take the latest schema type, matching runtime validation.
- Fix `createGenericCallerFactory` and `createGenericHandlerFactory` type inference for async direct-export procedure resolvers and strict handler function types.
