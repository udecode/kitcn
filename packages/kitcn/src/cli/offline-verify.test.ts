import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  discoverConvexEntryModules,
  inspectIsolateModuleAst,
  inspectUseNodeDirective,
  verifyConvexApiDtsModules,
  verifyConvexBundleOffline,
} from './offline-verify';

function mkTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'kitcn-offline-verify-'));
}

function writeFile(filePath: string, content: string) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

describe('cli/offline-verify', () => {
  test('inspectUseNodeDirective detects top-level prologue only', () => {
    expect(
      inspectUseNodeDirective('a.ts', "'use node';\nexport const x = 1;")
        .hasUseNode
    ).toBe(true);
    expect(
      inspectUseNodeDirective('b.ts', 'export const x = "use node";').hasUseNode
    ).toBe(false);
    expect(
      inspectUseNodeDirective(
        'c.ts',
        'export function f() { "use node"; return 1; }'
      ).hasUseNode
    ).toBe(false);
  });

  test('inspectIsolateModuleAst fails on top-level await and warns on unguarded Node globals', () => {
    const topAwait = inspectIsolateModuleAst(
      'convex/a.ts',
      'export const data = await Promise.resolve(1);\n'
    );
    expect(topAwait.violations).toHaveLength(1);
    expect(topAwait.violations[0]?.message).toContain('Top-level await');

    const topForAwait = inspectIsolateModuleAst(
      'convex/b.ts',
      'for await (const x of []) { void x; }\n'
    );
    expect(topForAwait.violations).toHaveLength(1);
    expect(topForAwait.violations[0]?.message).toContain('for await');

    const unguardedBuffer = inspectIsolateModuleAst(
      'convex/c.ts',
      'export const encode = (s: string) => Buffer.from(s).toString("base64");\n'
    );
    expect(unguardedBuffer.violations).toEqual([]);
    expect(unguardedBuffer.warnings).toHaveLength(1);
    expect(unguardedBuffer.warnings[0]?.message).toContain('"Buffer"');

    const processNonEnv = inspectIsolateModuleAst(
      'convex/d.ts',
      'export const dir = () => process.cwd();\n'
    );
    expect(processNonEnv.violations).toEqual([]);
    expect(processNonEnv.warnings).toHaveLength(1);
    expect(processNonEnv.warnings[0]?.message).toContain('"process"');

    // Guarded, shadowed, process.env, and type-only references produce no violations or warnings.
    const safeModule = inspectIsolateModuleAst(
      'convex/safe.ts',
      `
      export type BufType = Buffer;
      export const envVal = () => process.env.MY_VAR;
      export const asyncOk = async () => await Promise.resolve(1);
      export const guarded = (s: string) =>
        typeof Buffer !== 'undefined' ? Buffer.from(s).toString('base64') : s;
      export const earlyReturn = (s: string) => {
        if (typeof Buffer === 'undefined') return s;
        return Buffer.from(s).toString('base64');
      };
      export const shadowed = (Buffer: { from: (v: string) => string }, s: string) =>
        Buffer.from(s);
      `
    );
    expect(safeModule.violations).toEqual([]);
    expect(safeModule.warnings).toEqual([]);
  });

  test('verifyConvexBundleOffline exits 0 with warning for Buffer.from inside a non-"use node" function body', async () => {
    const dir = mkTempDir();
    try {
      writeFile(
        path.join(dir, 'convex.json'),
        JSON.stringify({ functions: 'convex/functions' })
      );
      writeFile(
        path.join(dir, 'convex', 'functions', 'helper.ts'),
        'export const toBase64 = (s: string) => Buffer.from(s).toString("base64");\n'
      );

      const res = await verifyConvexBundleOffline({ root: dir });
      expect(res.ok).toBe(true);
      expect(res.exitCode).toBe(0);
      expect(res.errors).toEqual([]);
      expect(res.warnings).toHaveLength(1);
      expect(res.warnings[0]?.message).toContain('"Buffer"');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('verifyConvexBundleOffline passes clean V8 isolate + "use node" + async_hooks fixture', async () => {
    const dir = mkTempDir();
    try {
      writeFile(
        path.join(dir, 'convex.json'),
        JSON.stringify({ functions: 'convex/functions' })
      );
      writeFile(
        path.join(dir, 'convex', 'functions', 'schema.ts'),
        'export default { tables: {} };\n'
      );
      writeFile(
        path.join(dir, 'convex', 'functions', 'auth.config.ts'),
        'export default { providers: [] };\n'
      );
      writeFile(
        path.join(dir, 'convex', 'functions', 'todos.ts'),
        `import { AsyncLocalStorage } from 'node:async_hooks';
export const als = new AsyncLocalStorage();
export const list = () => [];
`
      );
      writeFile(
        path.join(dir, 'convex', 'functions', 'nodeAction.ts'),
        `'use node';
import crypto from 'node:crypto';
export const hash = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
`
      );

      const res = await verifyConvexBundleOffline({ root: dir });
      expect(res.ok).toBe(true);
      expect(res.exitCode).toBe(0);
      expect(res.isolateEntries).toBe(1);
      expect(res.nodeEntries).toBe(1);
      expect(res.specialEntries).toEqual([
        'convex/functions/schema.ts',
        'convex/functions/auth.config.ts',
      ]);
      expect(res.errors).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('verifyConvexBundleOffline rejects Node builtins, isolate -> "use node" imports, invalid paths, and "use node" in http/schema', async () => {
    const dir = mkTempDir();
    try {
      writeFile(
        path.join(dir, 'convex.json'),
        JSON.stringify({ functions: 'convex/functions' })
      );
      writeFile(
        path.join(dir, 'convex', 'functions', 'schema.ts'),
        "'use node';\nexport default {};\n"
      );
      writeFile(
        path.join(dir, 'convex', 'functions', 'http.ts'),
        "'use node';\nexport default {};\n"
      );
      writeFile(
        path.join(dir, 'convex', 'functions', 'bad-name.ts'),
        'export const x = 1;\n'
      );
      writeFile(
        path.join(dir, 'convex', 'functions', 'nodeOnly.ts'),
        "'use node';\nexport const helper = () => 1;\n"
      );
      writeFile(
        path.join(dir, 'convex', 'functions', 'isolateLeak.ts'),
        `import fs from 'node:fs';
import { helper } from './nodeOnly';
export const bad = () => [fs.existsSync('.'), helper()];
`
      );

      const res = await verifyConvexBundleOffline({ root: dir });
      expect(res.ok).toBe(false);
      expect(res.exitCode).toBe(1);
      expect(res.errors.some((e) => e.kind === 'invalid-path')).toBe(true);
      expect(
        res.errors.some(
          (e) => e.kind === 'runtime-boundary' && e.file?.endsWith('schema.ts')
        )
      ).toBe(true);
      expect(
        res.errors.some(
          (e) => e.kind === 'runtime-boundary' && e.file?.endsWith('http.ts')
        )
      ).toBe(true);
      expect(
        res.errors.some(
          (e) => e.kind === 'runtime-boundary' && e.message.includes('use node')
        )
      ).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('discoverConvexEntryModules rejects reserved _deps/ directory fail-closed', () => {
    const dir = mkTempDir();
    try {
      writeFile(path.join(dir, '_deps', 'chunk.js'), 'export const x = 1;\n');
      expect(() => discoverConvexEntryModules(dir)).toThrow('_deps/');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('verifyConvexApiDtsModules detects missing required modules, stale entries, and import mismatches', () => {
    const dir = mkTempDir();
    try {
      const fnDir = path.join(dir, 'convex', 'functions');
      writeFile(path.join(fnDir, 'todos.ts'), 'export const list = 1;\n');
      writeFile(path.join(fnDir, 'billing.ts'), 'export const pay = 1;\n');
      writeFile(
        path.join(fnDir, 'pureHelper.ts'),
        'export const helper = 1;\n'
      );

      // Clean case: pruned helper module is allowed when not in requiredModules.
      writeFile(
        path.join(fnDir, '_generated', 'api.d.ts'),
        `import type * as billing from "../billing.js";
import type * as todos from "../todos.js";

declare const fullApi: ApiFromModules<{
  billing: typeof billing;
  todos: typeof todos;
}>;
`
      );
      const clean = verifyConvexApiDtsModules({
        root: dir,
        functionsDir: 'convex/functions',
        requiredModules: ['billing', 'todos'],
      });
      expect(clean.ok).toBe(true);

      // Missing billing + stale deleted module + mismatched import target.
      writeFile(
        path.join(fnDir, '_generated', 'api.d.ts'),
        `import type * as oldMod from "../oldMod.js";
import type * as todos from "../wrong.js";

declare const fullApi: ApiFromModules<{
  oldMod: typeof oldMod;
  todos: typeof todos;
}>;
`
      );
      const drifted = verifyConvexApiDtsModules({
        root: dir,
        functionsDir: 'convex/functions',
        requiredModules: ['billing', 'todos'],
      });
      expect(drifted.ok).toBe(false);
      expect(drifted.missing).toEqual(['billing']);
      expect(drifted.stale).toEqual(['oldMod']);
      expect(drifted.importProblems).toHaveLength(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('verifyConvexApiDtsModules supports staticApi: true _generated/api.d.ts shapes', () => {
    const dir = mkTempDir();
    try {
      const fnDir = path.join(dir, 'convex', 'functions');
      writeFile(path.join(fnDir, 'todos.ts'), 'export const list = 1;\n');
      writeFile(
        path.join(fnDir, 'items', 'queries.ts'),
        'export const get = 1;\n'
      );
      writeFile(
        path.join(fnDir, 'generated', 'server.ts'),
        'export const migrationRun = 1;\n'
      );

      writeFile(
        path.join(fnDir, '_generated', 'api.d.ts'),
        `import type { FunctionReference } from "convex/server";
import type { GenericId as Id } from "convex/values";

export declare const api: {
  "items": {
    "queries": {
      "get": FunctionReference<"query", "public", { id: Id<"items"> }, null>,
    },
  },
  "todos": {
    "list": FunctionReference<"query", "public", {}, Array<string>>,
  },
};

export declare const internal: {
  "generated": {
    "server": {
      "migrationRun": FunctionReference<"mutation", "internal", any, any>,
    },
  },
};

export declare const components: {};
`
      );

      const clean = verifyConvexApiDtsModules({
        root: dir,
        functionsDir: 'convex/functions',
        requiredModules: ['generated/server', 'items/queries', 'todos'],
      });
      expect(clean.ok).toBe(true);
      expect(clean.cannotCheck).toBe(false);
      expect(clean.missing).toEqual([]);
      expect(clean.stale).toEqual([]);

      // Missing module + stale deleted module under staticApi.
      writeFile(
        path.join(fnDir, '_generated', 'api.d.ts'),
        `import type { FunctionReference } from "convex/server";

export declare const api: {
  "deletedMod": {
    "run": FunctionReference<"action", "public", {}, null>,
  },
  "todos": {
    "list": FunctionReference<"query", "public", {}, Array<string>>,
  },
};

export declare const internal: {};
export declare const components: {};
`
      );
      const drifted = verifyConvexApiDtsModules({
        root: dir,
        functionsDir: 'convex/functions',
        requiredModules: ['items/queries', 'todos'],
      });
      expect(drifted.ok).toBe(false);
      expect(drifted.cannotCheck).toBe(false);
      expect(drifted.missing).toEqual(['items/queries']);
      expect(drifted.stale).toEqual(['deletedMod']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
