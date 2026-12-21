/* eslint-disable */
/**
 * Generated `api` utility with precise types.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx concave codegen`.
 * @module
 */

import type * as generated_aggregate from "../generated/aggregate.js";
import type * as generated_server from "../generated/server.js";
import type * as messages from "../messages.js";
import type * as generated_auth from "../generated/auth.js";

import type {
  FunctionReference,
  FilterApi,
  ApiFromModules,
} from "convex/server";

/**
 * A utility for referencing Convex functions in your app's API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
declare const fullApi: {
  generated: {
    aggregate: {
      aggregateBackfill: FunctionReference<"mutation", "internal", any, any>;
      aggregateBackfillChunk: FunctionReference<"mutation", "internal", any, any>;
      aggregateBackfillStatus: FunctionReference<"query", "internal", any, any>;
    };
    server: {
      migrationCancel: FunctionReference<"mutation", "internal", any, any>;
      migrationRun: FunctionReference<"mutation", "internal", any, any>;
      migrationRunChunk: FunctionReference<"mutation", "internal", any, any>;
      migrationStatus: FunctionReference<"query", "internal", any, any>;
      reset: FunctionReference<"action", "internal", any, any>;
      resetChunk: FunctionReference<"mutation", "internal", { tableName: string; cursor: string | null }, any>;
      scheduledDelete: FunctionReference<"mutation", "internal", any, any>;
      scheduledMutationBatch: FunctionReference<"mutation", "internal", any, any>;
    };
    auth: ApiFromModules<{ auth: typeof generated_auth }>["auth"];
  };
  messages: {
    create: FunctionReference<"mutation", "public", { body: string }, string>;
    list: FunctionReference<"query", "public", {}, Array<{ id: string; body: string; createdAt: any }>>;
  };
};

export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {};
