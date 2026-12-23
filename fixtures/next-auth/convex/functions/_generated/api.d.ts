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
import type * as generated_auth from "../generated/auth.js";
import type * as generated_server from "../generated/server.js";
import type * as messages from "../messages.js";

import type {
  FunctionReference,
  FilterApi,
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
    auth: {
      consumeOne: FunctionReference<"mutation", "internal", { input: { model: string; where?: Array<any> } }, any>;
      count: FunctionReference<"query", "internal", { model: string; where?: Array<{ connector?: "AND" | "OR"; field: string; mode?: "sensitive" | "insensitive"; operator?: "lt" | "lte" | "gt" | "gte" | "eq" | "in" | "not_in" | "ne" | "contains" | "starts_with" | "ends_with"; value: string | number | boolean | Array<string> | Array<number> | null }> }, any>;
      create: FunctionReference<"mutation", "internal", { input: { data: any; model: string }; select?: Array<string> }, any>;
      deleteMany: FunctionReference<"mutation", "internal", { input: { model: string; where?: Array<any> }; paginationOpts: { numItems: number; cursor: string | null; endCursor?: string | null; id?: number; maximumRowsRead?: number; maximumBytesRead?: number } }, any>;
      deleteOne: FunctionReference<"mutation", "internal", { input: { model: string; where?: Array<any> } }, any>;
      findMany: FunctionReference<"query", "internal", { join?: any; limit?: number; model: string; offset?: number; paginationOpts: { numItems: number; cursor: string | null; endCursor?: string | null; id?: number; maximumRowsRead?: number; maximumBytesRead?: number }; select?: Array<string>; sortBy?: { direction: "asc" | "desc"; field: string }; where?: Array<{ connector?: "AND" | "OR"; field: string; mode?: "sensitive" | "insensitive"; operator?: "lt" | "lte" | "gt" | "gte" | "eq" | "in" | "not_in" | "ne" | "contains" | "starts_with" | "ends_with"; value: string | number | boolean | Array<string> | Array<number> | null }> }, any>;
      findOne: FunctionReference<"query", "internal", { join?: any; model: string; select?: Array<string>; where?: Array<{ connector?: "AND" | "OR"; field: string; mode?: "sensitive" | "insensitive"; operator?: "lt" | "lte" | "gt" | "gte" | "eq" | "in" | "not_in" | "ne" | "contains" | "starts_with" | "ends_with"; value: string | number | boolean | Array<string> | Array<number> | null }> }, any>;
      getLatestJwks: FunctionReference<"action", "internal", {}, any>;
      incrementOne: FunctionReference<"mutation", "internal", { input: { increment: Record<string, number>; model: string; set?: Record<string, any>; where?: Array<{ connector?: "AND" | "OR"; field: string; mode?: "sensitive" | "insensitive"; operator?: "lt" | "lte" | "gt" | "gte" | "eq" | "in" | "not_in" | "ne" | "contains" | "starts_with" | "ends_with"; value: string | number | boolean | Array<string> | Array<number> | null }> } }, any>;
      rotateKeys: FunctionReference<"action", "internal", {}, any>;
      updateMany: FunctionReference<"mutation", "internal", { input: { model: string; update: any; where?: Array<any> }; paginationOpts: { numItems: number; cursor: string | null; endCursor?: string | null; id?: number; maximumRowsRead?: number; maximumBytesRead?: number } }, any>;
      updateOne: FunctionReference<"mutation", "internal", { input: { model: string; update: any; where?: Array<any> } }, any>;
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
