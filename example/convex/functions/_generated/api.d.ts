/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as _helpers_comment_tree from "../_helpers/comment_tree.js";
import type * as _helpers_member_capacity from "../_helpers/member_capacity.js";
import type * as _helpers_project_access from "../_helpers/project_access.js";
import type * as _helpers_tag_merge from "../_helpers/tag_merge.js";
import type * as admin from "../admin.js";
import type * as aggregateDemo from "../aggregateDemo.js";
import type * as auth from "../auth.js";
import type * as authDemo from "../authDemo.js";
import type * as authDemoData from "../authDemoData.js";
import type * as generated_aggregate from "../generated/aggregate.js";
import type * as generated_auth from "../generated/auth.js";
import type * as generated_server from "../generated/server.js";
import type * as http from "../http.js";
import type * as init from "../init.js";
import type * as items_queries from "../items/queries.js";
import type * as migrationDemo from "../migrationDemo.js";
import type * as migrations_20260906_022807_backfill_project_access from "../migrations/20260906_022807_backfill_project_access.js";
import type * as migrations_20260906_035251_backfill_project_access_members from "../migrations/20260906_035251_backfill_project_access_members.js";
import type * as migrations_manifest from "../migrations/manifest.js";
import type * as organization from "../organization.js";
import type * as ormDemo from "../ormDemo.js";
import type * as plugins_email from "../plugins/email.js";
import type * as plugins_ratelimit from "../plugins/ratelimit.js";
import type * as plugins_resend from "../plugins/resend.js";
import type * as projects from "../projects.js";
import type * as public_ from "../public.js";
import type * as ratelimitDemo from "../ratelimitDemo.js";
import type * as seed from "../seed.js";
import type * as tags from "../tags.js";
import type * as todoComments from "../todoComments.js";
import type * as todoInternal from "../todoInternal.js";
import type * as todos from "../todos.js";
import type * as triggerDemo from "../triggerDemo.js";
import type * as user from "../user.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  "_helpers/comment_tree": typeof _helpers_comment_tree;
  "_helpers/member_capacity": typeof _helpers_member_capacity;
  "_helpers/project_access": typeof _helpers_project_access;
  "_helpers/tag_merge": typeof _helpers_tag_merge;
  admin: typeof admin;
  aggregateDemo: typeof aggregateDemo;
  auth: typeof auth;
  authDemo: typeof authDemo;
  authDemoData: typeof authDemoData;
  "generated/aggregate": typeof generated_aggregate;
  "generated/auth": typeof generated_auth;
  "generated/server": typeof generated_server;
  http: typeof http;
  init: typeof init;
  "items/queries": typeof items_queries;
  migrationDemo: typeof migrationDemo;
  "migrations/20260906_022807_backfill_project_access": typeof migrations_20260906_022807_backfill_project_access;
  "migrations/20260906_035251_backfill_project_access_members": typeof migrations_20260906_035251_backfill_project_access_members;
  "migrations/manifest": typeof migrations_manifest;
  organization: typeof organization;
  ormDemo: typeof ormDemo;
  "plugins/email": typeof plugins_email;
  "plugins/ratelimit": typeof plugins_ratelimit;
  "plugins/resend": typeof plugins_resend;
  projects: typeof projects;
  public: typeof public_;
  ratelimitDemo: typeof ratelimitDemo;
  seed: typeof seed;
  tags: typeof tags;
  todoComments: typeof todoComments;
  todoInternal: typeof todoInternal;
  todos: typeof todos;
  triggerDemo: typeof triggerDemo;
  user: typeof user;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {};
