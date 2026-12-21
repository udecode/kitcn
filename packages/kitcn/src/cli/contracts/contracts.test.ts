import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  classifyCompilerResult,
  parseCompilerDiagnostics,
} from './diagnostics';
import {
  emitApiContracts,
  hasTsIgnoredPathSegment,
  resolveCompilerInvocation,
} from './emit';
import { parseApiSurface, renderApiBarrelDts } from './parse';
import {
  CONTRACT_HEADER,
  ELIDED_MARKER_SPECIFIER,
  findContractLeaks,
  hasGeneratedContractHeader,
  rewriteEmittedShardDts,
} from './rewrite';
import { emitTableIds } from './table-ids';

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../..'
);
const KITCN_PKG_ROOT = path.join(REPO_ROOT, 'packages', 'kitcn');
const REPO_NODE_MODULES = path.join(REPO_ROOT, 'node_modules');
const TSC_BIN = path.join(REPO_NODE_MODULES, 'typescript', 'bin', 'tsc');

function mkTempDir(prefix = 'kitcn-contracts-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFile(filePath: string, content: string) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function setupContractFixture(dir: string) {
  fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
  fs.symlinkSync(
    path.join(REPO_NODE_MODULES, 'convex'),
    path.join(dir, 'node_modules', 'convex'),
    'dir'
  );
  fs.symlinkSync(
    KITCN_PKG_ROOT,
    path.join(dir, 'node_modules', 'kitcn'),
    'dir'
  );
  fs.symlinkSync(
    path.join(REPO_NODE_MODULES, 'zod'),
    path.join(dir, 'node_modules', 'zod'),
    'dir'
  );

  writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'contract-fixture', private: true, type: 'module' })
  );
  writeFile(
    path.join(dir, 'convex.json'),
    JSON.stringify({
      functions: 'convex/functions',
      codegen: { staticDataModel: true },
    })
  );
  writeFile(
    path.join(dir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        module: 'esnext',
        moduleResolution: 'bundler',
        target: 'es2022',
        paths: {
          '@convex/*': ['./convex/shared/*'],
        },
      },
    })
  );

  writeFile(
    path.join(dir, 'convex', 'functions', '_generated', 'dataModel.d.ts'),
    `import type { GenericId } from 'convex/values';
import type { SystemTableNames } from 'convex/server';

export type DataModel = {
  todos: {
    document: { _id: Id<'todos'>; title: string; createdAt: number };
    fieldPaths: '_id' | 'title' | 'createdAt';
    indexes: { by_id: ['_id'] };
    searchIndexes: {};
    vectorIndexes: {};
  };
  users: {
    document: { _id: Id<'users'>; email: string };
    fieldPaths: '_id' | 'email';
    indexes: { by_id: ['_id'] };
    searchIndexes: {};
    vectorIndexes: {};
  };
};
export type TableNames = keyof DataModel;
export type Id<TableName extends TableNames | SystemTableNames> = GenericId<TableName>;
`
  );

  writeFile(
    path.join(dir, 'convex', 'functions', 'todos.ts'),
    `import type { RegisteredMutation, RegisteredQuery } from 'convex/server';
import type { CRPCWireDate } from 'kitcn/server';
import type { Id } from './_generated/dataModel';

export const get = {} as RegisteredQuery<
  'public',
  { id: Id<'todos'> },
  Promise<{ id: Id<'todos'>; title: string; dueDate: CRPCWireDate | null }>
>;

export const create = {} as RegisteredMutation<
  'public',
  { title: string; dueDate?: CRPCWireDate },
  Promise<Id<'todos'>>
>;
`
  );

  writeFile(
    path.join(dir, 'convex', 'functions', 'items', 'queries.ts'),
    `import type { RegisteredQuery } from 'convex/server';

export const list = {} as RegisteredQuery<
  'public',
  { limit?: number },
  Promise<Array<{ label: string }>>
>;
`
  );

  writeFile(
    path.join(dir, 'convex', 'shared', 'api.ts'),
    `import { createApiLeaf, createGeneratedFunctionReference } from "kitcn/server";
import type { inferApiInputs, inferApiOutputs } from "kitcn/server";

export const api = {
  todos: {
    get: createApiLeaf<"query", typeof import("../functions/todos").get>(
      createGeneratedFunctionReference<"query", "public", typeof import("../functions/todos").get>("todos:get"),
      { auth: "required", type: "query" }
    ),
    create: createApiLeaf<"mutation", typeof import("../functions/todos").create>(
      createGeneratedFunctionReference<"mutation", "public", typeof import("../functions/todos").create>("todos:create"),
      { auth: "required", type: "mutation" }
    ),
  },
  items: {
    queries: {
      list: createApiLeaf<"query", typeof import("../functions/items/queries").list>(
        createGeneratedFunctionReference<"query", "public", typeof import("../functions/items/queries").list>("items/queries:list"),
        { type: "query" }
      ),
    },
  },
  _http: {
    health: { path: "/api/health", method: "GET" },
  },
} as const;

export type Api = typeof api;
export type ApiInputs = inferApiInputs<Api>;
export type ApiOutputs = inferApiOutputs<Api>;
`
  );
}

describe('cli/contracts/parse', () => {
  test('parses domains, nested groups, and _http routes in code-unit order', () => {
    const surface = parseApiSurface(`
      import { createApiLeaf, createGeneratedFunctionReference } from "kitcn/server";
      export const api = {
        zeta: {
          run: createApiLeaf<"action", typeof import("../functions/zeta").run>(
            createGeneratedFunctionReference<"action", "public", typeof import("../functions/zeta").run>("zeta:run"),
            { type: "action" }
          ),
        },
        alpha: {
          sub: {
            list: createApiLeaf<"query", typeof import("../functions/alpha/sub").list>(
              createGeneratedFunctionReference<"query", "public", typeof import("../functions/alpha/sub").list>("alpha/sub:list"),
              { auth: "optional", type: "query" }
            ),
          },
        },
        _http: {
          "todos.get": { path: "/api/todos/:id", method: "GET" },
          health: { path: "/api/health", method: "GET" },
        },
      } as const;
    `);

    expect(surface.domains.map((d) => d.key)).toEqual(['alpha', 'zeta']);
    expect(surface.httpRoutes).toEqual([
      { key: 'health', path: '/api/health', method: 'GET' },
      { key: 'todos.get', path: '/api/todos/:id', method: 'GET' },
    ]);

    const barrel = renderApiBarrelDts(surface);
    expect(barrel).toContain('import type { AlphaApi } from "./alpha";');
    expect(barrel).toContain('import type { ZetaApi } from "./zeta";');
    expect(barrel).toContain(
      'readonly "todos.get": { readonly path: "/api/todos/:id"; readonly method: "GET" };'
    );
  });

  test('fails closed on syntax errors, duplicate keys, and PascalCase collisions', () => {
    expect(() => parseApiSurface('export const api = {')).toThrow(
      'Syntax error'
    );
    expect(() =>
      parseApiSurface(`
        export const api = {
          foo: {
            a: createApiLeaf<"query", typeof import("../functions/foo").a>(ref, { type: "query" }),
          },
          _foo: {
            b: createApiLeaf<"query", typeof import("../functions/_foo").b>(ref, { type: "query" }),
          },
        } as const;
      `)
    ).toThrow('collide on type name "FooApi"');
  });
});

describe('cli/contracts/rewrite', () => {
  const leakCtx = {
    outDir: '/repo/convex/shared/contracts',
    sharedDir: '/repo/convex/shared',
    functionsDir: '/repo/convex/functions',
    libDir: '/repo/convex/lib',
  };

  test('rewrites dataModel.Id/TableNames to ../tableIds but refuses Doc/DataModel leaks', () => {
    const rewritten = rewriteEmittedShardDts(
      `export declare const a: import("@convex/_generated/dataModel").Id<"todos">;\n` +
        `export declare const b: import("../../../../convex/functions/_generated/dataModel").TableNames;\n` +
        `export declare const c: import("../../../../convex/functions/_generated/dataModel").Doc<"todos">;\n`,
      {
        relFromStageToFunctions: '../../../../convex/functions',
        relFromStageToLib: '../../../../convex/lib',
        relFromStageToShared: '../../../../convex/shared',
        relFromOutToFunctions: '../../functions',
        relFromOutToLib: '../../lib',
        relFromOutToShared: '..',
        tableIdsSpecifier: '../tableIds',
      }
    );

    expect(hasGeneratedContractHeader(rewritten)).toBe(true);
    expect(rewritten).toContain('import("../tableIds").Id<"todos">');
    expect(rewritten).toContain('import("../tableIds").TableNames');
    // Doc is intentionally NOT rewritten so leak detection catches it.
    expect(rewritten).toContain(
      'import("../../functions/_generated/dataModel").Doc<"todos">'
    );

    const leaks = findContractLeaks('todos.d.ts', rewritten, leakCtx);
    expect(leaks).toHaveLength(1);
    expect(leaks[0]?.specifier).toBe('../../functions/_generated/dataModel');
  });

  test('detects /*elided*/ comments while ignoring string literals', () => {
    const withElided = `${CONTRACT_HEADER}export type Recursive = /*elided*/ any;\n`;
    const leaks = findContractLeaks('rec.d.ts', withElided, leakCtx);
    expect(leaks).toHaveLength(1);
    expect(leaks[0]?.specifier).toBe(ELIDED_MARKER_SPECIFIER);

    const withString = `${CONTRACT_HEADER}export type Literal = "/*elided*/";\n`;
    expect(findContractLeaks('lit.d.ts', withString, leakCtx)).toEqual([]);
  });

  test('rejects backend imports across import, export, import-equals, and import-type forms', () => {
    const dts = [
      CONTRACT_HEADER.trimEnd(),
      'import type { A } from "../../functions/secret";',
      'export type { B } from "../../lib/helper";',
      'import C = require("@/components/ui");',
      'export type D = import("../../node_modules/pkg/index").X;',
      'export type Ok = import("../tableIds").Id<"todos">;',
      'export type Sibling = import("./_leaf").ApiFunctionType;',
    ].join('\n');

    const leaks = findContractLeaks('bad.d.ts', dts, leakCtx);
    expect(leaks.map((l) => l.specifier)).toEqual([
      '../../functions/secret',
      '../../lib/helper',
      '../../node_modules/pkg/index',
      '@/components/ui',
    ]);
  });

  test('resolves arbitrary user tsconfig paths aliases and rejects backend targets while permitting shared targets', () => {
    const dts = [
      CONTRACT_HEADER.trimEnd(),
      'export type BadFn = import("~/convex/functions/types").Kind;',
      'export type BadLib = import("~/convex/lib/auth").Session;',
      'export type BadSrc = import("~/src/utils").Helper;',
      'export type OkShared = import("~/convex/shared/types").PublicKind;',
      'export type OkPkg = import("convex/server").FunctionReference<"query">;',
    ].join('\n');

    const leaks = findContractLeaks('alias.d.ts', dts, {
      ...leakCtx,
      tsPaths: [{ pattern: '~/*', targets: ['/repo/*'] }],
    });
    expect(leaks.map((l) => l.specifier)).toEqual([
      '~/convex/functions/types',
      '~/convex/lib/auth',
      '~/src/utils',
    ]);
  });
});

describe('cli/contracts/diagnostics', () => {
  test('tolerates declaration-emit portability codes only on transitive backend files', () => {
    const output = [
      'convex/functions/generated/server.ts(10,3): error TS2742: Cannot be named.',
      'convex/lib/crpc.ts(4,7): error TS2883: Cannot be named.',
      'Found 2 errors.',
    ].join('\n');

    expect(parseCompilerDiagnostics(output)).toHaveLength(2);

    const verdict = classifyCompilerResult({
      compilerName: 'tsc',
      exitCode: 2,
      signal: null,
      spawnError: null,
      output,
      root: '/repo',
      stageSrcDir: '/repo/.tmp/stage/src',
      functionsDir: '/repo/convex/functions',
      libDir: '/repo/convex/lib',
    });
    expect(verdict.ok).toBe(true);
    expect(verdict.allowlistedBackendCount).toBe(2);
  });

  test('fails closed on stage diagnostics, backend type errors, and silent crashes', () => {
    const stageDiag = classifyCompilerResult({
      exitCode: 2,
      signal: null,
      spawnError: null,
      output: '.tmp/stage/src/todos.ts(5,1): error TS2742: Not portable.',
      root: '/repo',
      stageSrcDir: '/repo/.tmp/stage/src',
      functionsDir: '/repo/convex/functions',
      libDir: '/repo/convex/lib',
    });
    expect(stageDiag.ok).toBe(false);

    const backendTypeError = classifyCompilerResult({
      exitCode: 2,
      signal: null,
      spawnError: null,
      output: 'convex/functions/todos.ts(5,1): error TS2322: Type mismatch.',
      root: '/repo',
      stageSrcDir: '/repo/.tmp/stage/src',
      functionsDir: '/repo/convex/functions',
      libDir: '/repo/convex/lib',
    });
    expect(backendTypeError.ok).toBe(false);

    const silentCrash = classifyCompilerResult({
      exitCode: 137,
      signal: null,
      spawnError: null,
      output: '',
      root: '/repo',
      stageSrcDir: '/repo/.tmp/stage/src',
      functionsDir: '/repo/convex/functions',
      libDir: '/repo/convex/lib',
    });
    expect(silentCrash.ok).toBe(false);
  });
});

describe('cli/contracts/emit', () => {
  test('emits deterministic sharded contracts, typechecks decoupled consumer, checks drift, and guards pruning', () => {
    const dir = mkTempDir();
    try {
      setupContractFixture(dir);

      const tableIdsRes = emitTableIds({
        root: dir,
        functionsDir: 'convex/functions',
        sharedDir: 'convex/shared',
      });
      expect(tableIdsRes.ok).toBe(true);

      const emitRes = emitApiContracts({
        root: dir,
        functionsDir: 'convex/functions',
        sharedDir: 'convex/shared',
        libDir: 'convex/lib',
        compilerBin: TSC_BIN,
      });
      expect(emitRes.ok).toBe(true);
      expect(emitRes.exitCode).toBe(0);
      expect(emitRes.domainsTargeted).toBe(2);
      expect(emitRes.totalFiles).toBe(4); // _leaf.d.ts, api.d.ts, items.d.ts, todos.d.ts
      expect(emitRes.written).toBe(4);
      expect(emitRes.leaks).toEqual([]);

      const contractsDir = path.join(dir, 'convex', 'shared', 'contracts');
      const todosDts = fs.readFileSync(
        path.join(contractsDir, 'todos.d.ts'),
        'utf8'
      );
      expect(hasGeneratedContractHeader(todosDts)).toBe(true);
      expect(todosDts).toContain('import("../tableIds").Id<"todos">');
      expect(todosDts).toContain('dueDate: Date | null');
      expect(todosDts).not.toContain('../functions/');
      expect(todosDts).not.toContain('dataModel');

      // Idempotent second run writes 0 files.
      const rerun = emitApiContracts({
        root: dir,
        functionsDir: 'convex/functions',
        sharedDir: 'convex/shared',
        libDir: 'convex/lib',
        compilerBin: TSC_BIN,
      });
      expect(rerun.ok).toBe(true);
      expect(rerun.written).toBe(0);
      expect(rerun.unchanged).toBe(4);

      // Clean --check exits 0.
      const cleanCheck = emitApiContracts({
        root: dir,
        functionsDir: 'convex/functions',
        sharedDir: 'convex/shared',
        libDir: 'convex/lib',
        compilerBin: TSC_BIN,
        check: true,
      });
      expect(cleanCheck.ok).toBe(true);
      expect(cleanCheck.exitCode).toBe(0);

      // Verify a decoupled frontend consumer mapping `@convex/api -> ./convex/shared/contracts/api.d.ts`
      // typechecks cleanly with exact Input/Output/Date/Id types.
      writeFile(
        path.join(dir, 'src', 'consumer.ts'),
        `import type { api, ApiInputs, ApiOutputs } from '@convex/api';
import type { Id } from '@convex/tableIds';

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Expect<T extends true> = T;

type _GetInput = Expect<Equal<ApiInputs['todos']['get'], { id: Id<'todos'> }>>;
type _GetOutputDue = Expect<Equal<ApiOutputs['todos']['get']['dueDate'], Date | null>>;
type _CreateDue = Expect<Equal<ApiInputs['todos']['create']['dueDate'], Date | undefined>>;
type _ItemsList = Expect<Equal<ApiOutputs['items']['queries']['list'], Array<{ label: string }>>>;
type _HttpHealth = Expect<Equal<typeof api._http.health.method, 'GET'>>;
`
      );
      writeFile(
        path.join(dir, 'tsconfig.src.json'),
        JSON.stringify({
          compilerOptions: {
            strict: true,
            noEmit: true,
            skipLibCheck: true,
            module: 'esnext',
            moduleResolution: 'bundler',
            target: 'es2022',
            paths: {
              '@convex/api': ['./convex/shared/contracts/api.d.ts'],
              '@convex/*': ['./convex/shared/*'],
            },
          },
          include: ['src/consumer.ts'],
        })
      );
      const tscCheck = spawnSync(
        process.execPath,
        [
          TSC_BIN,
          '-p',
          path.join(dir, 'tsconfig.src.json'),
          '--pretty',
          'false',
        ],
        { cwd: dir, encoding: 'utf8' }
      );
      expect(tscCheck.status).toBe(0);

      // Drift detection under --check without mutating files.
      fs.writeFileSync(
        path.join(contractsDir, 'todos.d.ts'),
        `${CONTRACT_HEADER}// stale\n`
      );
      const driftCheck = emitApiContracts({
        root: dir,
        functionsDir: 'convex/functions',
        sharedDir: 'convex/shared',
        libDir: 'convex/lib',
        compilerBin: TSC_BIN,
        check: true,
      });
      expect(driftCheck.ok).toBe(false);
      expect(driftCheck.exitCode).toBe(1);
      expect(driftCheck.drift.modified).toEqual(['todos.d.ts']);
      expect(
        fs.readFileSync(path.join(contractsDir, 'todos.d.ts'), 'utf8')
      ).toBe(`${CONTRACT_HEADER}// stale\n`);

      // Banner-guarded stale pruning: owned stale file IS pruned.
      writeFile(
        path.join(contractsDir, 'obsolete.d.ts'),
        `${CONTRACT_HEADER}export type ObsoleteApi = {};\n`
      );
      const pruneRun = emitApiContracts({
        root: dir,
        functionsDir: 'convex/functions',
        sharedDir: 'convex/shared',
        libDir: 'convex/lib',
        compilerBin: TSC_BIN,
      });
      expect(pruneRun.ok).toBe(true);
      expect(pruneRun.pruned).toEqual(['obsolete.d.ts']);
      expect(fs.existsSync(path.join(contractsDir, 'obsolete.d.ts'))).toBe(
        false
      );

      // Hand-written .d.ts without generated banner MUST NOT be deleted (fail closed).
      const customPath = path.join(contractsDir, 'custom.d.ts');
      writeFile(customPath, 'export type HandWritten = string;\n');
      const refusedRun = emitApiContracts({
        root: dir,
        functionsDir: 'convex/functions',
        sharedDir: 'convex/shared',
        libDir: 'convex/lib',
        compilerBin: TSC_BIN,
      });
      expect(refusedRun.ok).toBe(false);
      expect(refusedRun.exitCode).toBe(1);
      expect(refusedRun.error).toContain('custom.d.ts');
      expect(fs.existsSync(customPath)).toBe(true);
      expect(fs.readFileSync(customPath, 'utf8')).toBe(
        'export type HandWritten = string;\n'
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('fails closed when a procedure leaks a backend module type', () => {
    const dir = mkTempDir();
    try {
      setupContractFixture(dir);
      emitTableIds({
        root: dir,
        functionsDir: 'convex/functions',
        sharedDir: 'convex/shared',
      });
      writeFile(
        path.join(dir, 'convex', 'functions', 'secretTypes.ts'),
        'export enum BackendStatus { Open = "open", Closed = "closed" }\n'
      );
      writeFile(
        path.join(dir, 'convex', 'functions', 'todos.ts'),
        `import type { RegisteredQuery } from 'convex/server';
import type { BackendStatus } from './secretTypes';

export const get = {} as RegisteredQuery<'public', {}, Promise<{ status: BackendStatus }>>;
export const create = {} as RegisteredQuery<'public', {}, Promise<string>>;
`
      );

      const res = emitApiContracts({
        root: dir,
        functionsDir: 'convex/functions',
        sharedDir: 'convex/shared',
        libDir: 'convex/lib',
        compilerBin: TSC_BIN,
      });
      expect(res.ok).toBe(false);
      expect(res.exitCode).toBe(1);
      expect(res.leaks.length).toBeGreaterThan(0);
      expect(res.leaks[0]?.specifier).toContain('secretTypes');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('uses compilation mirror safely when root sits inside a /.git/ path segment', () => {
    const outer = mkTempDir();
    const gitWorktreeRoot = path.join(outer, '.git', 'worktree-stage');
    try {
      expect(hasTsIgnoredPathSegment(gitWorktreeRoot)).toBe(true);
      setupContractFixture(gitWorktreeRoot);
      writeFile(
        path.join(gitWorktreeRoot, 'convex', '.env'),
        'SECRET_KEY=must-not-be-copied\n'
      );
      emitTableIds({
        root: gitWorktreeRoot,
        functionsDir: 'convex/functions',
        sharedDir: 'convex/shared',
      });

      const res = emitApiContracts({
        root: gitWorktreeRoot,
        functionsDir: 'convex/functions',
        sharedDir: 'convex/shared',
        libDir: 'convex/lib',
        compilerBin: TSC_BIN,
      });
      expect(res.ok).toBe(true);
      expect(res.exitCode).toBe(0);
      expect(res.leaks).toEqual([]);
    } finally {
      fs.rmSync(outer, { recursive: true, force: true });
    }
  });

  test('materializes httpRouter and ORM schema tables (_models.d.ts) with zero backend leaks', () => {
    const dir = mkTempDir();
    try {
      setupContractFixture(dir);
      emitTableIds({
        root: dir,
        functionsDir: 'convex/functions',
        sharedDir: 'convex/shared',
      });
      writeFile(
        path.join(dir, 'convex', 'functions', 'schema.ts'),
        `import { convexTable, defineSchema, text } from 'kitcn/orm';

export const todosTable = convexTable('todos', {
  title: text().notNull(),
});

export const tables = { todos: todosTable };
export default defineSchema(tables);
`
      );
      writeFile(
        path.join(dir, 'convex', 'functions', 'http.ts'),
        `import type { CRPCHttpRouter, HttpProcedure, UnsetMarker } from 'kitcn/server';
import type * as z from 'zod';

export const httpRouter = {} as CRPCHttpRouter<{
  health: HttpProcedure<
    UnsetMarker,
    z.ZodObject<{ ok: z.ZodBoolean }>,
    UnsetMarker,
    UnsetMarker,
    'GET',
    UnsetMarker
  >;
}>;
`
      );
      writeFile(
        path.join(dir, 'convex', 'shared', 'api.ts'),
        `import { createApiLeaf, createGeneratedFunctionReference } from "kitcn/server";
import type { inferApiInputs, inferApiOutputs } from "kitcn/server";
import type { InferInsertModel, InferSelectModel } from "kitcn/orm";
import type { httpRouter } from "../functions/http";
import type { tables } from "../functions/schema";

export const api = {
  todos: {
    get: createApiLeaf<"query", typeof import("../functions/todos").get>(
      createGeneratedFunctionReference<"query", "public", typeof import("../functions/todos").get>("todos:get"),
      { auth: "required", type: "query" }
    ),
  },
  http: undefined as unknown as typeof httpRouter,
  _http: {
    health: { path: "/api/health", method: "GET" },
  },
} as const;

export type Api = typeof api;
export type ApiInputs = inferApiInputs<Api>;
export type ApiOutputs = inferApiOutputs<Api>;
export type TableName = keyof typeof tables;
export type Select<T extends TableName> = InferSelectModel<(typeof tables)[T]>;
export type Insert<T extends TableName> = InferInsertModel<(typeof tables)[T]>;
`
      );

      const res = emitApiContracts({
        root: dir,
        functionsDir: 'convex/functions',
        sharedDir: 'convex/shared',
        libDir: 'convex/lib',
        compilerBin: TSC_BIN,
      });
      expect(res.ok).toBe(true);
      expect(res.leaks).toEqual([]);
      const contractsDir = path.join(dir, 'convex', 'shared', 'contracts');
      const apiBarrel = fs.readFileSync(
        path.join(contractsDir, 'api.d.ts'),
        'utf8'
      );
      const modelsDts = fs.readFileSync(
        path.join(contractsDir, '_models.d.ts'),
        'utf8'
      );
      const httpDts = fs.readFileSync(
        path.join(contractsDir, 'http.d.ts'),
        'utf8'
      );
      expect(apiBarrel).toContain('import type { HttpApi } from "./http";');
      expect(apiBarrel).toContain(
        'export type { Insert, Select, TableName } from "./_models";'
      );
      expect(modelsDts).toContain('title: string;');
      expect(modelsDts).not.toContain('../functions/schema');
      expect(httpDts).not.toContain('../functions/http');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('resolves typescript/bin/tsc via process.execPath for Windows compatibility while executing native binaries directly', () => {
    const tscInvocation = resolveCompilerInvocation(TSC_BIN, [
      '-p',
      'tsconfig.json',
    ]);
    expect(tscInvocation).toEqual({
      command: process.execPath,
      args: [TSC_BIN, '-p', 'tsconfig.json'],
    });

    const dir = mkTempDir();
    try {
      const jsScript = path.join(dir, 'tsgo.js');
      writeFile(jsScript, 'console.log("ok");\n');
      expect(resolveCompilerInvocation(jsScript, ['-p', 'a.json'])).toEqual({
        command: process.execPath,
        args: [jsScript, '-p', 'a.json'],
      });

      const nativeBin = path.join(dir, 'tsgo-native');
      fs.writeFileSync(nativeBin, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02]));
      expect(resolveCompilerInvocation(nativeBin, ['-p', 'a.json'])).toEqual({
        command: nativeBin,
        args: ['-p', 'a.json'],
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('fails closed when a procedure leaks a backend module via custom tsconfig paths alias (including extends)', () => {
    const dir = mkTempDir();
    try {
      setupContractFixture(dir);
      writeFile(
        path.join(dir, 'tsconfig.base.json'),
        JSON.stringify({
          compilerOptions: {
            paths: {
              '~/*': ['./*'],
            },
          },
        })
      );
      writeFile(
        path.join(dir, 'tsconfig.json'),
        JSON.stringify({
          extends: './tsconfig.base.json',
          compilerOptions: {
            strict: true,
            module: 'esnext',
            moduleResolution: 'bundler',
            target: 'es2022',
          },
        })
      );
      writeFile(
        path.join(dir, 'convex', 'functions', 'types.ts'),
        'export enum Kind { Alpha = "alpha", Beta = "beta" }\n'
      );
      writeFile(
        path.join(dir, 'convex', 'functions', 'todos.ts'),
        `import type { RegisteredQuery } from 'convex/server';
import type { Kind } from '~/convex/functions/types';

export const get = {} as RegisteredQuery<'public', {}, Promise<{ kind: Kind }>>;
export const create = {} as RegisteredQuery<'public', {}, Promise<string>>;
`
      );
      emitTableIds({
        root: dir,
        functionsDir: 'convex/functions',
        sharedDir: 'convex/shared',
      });

      const res = emitApiContracts({
        root: dir,
        functionsDir: 'convex/functions',
        sharedDir: 'convex/shared',
        libDir: 'convex/lib',
        compilerBin: TSC_BIN,
      });
      expect(res.ok).toBe(false);
      expect(res.exitCode).toBe(1);
      expect(res.leaks.length).toBeGreaterThan(0);
      expect(
        res.leaks.some(
          (leak) =>
            leak.specifier.includes('convex/functions/types') ||
            leak.specifier.includes('functions/types')
        )
      ).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('emits portable relative shared imports when tsconfig.json defines no paths aliases', () => {
    const dir = mkTempDir();
    try {
      setupContractFixture(dir);
      writeFile(
        path.join(dir, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            strict: true,
            module: 'esnext',
            moduleResolution: 'bundler',
            target: 'es2022',
          },
        })
      );
      writeFile(
        path.join(dir, 'convex', 'shared', 'types.ts'),
        'export enum Priority { Low = "low", High = "high" }\n'
      );
      writeFile(
        path.join(dir, 'convex', 'functions', 'todos.ts'),
        `import type { RegisteredMutation, RegisteredQuery } from 'convex/server';
import type { Priority } from '../shared/types';
import type { Id } from './_generated/dataModel';

export const get = {} as RegisteredQuery<
  'public',
  { id: Id<'todos'> },
  Promise<{ priority: Priority }>
>;
export const create = {} as RegisteredMutation<
  'public',
  { priority: Priority },
  Promise<Id<'todos'>>
>;
`
      );
      emitTableIds({
        root: dir,
        functionsDir: 'convex/functions',
        sharedDir: 'convex/shared',
      });

      const res = emitApiContracts({
        root: dir,
        functionsDir: 'convex/functions',
        sharedDir: 'convex/shared',
        libDir: 'convex/lib',
        compilerBin: TSC_BIN,
      });
      expect(res.ok).toBe(true);
      expect(res.leaks).toEqual([]);
      const todosDts = fs.readFileSync(
        path.join(dir, 'convex', 'shared', 'contracts', 'todos.d.ts'),
        'utf8'
      );
      expect(todosDts).toContain('import("../types").Priority');
      expect(todosDts).not.toContain('@convex/');

      // Consumer with NO paths aliases typechecks cleanly using relative imports.
      writeFile(
        path.join(dir, 'src', 'consumer.ts'),
        `import type { ApiOutputs } from '../convex/shared/contracts/api';
import type { Priority } from '../convex/shared/types';

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Expect<T extends true> = T;
type _Check = Expect<Equal<ApiOutputs['todos']['get']['priority'], Priority>>;
`
      );
      writeFile(
        path.join(dir, 'tsconfig.consumer.json'),
        JSON.stringify({
          compilerOptions: {
            strict: true,
            noEmit: true,
            skipLibCheck: true,
            module: 'esnext',
            moduleResolution: 'bundler',
            target: 'es2022',
          },
          include: ['src/consumer.ts'],
        })
      );
      const checkProc = spawnSync(
        process.execPath,
        [
          TSC_BIN,
          '-p',
          path.join(dir, 'tsconfig.consumer.json'),
          '--pretty',
          'false',
        ],
        { cwd: dir, encoding: 'utf8' }
      );
      expect(checkProc.status).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('handles reserved domain names (api, _leaf, _models) without overwriting barrel api.d.ts', () => {
    const dir = mkTempDir();
    try {
      setupContractFixture(dir);
      writeFile(
        path.join(dir, 'convex', 'functions', 'api.ts'),
        `import type { RegisteredQuery } from 'convex/server';
export const ping = {} as RegisteredQuery<'public', {}, Promise<{ pong: true }>>;
`
      );
      writeFile(
        path.join(dir, 'convex', 'functions', '_leaf.ts'),
        `import type { RegisteredQuery } from 'convex/server';
export const health = {} as RegisteredQuery<'public', {}, Promise<{ ok: true }>>;
`
      );
      writeFile(
        path.join(dir, 'convex', 'functions', '_models.ts'),
        `import type { RegisteredQuery } from 'convex/server';
export const list = {} as RegisteredQuery<'public', {}, Promise<string[]>>;
`
      );
      writeFile(
        path.join(dir, 'convex', 'shared', 'api.ts'),
        `import { createApiLeaf, createGeneratedFunctionReference } from "kitcn/server";
import type { inferApiInputs, inferApiOutputs } from "kitcn/server";

export const api = {
  api: {
    ping: createApiLeaf<"query", typeof import("../functions/api").ping>(
      createGeneratedFunctionReference<"query", "public", typeof import("../functions/api").ping>("api:ping"),
      { type: "query" }
    ),
  },
  _leaf: {
    health: createApiLeaf<"query", typeof import("../functions/_leaf").health>(
      createGeneratedFunctionReference<"query", "public", typeof import("../functions/_leaf").health>("_leaf:health"),
      { type: "query" }
    ),
  },
  _models: {
    list: createApiLeaf<"query", typeof import("../functions/_models").list>(
      createGeneratedFunctionReference<"query", "public", typeof import("../functions/_models").list>("_models:list"),
      { type: "query" }
    ),
  },
  _http: {},
} as const;

export type Api = typeof api;
export type ApiInputs = inferApiInputs<Api>;
export type ApiOutputs = inferApiOutputs<Api>;
`
      );

      const res = emitApiContracts({
        root: dir,
        functionsDir: 'convex/functions',
        sharedDir: 'convex/shared',
        libDir: 'convex/lib',
        compilerBin: TSC_BIN,
      });
      expect(res.ok).toBe(true);
      expect(res.leaks).toEqual([]);

      const contractsDir = path.join(dir, 'convex', 'shared', 'contracts');
      expect(fs.existsSync(path.join(contractsDir, '_domain_api.d.ts'))).toBe(
        true
      );
      expect(fs.existsSync(path.join(contractsDir, '_domain__leaf.d.ts'))).toBe(
        true
      );
      expect(
        fs.existsSync(path.join(contractsDir, '_domain__models.d.ts'))
      ).toBe(true);

      const barrel = fs.readFileSync(
        path.join(contractsDir, 'api.d.ts'),
        'utf8'
      );
      expect(barrel).toContain('import type { ApiApi } from "./_domain_api";');
      expect(barrel).toContain(
        'import type { LeafApi } from "./_domain__leaf";'
      );
      expect(barrel).toContain(
        'import type { ModelsApi } from "./_domain__models";'
      );
      expect(barrel).not.toContain('from "./api"');

      writeFile(
        path.join(dir, 'src', 'consumer.ts'),
        `import type { Api, ApiOutputs } from '../convex/shared/contracts/api';
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Expect<T extends true> = T;
type _Ping = Expect<Equal<ApiOutputs['api']['ping'], { pong: true }>>;
type _Leaf = Expect<Equal<Api['_leaf']['health']['_returnType'], { ok: true }>>;
type _Models = Expect<Equal<Api['_models']['list']['_returnType'], string[]>>;
`
      );
      writeFile(
        path.join(dir, 'tsconfig.consumer.json'),
        JSON.stringify({
          compilerOptions: {
            strict: true,
            noEmit: true,
            skipLibCheck: true,
            module: 'esnext',
            moduleResolution: 'bundler',
            target: 'es2022',
          },
          include: ['src/consumer.ts'],
        })
      );
      const checkProc = spawnSync(
        process.execPath,
        [
          TSC_BIN,
          '-p',
          path.join(dir, 'tsconfig.consumer.json'),
          '--pretty',
          'false',
        ],
        { cwd: dir, encoding: 'utf8' }
      );
      expect(checkProc.status).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('refuses fail-closed before mutating when an expected filename (api.d.ts or <domain>.d.ts) lacks the generated banner', () => {
    const dir = mkTempDir();
    try {
      setupContractFixture(dir);
      emitTableIds({
        root: dir,
        functionsDir: 'convex/functions',
        sharedDir: 'convex/shared',
      });
      const contractsDir = path.join(dir, 'convex', 'shared', 'contracts');
      const handWrittenApiPath = path.join(contractsDir, 'api.d.ts');
      writeFile(
        handWrittenApiPath,
        'export type CustomApi = { manual: true };\n'
      );

      const refused = emitApiContracts({
        root: dir,
        functionsDir: 'convex/functions',
        sharedDir: 'convex/shared',
        libDir: 'convex/lib',
        compilerBin: TSC_BIN,
      });
      expect(refused.ok).toBe(false);
      expect(refused.exitCode).toBe(1);
      expect(refused.error).toContain('api.d.ts');
      // Hand-written api.d.ts untouched and NO other contract files created.
      expect(fs.readFileSync(handWrittenApiPath, 'utf8')).toBe(
        'export type CustomApi = { manual: true };\n'
      );
      expect(fs.existsSync(path.join(contractsDir, 'todos.d.ts'))).toBe(false);
      expect(fs.existsSync(path.join(contractsDir, '_leaf.d.ts'))).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('resolves hoisted ancestor node_modules cleanly in monorepo workspaces', () => {
    const workspace = mkTempDir('kitcn-monorepo-contracts-');
    const appDir = path.join(workspace, 'apps', 'web');
    try {
      // Hoist dependencies at the workspace root instead of inside apps/web.
      fs.mkdirSync(path.join(workspace, 'node_modules'), { recursive: true });
      fs.symlinkSync(
        path.join(REPO_NODE_MODULES, 'convex'),
        path.join(workspace, 'node_modules', 'convex'),
        'dir'
      );
      fs.symlinkSync(
        KITCN_PKG_ROOT,
        path.join(workspace, 'node_modules', 'kitcn'),
        'dir'
      );
      fs.symlinkSync(
        path.join(REPO_NODE_MODULES, 'zod'),
        path.join(workspace, 'node_modules', 'zod'),
        'dir'
      );

      setupContractFixture(appDir);
      // Replace apps/web/node_modules with an empty local node_modules to verify
      // nested ancestor resolution still finds hoisted workspace packages.
      fs.rmSync(path.join(appDir, 'node_modules'), {
        recursive: true,
        force: true,
      });
      fs.mkdirSync(path.join(appDir, 'node_modules'), { recursive: true });

      emitTableIds({
        root: appDir,
        functionsDir: 'convex/functions',
        sharedDir: 'convex/shared',
      });
      const res = emitApiContracts({
        root: appDir,
        functionsDir: 'convex/functions',
        sharedDir: 'convex/shared',
        libDir: 'convex/lib',
        compilerBin: TSC_BIN,
      });
      expect(res.ok).toBe(true);
      expect(res.exitCode).toBe(0);
      expect(res.leaks).toEqual([]);
      expect(fs.existsSync(path.join(appDir, '.tmp'))).toBe(false);
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });
});
