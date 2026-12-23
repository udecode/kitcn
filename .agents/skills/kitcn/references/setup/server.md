## 5. Core Backend

For production bootstrap, start in the CLI Registry: use `npx kitcn@latest init -t <next|expo|start|vite> --yes` for the shortest fresh local path, `npx kitcn@latest init --yes` to adopt the current app and finish the first local Convex bootstrap in one command, and `bunx kitcn add <plugin>` for feature layers. This file is the manual backend wiring reference.

### 5.1 Define schema and relations

**Create:** `convex/functions/schema.ts`

```ts
import {
  boolean,
  convexTable,
  defineSchema,
  index,
  text,
  timestamp,
} from "kitcn/orm";

export const user = convexTable(
  "user",
  {
    name: text().notNull(),
    email: text().notNull(),
    emailVerified: boolean().notNull(),
    image: text(),
    createdAt: timestamp().notNull().defaultNow(),
    updatedAt: timestamp().notNull(),
    role: text(),
    banned: boolean(),
    banReason: text(),
    banExpires: timestamp(),
  },
  (t) => [index("email").on(t.email)]
);

export const session = convexTable(
  "session",
  {
    token: text().notNull(),
    userId: text()
      .references(() => user.id, { onDelete: "cascade" })
      .notNull(),
    expiresAt: timestamp().notNull(),
    createdAt: timestamp().notNull().defaultNow(),
    updatedAt: timestamp().notNull(),
    ipAddress: text(),
    userAgent: text(),
    impersonatedBy: text(),
  },
  (t) => [index("token").on(t.token), index("userId").on(t.userId)]
);

export const account = convexTable(
  "account",
  {
    accountId: text().notNull(),
    providerId: text().notNull(),
    userId: text()
      .references(() => user.id, { onDelete: "cascade" })
      .notNull(),
    accessToken: text(),
    refreshToken: text(),
    idToken: text(),
    accessTokenExpiresAt: timestamp(),
    refreshTokenExpiresAt: timestamp(),
    scope: text(),
    password: text(),
    createdAt: timestamp().notNull().defaultNow(),
    updatedAt: timestamp().notNull(),
  },
  (t) => [index("accountId").on(t.accountId), index("userId").on(t.userId)]
);

export const verification = convexTable(
  "verification",
  {
    identifier: text().notNull(),
    value: text().notNull(),
    expiresAt: timestamp().notNull(),
    createdAt: timestamp().notNull().defaultNow(),
    updatedAt: timestamp().notNull(),
  },
  (t) => [index("identifier").on(t.identifier)]
);

export const jwks = convexTable("jwks", {
  publicKey: text().notNull(),
  privateKey: text().notNull(),
  createdAt: timestamp().notNull().defaultNow(),
});

export const project = convexTable(
  "project",
  {
    name: text().notNull(),
    ownerId: text()
      .references(() => user.id, { onDelete: "cascade" })
      .notNull(),
    createdAt: timestamp().notNull().defaultNow(),
    updatedAt: timestamp().notNull(),
  },
  (t) => [index("ownerId_updatedAt").on(t.ownerId, t.updatedAt)]
);

export const tables = { user, session, account, verification, jwks, project };

export default defineSchema(tables, {
  strict: false,
}).relations((r) => ({
  user: {
    projects: r.many.project(),
    sessions: r.many.session(),
    accounts: r.many.account(),
  },
  project: {
    owner: r.one.user({ from: r.project.ownerId, to: r.user.id }),
  },
  session: {
    user: r.one.user({ from: r.session.userId, to: r.user.id }),
  },
  account: {
    user: r.one.user({ from: r.account.userId, to: r.user.id }),
  },
}));
```

### 5.1.1 Reserved index fields (important)

Do not index `createdAt` directly in kitcn ORM examples.
`createdAt` maps to Convex internal `_creationTime`, and explicit indexes on it can fail.
Prefer `updatedAt` (or a dedicated sortable field) for custom index definitions.

### 5.2 Attach ORM once (`ctx.orm`)

Do **not** create `convex/lib/orm.ts`.
`convex/functions/generated/` directory is generated and is the canonical server contract.
It includes `initCRPC` (from `generated/server`) and ORM helpers when schema relations metadata exists.
If you are not using codegen, use manual `initCRPC` from `kitcn/server` with `.dataModel()` and optional `.context()`.

Why this shape:

1. `orm.with(ctx)` preserves query vs mutation capabilities in type space.
2. It avoids common setup-time type failures like missing `insert`/`update` on `ctx.orm` in mutation handlers.

### 5.3 Initialize cRPC and procedure builders

**Create:** `convex/lib/crpc.ts`

```ts
import { initCRPC } from "../functions/generated/server";

const c = initCRPC
  .meta<{
    // Reserved for auth phase; do not implement auth logic yet.
    auth?: "optional" | "required";
    role?: "admin";
    ratelimit?: string;
  }>()
  .create();

// Phase 1 baseline: public + private only.
// Do not add auth-aware builders until Section 6.9 and Section 11.3 pass.
export const publicQuery = c.query;
export const publicAction = c.action;
export const publicMutation = c.mutation;

export const privateQuery = c.query.internal();
export const privateMutation = c.mutation.internal();
export const privateAction = c.action.internal();

export const publicRoute = c.httpAction;
export const router = c.router;
```

Phase ordering rule:

1. Keep this non-auth baseline until Section 11.2 fully passes.
2. Only then replace this file with the auth-aware variant in Section 6.9, and add
   `convex/lib/crpc-action.ts` from Section 6.9.1 if the app has authenticated actions.

### 5.4 Shared API/type helpers (generated)

Do **not** create `convex/shared/api.ts` manually.
It is generated by `kitcn dev`.

Generated exports include:

1. `api` (typed procedure leaves + metadata)
2. `Api`, `ApiInputs`, `ApiOutputs`
3. `TableName`, `Select`, `Insert` (when `schema.ts` exports `tables`)

Consume these from `@convex/api` on app/client side.
Within Convex backend files, import server context/ORM helpers from `../functions/generated/server`.

### 5.5 Start dev/codegen

Run:

```bash
bunx kitcn dev
```

If this requires interactive Convex setup, let `bunx kitcn dev` drive it first. Use `bunx convex init` only when you need to resolve deployment targeting separately.
Do not fake generated files.

Automation/non-interactive path:

1. Run `npx kitcn@latest init --yes` when you want scaffold or adoption plus the one-shot local Convex bootstrap in one command.
2. Run `bunx kitcn verify` when you want a non-interactive local runtime proof in the current app. Stop any long-running local backend first. It reuses an existing local deployment when one is already configured, and lets Convex create anonymous local state when no local deployment is configured.
3. Confirm the generated runtime exists in `convex/functions/generated/server.ts`.
4. Then run `bunx kitcn dev` for ongoing codegen/API refresh.

Local deployment storage: New local and anonymous deployments store state under `.convex/` in the project root.

This generates:

- `convex/functions/_generated/*`
- `convex/functions/generated/` directory
- `convex/shared/api.ts`

Everything under `convex/functions/generated/` is codegen-owned. Never edit it,
and never hand-repair it. `convex/functions/generated/server.ts` is rewritten
from the schema before codegen reads any app module.

`convex/functions/generated/procedure-names.gen.ts` holds the procedure-name
lookup. It is the only generated output that depends on scanning procedures, so
only default-scope runs rebuild it; `kitcn codegen --scope auth|orm` preserves
the recorded lookup.

For CI, use `bunx kitcn codegen --check --json` to compare kitcn outputs
without writes, backend codegen, auth sync or bootstrap. Drift exits nonzero.
Read `created`, `updated`, `deleted`, `unchanged` (repo-relative paths), and
optional `error`. With `--json` alone, codegen still writes files and runs the
backend.

Agent command policy:

1. Default to `bunx kitcn dev`.
2. `kitcn dev` already runs codegen/API generation.
3. Do not run `bunx kitcn codegen` as a separate default step.
4. Use `bunx kitcn verify` for one-shot local runtime proof in CI or agent runs, with any long-running local backend stopped first.
5. Use manual `bunx kitcn codegen` only as fallback when `kitcn dev` cannot be run and backend is already active.
6. Use `bunx kitcn insights` for cloud-deployment debugging; it forwards to the upstream Convex insights CLI.
7. Use `bunx kitcn run --inline-query 'await ctx.db.query("messages").take(5)'` for quick readonly database inspection.
8. Use `bunx kitcn deployment create "$(git branch --show-current)" --type dev --select` when a branch needs its own shared cloud dev deployment.
9. Use `bunx kitcn env default set ... --type <dev|preview|prod>` before creating deployments that should start with shared env defaults.
10. Use Convex `ctx.meta` APIs directly inside functions. Do not add kitcn wrappers for function metadata or transaction metrics.

One-time codegen (optional; use only when `kitcn dev` is not running):

```bash
bunx kitcn codegen
```

Codegen runtime rule:

1. Write-mode `kitcn codegen` still requires a configured Convex deployment (`--check` runs without one).
2. If you need a runtime proof without a long-running dev session, use `bunx kitcn verify`.
3. If you see `Local backend isn't running`, use `bunx kitcn verify` instead of hand-holding a second terminal.

### 5.6 Import rules (hard requirement)

Never use lazy imports (`await import(...)`) in Convex code.

Rules:

1. Convex files (`convex/functions/**`, `convex/lib/**`, `convex/routers/**`) must use static imports only.
2. If generated modules are missing (`_generated/*`, `@convex/api`), stop and run `bunx kitcn dev` first.
3. Do not work around missing generated files with dynamic imports.

## 9. Optional Modules Setup (Feature Gates)

Enable only selected modules.

### 9.0 Component composition rule (`convex/functions/convex.config.ts`)

When components are enabled, register them in one `defineApp()` file:

```ts
import { defineApp } from "convex/server";
import myComponent from "some-component/convex.config";

const app = defineApp();

app.use(myComponent);

export default app;
```

### 9.1 RLS gate

Use `rlsPolicy` on ORM tables, evaluate through ORM context:

```ts
import { convexTable, id, rlsPolicy, text, eq } from "kitcn/orm";

export const secret = convexTable.withRLS(
  "secret",
  {
    ownerId: id("user").notNull(),
    value: text().notNull(),
  },
  (t) => [
    rlsPolicy("read_own", {
      for: "select",
      using: (ctx) => eq(t.ownerId, ctx.viewerId),
    }),
  ]
);
```

### 9.2 Schema triggers gate

```ts
import { convexTable, defineTriggers, text } from "kitcn/orm";

const triggers = defineTriggers(relations, {
  post: {
    change: async (change, ctx) => {
      if (change.operation === "delete") return;
      // side effects here
    },
  },
});
```

Trigger guardrails:

1. Keep trigger work bounded and idempotent.
2. Avoid trigger chains that re-query/rewrite the same hot table rows during seed/init flows.
3. If `internal.seed.seed` or `internal.init.default` hangs, move counter/invariant sync into explicit mutation helpers and seed reconciliation.

### 9.3 Aggregates gate

Declare `aggregateIndex` and/or `rankIndex` in table definitions. Backfill runs automatically via `kitcn dev`.

```ts
// convex/functions/schema.ts
const postLikes = convexTable(
  "postLikes",
  { postId: text().notNull(), userId: text().notNull() },
  (t) => [aggregateIndex("by_post").on(t.postId)]
);

const scores = convexTable(
  "scores",
  { gameId: text().notNull(), score: integer().notNull() },
  (t) => [
    rankIndex("leaderboard")
      .partitionBy(t.gameId)
      .orderBy({ column: t.score, direction: "desc" }),
  ]
);
```

No trigger wiring needed — `aggregateIndex` and `rankIndex` are maintained automatically by the ORM.

If Aggregates are **disabled**, remove `aggregateIndex`/`rankIndex` declarations from table definitions and re-run `bunx kitcn verify`.

### 9.4 Rate limiting gate

Use the built-in package module (no component registration):

```bash
bun add kitcn
```

`aggregateExtension` and `migrationExtension` are builtin in `defineSchema`.
Rate limiting is opt-in: scaffold the full starter once.

```bash
bunx kitcn add ratelimit
```

This creates `convex/lib/plugins/ratelimit/schema.ts`, `convex/lib/plugins/ratelimit/plugin.ts`, `convex/functions/plugins/ratelimit.ts`, and registers `ratelimitExtension()` in `convex/functions/schema.ts`.

```ts
import { defineSchema } from "kitcn/orm";
import { ratelimitExtension } from "../lib/plugins/ratelimit/schema";

export default defineSchema(tables).extend(ratelimitExtension());
```

Create `convex/lib/plugins/ratelimit/plugin.ts` and call `ratelimit.middleware()` from mutation builders. Use the default bucket for normal writes; the starter's `interactive` bucket demonstrates a named `.meta({ ratelimit: ... })` override. Rename or remove it to match the application. Runtime accounting (`shards`, `check()`, snapshots, read accuracy) lives in `features/ratelimit.md`.

Use `RatelimitPlugin` from `kitcn/ratelimit`:

```ts
import {
  type LimitRequest,
  MINUTE,
  Ratelimit,
  RatelimitPlugin,
  SECOND,
} from "kitcn/ratelimit";
import type { MutationCtx } from "../../../functions/generated/server";

const fixed = (rate: number) => Ratelimit.fixedWindow(rate, MINUTE);

export const ratelimitBuckets = {
  default: {
    public: fixed(30),
    free: fixed(60),
    premium: fixed(200),
  },
  interactive: {
    public: Ratelimit.fixedWindow(3, 30 * SECOND),
    free: Ratelimit.fixedWindow(3, 30 * SECOND),
    premium: Ratelimit.fixedWindow(3, 30 * SECOND),
  },
} as const;

type RatelimitTier = keyof (typeof ratelimitBuckets)["default"];
export type RatelimitBucket = keyof typeof ratelimitBuckets;

type RatelimitUser = {
  id: string;
  isAdmin?: boolean;
  plan?: "premium" | "team" | null;
};

type RatelimitCtx = MutationCtx & {
  user?: RatelimitUser | null;
};

type RatelimitMeta = {
  ratelimit?: RatelimitBucket;
};

export function getUserTier(user: RatelimitUser | null): RatelimitTier {
  if (!user) return "public";
  if (user.isAdmin || user.plan) return "premium";
  return "free";
}

async function getRequestSignals(ctx: RatelimitCtx) {
  const { ip, userAgent } = await ctx.meta.getRequestMetadata();

  return {
    ...(ip ? { ip } : {}),
    ...(userAgent ? { userAgent } : {}),
  };
}

function getRequestIdentifier(
  user: RatelimitUser | null,
  signals: LimitRequest | undefined
) {
  if (user) return user.id;
  return signals?.ip ? `ip:${signals.ip}` : "ip:unknown";
}

export const ratelimit = RatelimitPlugin.configure({
  buckets: ratelimitBuckets,
  getBucket: ({ meta }: { meta: RatelimitMeta }) => meta.ratelimit ?? "default",
  getUser: ({ ctx }: { ctx: RatelimitCtx }) => ctx.user ?? null,
  getTier: getUserTier,
  getSignals: ({ ctx }: { ctx: RatelimitCtx }) => getRequestSignals(ctx),
  getIdentifier: ({
    user,
    signals,
  }: {
    user: RatelimitUser | null;
    signals: LimitRequest | undefined;
  }) => getRequestIdentifier(user, signals),
  prefix: ({ bucket, tier }) => `ratelimit:${bucket}:${tier}`,
  failureMode: "closed",
  enableProtection: true,
  denyListThreshold: 30,
});
```

Use `ctx.meta.getRequestMetadata()` on Convex 1.38.0+ for IP/user-agent signals in mutation rate limits. Convex also exposes this metadata in actions; route action-side enforcement through a mutation when database-backed ratelimit state is required.

The identifier is the partition key: every request resolving to the same string shares one budget and one `ratelimitState` document. Never key unauthenticated traffic to a constant — `fixedWindow(30, MINUTE)` under a constant identifier is 30 req/min for the whole deployment, and 30 consecutive denials arm a 24 h deny-list block against that constant. `getSignals` runs once per request, before `getIdentifier`, so keying on `signals.ip` costs no extra syscall.

Plan for the two consequences: shared NAT/CGNAT addresses share a budget, and calls without request metadata all land on `ip:unknown`. One `ratelimitState` row exists per identifier per `bucket:tier`; run the scaffolded `plugins/ratelimit:cleanup` private mutation on demand, with `olderThanMs` longer than every configured rate-limit window, and repeat while it returns `hasMore: true`.

`RatelimitPlugin.configure` also forwards `failureMode`, `timeout`, `enableProtection`, `denyListThreshold`, `denyList`, `dynamicLimits`, and `ephemeralCache` to the limiter.

### 9.5 Scheduling gate

Create `convex/functions/crons.ts` with `cronJobs()` and use `caller.schedule.now/after/at` in mutations/actions for delayed procedure jobs (`ctx.scheduler.*` only for raw `internal.*` functions).

### 9.6 HTTP router gate

If REST endpoints are needed, add cRPC route builders and register routers in `convex/functions/http.ts`; consume via `crpc.http.*` client proxies.

### 9.7 Email + Resend gate

Install packages:

```bash
bun add @kitcn/resend
```

`kitcn add resend` scaffolds `convex/lib/plugins/resend/schema.ts` and registers `resendExtension()` in `convex/functions/schema.ts`.

If `paths.env` is missing, the add flow also bootstraps `convex/lib/get-env.ts`, writes `paths.env` into `kitcn.json`, and adds resend env fields there. The schema keeps `RESEND_API_KEY` optional for local dev flow, and the add command reminds you to set it in `convex/.env` before sending email. Webhook secret and default sender stay optional.

```ts
import { resendExtension } from "../lib/plugins/resend/schema";

export default defineSchema(tables).extend(resendExtension());
```

Scaffold resend runtime + helpers:

```bash
bunx kitcn add resend
```

Recommended files for this gate:

- `convex/functions/plugins/resend.ts`
- `convex/functions/plugins/email.tsx`
- `convex/lib/plugins/resend/plugin.ts`
- `convex/lib/plugins/resend/webhook.ts`
- `convex/lib/plugins/resend/crons.ts`

If `plugins/email.tsx` is selected, install React Email deps:

```bash
bun add @react-email/components @react-email/render react-email react react-dom
```
