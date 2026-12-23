import { describe, expect, test, vi } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getFunctionName } from 'convex/server';
import { build as esbuild } from 'esbuild';
import { createDisabledAuthRuntime } from '../auth/generated-contract-disabled';
import { type RunDeps, run } from './backend-core';
import {
  generateMeta,
  getConvexConfig,
  writeRuntimePlaceholder,
} from './codegen';
import { handleCodegenCommand } from './commands/codegen';
import { createProjectJiti } from './utils/project-jiti';

const TABLE_DEFINITION_ERROR =
  /kitcn codegen could not load .*Did you forget to call \.on/;

const RESERVED_HTTP_NAMESPACE_ERROR = /root "http" namespace is reserved/i;
const RESERVED_RUNTIME_NAMESPACE_ERROR = /reserved runtime caller namespace/i;
const USE_NODE_DIRECTIVE_RE = /^\s*['"]use node['"]\s*;?/m;
const HASHED_RUNTIME_CALLER_RE =
  /export function createFooBarPlugins_[0-9a-f]{6}Caller<TCtx extends ProcedureCallerContext>\(/;

const GENERATED_AUTH_EXPORTS_RE = /export const \{([^}]*)\} = authRuntime;/;
const AUTH_RUNTIME_NON_PROCEDURE_EXPORTS = new Set([
  'auth',
  'authClient',
  'authEnabled',
  'getAuth',
]);

function getGeneratedAuthExportNames(source: string) {
  const match = source.match(GENERATED_AUTH_EXPORTS_RE);
  return (match?.[1] ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
}

function mkTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'kitcn-codegen-'));
}

function writeFile(filePath: string, content: string) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf-8');
}

function writeScopedFixture(dir: string) {
  writeFile(
    path.join(dir, 'node_modules', 'kitcn', 'package.json'),
    JSON.stringify({
      name: 'kitcn',
      type: 'module',
      exports: {
        './server': './server.js',
      },
    })
  );
  writeFile(
    path.join(dir, 'node_modules', 'kitcn', 'server.js'),
    `
    const initCRPC = {
      meta() {
        return this;
      },
      dataModel() {
        return this;
      },
      context() {
        return this;
      },
      create() {
        return {
          query: {},
          mutation: {},
          action: {},
          httpAction: {},
          router: (...args) => args[0] ?? {},
        };
      },
    };

    export const createApiLeaf = (fnOrRoot, pathOrMeta, maybeMeta) => {
      const meta = maybeMeta ?? pathOrMeta;
      const fn = Array.isArray(pathOrMeta)
        ? pathOrMeta.reduce((current, segment) => current?.[segment], fnOrRoot)
        : fnOrRoot;
      return Object.assign(fn, meta, { functionRef: fn });
    };
    export const createGeneratedFunctionReference = (name) => ({
      [Symbol.for("functionName")]: name,
    });
    export const registerProcedureNameLookup = () => {};
    export { initCRPC };
    `.trim()
  );
  writeFile(
    path.join(dir, 'convex', '_generated', 'api.js'),
    `
    export const api = {
      todos: {
        list: { ref: 'todos:list' },
      },
    };
    `.trim()
  );
  writeFile(
    path.join(dir, 'convex', 'todos.ts'),
    `
    export const list = {
      _crpcMeta: {
        type: 'query',
      },
    };
    `.trim()
  );
  writeFile(
    path.join(dir, 'convex', 'schema.ts'),
    `
    const OrmSchemaOptions = Symbol.for('kitcn:OrmSchemaOptions');
    const OrmSchemaRelations = Symbol.for('kitcn:OrmSchemaRelations');
    export const tables = {
      todos: { table: 'todos' },
    };
    const schema = { tables };
    Object.defineProperty(schema, OrmSchemaOptions, {
      value: {},
      enumerable: false,
    });
    Object.defineProperty(schema, OrmSchemaRelations, {
      value: {
        todos: { table: tables.todos },
      },
      enumerable: false,
    });
    export default schema;
    `.trim()
  );
  writeFile(
    path.join(dir, 'convex', 'auth.ts'),
    `
    export default (_ctx) => ({
      baseURL: "http://localhost:3000",
      triggers: {},
    });
    `.trim()
  );
  writeFile(
    path.join(dir, 'convex', 'http.ts'),
    `
    export default {};
    `.trim()
  );
}

function writeRealOrmFixture(dir: string) {
  const kitcnDir = path.join(dir, 'node_modules', 'kitcn');
  const sourceRoot = fileURLToPath(new URL('../../src', import.meta.url));
  const repoNodeModules = fileURLToPath(
    new URL('../../../../node_modules', import.meta.url)
  );
  fs.mkdirSync(kitcnDir, { recursive: true });
  writeFile(
    path.join(kitcnDir, 'package.json'),
    JSON.stringify(
      {
        name: 'kitcn',
        type: 'module',
        exports: {
          './orm': './src/orm/index.ts',
          './orm/aggregate-index': './src/orm/aggregate-index/index.ts',
          './orm/migrations': './src/orm/migrations/index.ts',
          './server': './src/server/index.ts',
        },
      },
      null,
      2
    )
  );
  fs.symlinkSync(sourceRoot, path.join(kitcnDir, 'src'), 'dir');
  fs.symlinkSync(repoNodeModules, path.join(kitcnDir, 'node_modules'), 'dir');
}

function writeRuntimeImportFixture(dir: string) {
  const functionsDir = path.join(dir, 'convex');
  writeScopedFixture(dir);
  const schemaPath = path.join(functionsDir, 'schema.ts');
  writeFile(
    schemaPath,
    `import { createTodosCaller } from './generated/todos.runtime';
void createTodosCaller;
${fs.readFileSync(schemaPath, 'utf8')}`
  );
  writeFile(
    path.join(functionsDir, 'todos.ts'),
    `
    import { createApiLeaf } from 'kitcn/server';
    import { createTodosCaller } from './generated/todos.runtime';
    void createApiLeaf;
    void createTodosCaller;

    export const list = {
      _crpcMeta: {
        type: 'query',
      },
    };
    `.trim()
  );
  writeFile(
    path.join(functionsDir, 'model', 'helpers.ts'),
    'export const helper = 1;'
  );
  writeFile(path.join(functionsDir, '_generated', 'server.js'), 'export {};');
}

type RuntimeMapCase = {
  name: string;
  packageJson?: Record<string, unknown>;
  specifier: string;
  declarationFile?: boolean;
  importer?: string;
  only?: 'bun' | 'node';
  outcome?: 'Cannot find module';
  workspaceImporter?: 'linked' | 'hoisted';
};

const TMP_IS_CASE_INSENSITIVE = (() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kitcn-case-'));
  try {
    return fs.existsSync(
      path.join(path.dirname(dir), path.basename(dir).toUpperCase())
    );
  } finally {
    fs.rmSync(dir, { force: true, recursive: true });
  }
})();

const TODOS_RUNTIME_TARGET = './convex/generated/todos.runtime.ts';

const RUNTIME_MAP_CASES: RuntimeMapCase[] = [
  {
    name: '#imports exact',
    packageJson: { imports: { '#todos-runtime': TODOS_RUNTIME_TARGET } },
    specifier: '#todos-runtime',
  },
  {
    name: '#imports pattern with nested node condition',
    packageJson: {
      imports: {
        '#generated/*': {
          node: {
            import: './convex/generated/*.ts',
            require: './convex/generated/*.ts',
          },
          default: './missing/*.ts',
        },
      },
    },
    specifier: '#generated/todos.runtime',
  },
  {
    name: 'self-reference subpath pattern',
    packageJson: { exports: { './convex/*': './convex/*.ts' } },
    specifier: 'runtime-map-app/convex/generated/todos.runtime',
  },
  {
    name: 'self-reference equal-prefix patterns',
    packageJson: {
      exports: {
        './gen/*': './missing/*',
        './gen/*.runtime': './convex/generated/*.runtime.ts',
      },
    },
    specifier: 'runtime-map-app/gen/todos.runtime',
  },
  {
    name: 'self-reference root string',
    packageJson: { exports: TODOS_RUNTIME_TARGET },
    specifier: 'runtime-map-app',
  },
  {
    name: 'self-reference root array',
    packageJson: { exports: [TODOS_RUNTIME_TARGET] },
    specifier: 'runtime-map-app',
  },
  {
    name: 'self-reference root conditions',
    packageJson: {
      exports: { node: TODOS_RUNTIME_TARGET, default: './missing.ts' },
    },
    specifier: 'runtime-map-app',
  },
  {
    name: 'workspace package exports',
    packageJson: { exports: { './convex/*': './convex/*.ts' } },
    specifier: 'runtime-map-app/convex/generated/todos.runtime',
    workspaceImporter: 'linked',
  },
  {
    name: 'hoisted workspace package exports',
    packageJson: { exports: { './convex/*': './convex/*.ts' } },
    specifier: 'runtime-map-app/convex/generated/todos.runtime',
    workspaceImporter: 'hoisted',
  },
  {
    name: 'tsconfig paths',
    specifier: '@convex/generated/todos.runtime',
  },
  {
    name: 'types condition with an existing declaration',
    declarationFile: true,
    packageJson: {
      imports: {
        '#typed-runtime': {
          types: './convex/generated/todos.runtime.d.ts',
          default: TODOS_RUNTIME_TARGET,
        },
      },
    },
    specifier: '#typed-runtime',
  },
  {
    name: 'missing default ahead of require stays selected',
    packageJson: {
      imports: {
        '#first-default': {
          default: './missing.ts',
          require: TODOS_RUNTIME_TARGET,
        },
      },
    },
    specifier: '#first-default',
    outcome: 'Cannot find module',
  },
  {
    name: 'missing first array entry stays selected',
    packageJson: {
      imports: { '#first-entry': ['./missing.ts', TODOS_RUNTIME_TARGET] },
    },
    specifier: '#first-entry',
    outcome: 'Cannot find module',
  },
  {
    name: 'bun condition',
    only: 'bun',
    packageJson: {
      imports: {
        '#bun-runtime': { bun: TODOS_RUNTIME_TARGET, default: './missing.ts' },
      },
    },
    specifier: '#bun-runtime',
  },
  {
    name: 'module-sync condition',
    only: 'node',
    packageJson: {
      imports: {
        '#sync-runtime': {
          'module-sync': TODOS_RUNTIME_TARGET,
          default: './missing.ts',
        },
      },
    },
    specifier: '#sync-runtime',
  },
  {
    name: '.ts target under a missing directory',
    importer: 'model/todos.ts',
    packageJson: {
      imports: {
        '#model-runtime': './convex/generated/model/todos.runtime.ts',
      },
    },
    specifier: '#model-runtime',
  },
  {
    name: '.js target under a missing directory',
    only: 'bun',
    importer: 'model/todos.ts',
    packageJson: {
      imports: {
        '#model-runtime': './convex/generated/model/todos.runtime.js',
      },
    },
    specifier: '#model-runtime',
  },
];

const MISSING_MODULE_MESSAGE_RE = /Cannot find (?:module|package)/;
const toRuntimeMapOutcome = (outcome: string) =>
  MISSING_MODULE_MESSAGE_RE.test(outcome) ? 'Cannot find module' : outcome;

const runtimeMapCasesFor = (runtime: 'bun' | 'node') =>
  RUNTIME_MAP_CASES.filter(({ only }) => !only || only === runtime);

const expectedRuntimeMapOutcomes = (cases: RuntimeMapCase[]) =>
  Object.fromEntries(cases.map(({ name, outcome }) => [name, outcome ?? 'ok']));

function writeRuntimeMapFixture(dir: string, mapCase: RuntimeMapCase) {
  writeScopedFixture(dir);
  writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name: 'runtime-map-app',
      type: 'module',
      ...mapCase.packageJson,
    })
  );
  writeFile(
    path.join(dir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: { baseUrl: '.', paths: { '@convex/*': ['./convex/*'] } },
    })
  );
  if (mapCase.declarationFile) {
    writeFile(
      path.join(dir, 'convex', 'generated', 'todos.runtime.d.ts'),
      'export declare function createTodosCaller(ctx: unknown): unknown;'
    );
  }
  let specifier = mapCase.specifier;
  if (mapCase.workspaceImporter) {
    const helperDir = path.join(dir, 'packages', 'helper');
    writeFile(
      path.join(helperDir, 'package.json'),
      JSON.stringify({ name: 'helper', type: 'module' })
    );
    writeFile(
      path.join(helperDir, 'index.ts'),
      `export { createTodosCaller } from '${specifier}';`
    );
    const linkDir =
      mapCase.workspaceImporter === 'linked'
        ? path.join(helperDir, 'node_modules')
        : path.join(dir, 'node_modules');
    fs.mkdirSync(linkDir, { recursive: true });
    fs.symlinkSync(dir, path.join(linkDir, 'runtime-map-app'));
    specifier = '../packages/helper/index';
  }
  writeFile(
    path.join(dir, 'convex', mapCase.importer ?? 'todos.ts'),
    `
    import * as runtime from '${specifier}';
    void runtime;

    export const list = {
      _crpcMeta: {
        type: 'query',
      },
    };
    `.trim()
  );
}

describe('cli/codegen', () => {
  test('getConvexConfig uses defaults when convex.json is missing', () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      const cwd = process.cwd();
      const cfg = getConvexConfig();
      expect(cfg).toEqual({
        functionsDir: path.join(cwd, 'convex'),
        outputFile: path.join(cwd, 'convex', 'shared', 'api.ts'),
      });
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta keeps api and runtime lookup boilerplate package-owned', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeScopedFixture(dir);

      await generateMeta(undefined, { silent: true });

      const { outputFile } = getConvexConfig();
      const generatedApi = fs.readFileSync(outputFile, 'utf-8');
      const generatedRuntime = fs.readFileSync(
        path.join(dir, 'convex', 'generated', 'todos.runtime.ts'),
        'utf-8'
      );

      expect(generatedApi).not.toContain('function getGeneratedValue(');
      expect(generatedApi).toContain(
        'import { createApiLeaf, createGeneratedFunctionReference } from "kitcn/server";'
      );
      expect(generatedApi).toContain(
        'createApiLeaf<"query", typeof import("../todos").list>(createGeneratedFunctionReference<"query", "public", typeof import("../todos").list>("todos:list"), { type: "query" })'
      );
      expect(generatedApi).not.toContain('_generated/api.js');
      expect(generatedApi).not.toContain('convexApi');

      expect(generatedRuntime).not.toContain('function getGeneratedValue(');
      expect(generatedRuntime).not.toContain('type ProcedureArgsFromExport<');
      expect(generatedRuntime).not.toContain(
        'type ProcedureFunctionReference<'
      );
      expect(generatedRuntime).not.toContain(
        'function createProcedureRegistry()'
      );
      expect(generatedRuntime).toContain('createGeneratedFunctionReference,');
      expect(generatedRuntime).toContain('typedProcedureResolver,');
      expect(generatedRuntime).toContain('const procedureRegistry = {');
      expect(generatedRuntime).toContain(
        'type ProcedureCallerRegistry = typeof procedureRegistry;'
      );
      expect(generatedRuntime).not.toContain('_generated/api.js');
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta emits server-side procedure name lookup registration', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeScopedFixture(dir);
      writeFile(
        path.join(dir, 'convex', 'lib', 'crpc.ts'),
        `
        import { initCRPC } from '../generated/server';

        const c = initCRPC.meta<{}>().create();

        export const publicQuery = c.query;
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', 'todos.ts'),
        `
        import { publicQuery } from './lib/crpc';

        export const list = publicQuery.query(async () => []);
        export const count = publicQuery.query(async () => 0);
        `.trim()
      );

      await generateMeta(undefined, { silent: true });

      const generatedServer = fs.readFileSync(
        path.join(dir, 'convex', 'generated', 'server.ts'),
        'utf-8'
      );

      // The lookup is the one parse-derived input, so it lives outside
      // server.ts to keep server.ts emittable before the parse loop.
      expect(generatedServer).toContain(
        "import { procedureNames } from './procedure-names.gen';"
      );
      expect(generatedServer).toContain(
        'registerProcedureNameLookup(procedureNames, "convex");'
      );

      const generatedProcedureNames = fs.readFileSync(
        path.join(dir, 'convex', 'generated', 'procedure-names.gen.ts'),
        'utf-8'
      );
      expect(generatedProcedureNames).toContain('export const procedureNames');
      expect(generatedProcedureNames).toContain('"todos.ts"');
      expect(generatedProcedureNames).toContain('"todos:list"');
      expect(generatedProcedureNames).toContain('"todos:count"');
      expect(
        generatedProcedureNames
          .split('\n')
          .filter((line) => line.includes('name: "todos:'))
      ).toHaveLength(2);
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta types regular runtime refs from source module exports', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeScopedFixture(dir);
      writeFile(
        path.join(dir, 'convex', 'items', 'queries.ts'),
        `
        export const list = {
          _handler: () => [],
          _crpcMeta: {
            type: 'query',
          },
        };
        export const internalOnly = {
          _handler: () => null,
          _crpcMeta: {
            type: 'query',
            internal: true,
          },
        };
        `.trim()
      );

      await generateMeta(undefined, { silent: true });

      const moduleRuntime = fs.readFileSync(
        path.join(dir, 'convex', 'generated', 'items', 'queries.runtime.ts'),
        'utf-8'
      );
      expect(moduleRuntime).toContain('createGeneratedFunctionReference,');
      expect(moduleRuntime).not.toContain('getGeneratedFunctionReference(');
      expect(moduleRuntime).not.toContain('_generated/api.js');
      expect(moduleRuntime).not.toContain('generatedApi');
      expect(moduleRuntime).not.toContain('generatedInternal');
      expect(moduleRuntime).toContain(
        'createGeneratedFunctionReference<"query", "public", typeof import("../../items/queries").list>("items/queries:list")'
      );
      expect(moduleRuntime).toContain(
        'createGeneratedFunctionReference<"query", "internal", typeof import("../../items/queries").internalOnly>("items/queries:internalOnly")'
      );
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('getConvexConfig respects convex.json functions dir and sharedDir override', () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    writeFile(
      path.join(dir, 'convex.json'),
      JSON.stringify({ functions: 'fn' })
    );

    process.chdir(dir);
    try {
      const cwd = process.cwd();
      const cfg = getConvexConfig('out/meta');
      expect(cfg).toEqual({
        functionsDir: path.join(cwd, 'fn'),
        outputFile: path.join(cwd, 'out', 'meta', 'api.ts'),
      });
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta supports a file and directory with the same name', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeScopedFixture(dir);
      writeFile(
        path.join(dir, 'convex', 'items.ts'),
        `
        export const rootQuery = {
          _crpcMeta: {
            type: 'query',
          },
        };
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', 'items', 'list.ts'),
        `
        export const list = {
          _crpcMeta: {
            type: 'query',
          },
        };
        `.trim()
      );

      await generateMeta('convex/shared');

      const generated = fs.readFileSync(
        path.join(dir, 'convex', 'shared', 'api.ts'),
        'utf8'
      );
      expect(generated).toContain('rootQuery');
      expect(generated).toContain('list: {');
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta emits merged public api leaves and dedupes _http routes', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeFile(
        path.join(dir, 'node_modules', 'kitcn', 'package.json'),
        JSON.stringify({
          name: 'kitcn',
          type: 'module',
          exports: {
            './server': './server.js',
          },
        })
      );
      writeFile(
        path.join(dir, 'node_modules', 'kitcn', 'server.js'),
        `
        export const createApiLeaf = (fnOrRoot, pathOrMeta, maybeMeta) => {
          const meta = maybeMeta ?? pathOrMeta;
          const fn = Array.isArray(pathOrMeta)
            ? pathOrMeta.reduce((current, segment) => current?.[segment], fnOrRoot)
            : fnOrRoot;
          return Object.assign(fn, meta, { functionRef: fn });
        };
        export const createGeneratedFunctionReference = (name) => ({
          [Symbol.for("functionName")]: name,
        });
        `.trim()
      );

      // Runtime Convex API refs used as values in generated api.ts.
      writeFile(
        path.join(dir, 'convex', '_generated', 'api.js'),
        `
        export const api = {
          items: {
            queries: {
              get: { ref: 'items:queries:get' },
              list: { ref: 'items:queries:list' },
            },
          },
          posts: {
            create: { ref: 'posts:create' },
          },
        };
        `.trim()
      );

      // Functions (Convex default).
      writeFile(
        path.join(dir, 'convex', 'items', 'queries.ts'),
        `
        export const list = {
          _crpcMeta: {
            type: 'query',
            auth: 'optional',
            role: 'admin',
            ratelimit: 10,
            dev: true,
            nested: { a: 1 },
          },
        };

        export const get = {
          _crpcMeta: {
            type: 'query',
          },
        };

        export const internalOnly = { _crpcMeta: { type: 'query', internal: true } };
        export const _private = { _crpcMeta: { type: 'query', auth: 'required' } };

        export function __cov() {
          return 1;
        }
        __cov();
        `.trim()
      );

      writeFile(
        path.join(dir, 'convex', 'posts.ts'),
        `
        export const create = { _crpcMeta: { type: 'mutation' } };

        export function __cov() {
          return 1;
        }
        __cov();
        `.trim()
      );

      // Excluded by isValidConvexFile.
      writeFile(
        path.join(dir, 'convex', 'schema.ts'),
        `
        const OrmSchemaOptions = Symbol.for('kitcn:OrmSchemaOptions');
        const OrmSchemaRelations = Symbol.for('kitcn:OrmSchemaRelations');
        export const tables = {
          users: { table: 'users' },
          todos: { table: 'todos' },
        };
        const schema = { tables };
        Object.defineProperty(schema, OrmSchemaOptions, {
          value: {},
          enumerable: false,
        });
        Object.defineProperty(schema, OrmSchemaRelations, {
          value: {
            users: { table: tables.users },
            todos: { table: tables.todos },
          },
          enumerable: false,
        });

        export const shouldNotAppear = { _crpcMeta: { type: 'query' } };
        export default schema;
        `.trim()
      );
      // Excluded by private file/dir rule.
      writeFile(
        path.join(dir, 'convex', '_private.ts'),
        `export const shouldNotAppear = { _crpcMeta: { type: 'query' } };`
      );
      // Excluded generated server file (should never be parsed as cRPC module).
      writeFile(
        path.join(dir, 'convex', 'generated', 'server.ts'),
        `export const shouldBeIgnored = { _crpcMeta: { type: 'query' } };`
      );
      writeFile(
        path.join(dir, 'convex', '_generated', 'api.ts'),
        `export const shouldNotAppear = { _crpcMeta: { type: 'query' } };`
      );
      // Excluded auth module (to prevent generated/auth circular scan issues).
      writeFile(
        path.join(dir, 'convex', 'auth.ts'),
        `export const shouldBeIgnoredAuth = { _crpcMeta: { type: 'query' } };`
      );

      // HTTP routes: export-level + router-level with duplicate route keys.
      writeFile(
        path.join(dir, 'convex', 'http.ts'),
        `
        export const get = {
          _crpcHttpRoute: { path: '/api/todos/:id', method: 'GET' },
        };

        export const httpRouter = {
          _def: {
            router: true,
            procedures: {
              health: {},
            },
          },
        };

        export function __cov() {
          return 1;
        }
        __cov();
        `.trim()
      );

      writeFile(
        path.join(dir, 'convex', 'routers', 'todos.ts'),
        `
        export const router = {
          _def: {
            router: true,
            procedures: {
              // Duplicate of todos.get (same route path+method) - should be deduped away.
              get: { _crpcHttpRoute: { path: '/api/todos/:id', method: 'GET' } },
              'todos.get': { _crpcHttpRoute: { path: '/api/todos/:id', method: 'GET' } },
              'todos.create': { _crpcHttpRoute: { path: '/api/todos', method: 'POST' } },
            },
          },
        };

        export function __cov() {
          return 1;
        }
        __cov();
        `.trim()
      );

      await generateMeta(undefined, { silent: true });

      const { outputFile } = getConvexConfig();
      expect(fs.existsSync(outputFile)).toBe(true);
      const generated = fs.readFileSync(outputFile, 'utf-8');
      const serverGeneratedFile = path.join(
        dir,
        'convex',
        'generated',
        'server.ts'
      );
      expect(fs.existsSync(serverGeneratedFile)).toBe(true);
      const serverGenerated = fs.readFileSync(serverGeneratedFile, 'utf-8');
      const aggregateGeneratedFile = path.join(
        dir,
        'convex',
        'generated',
        'aggregate.ts'
      );
      expect(fs.existsSync(aggregateGeneratedFile)).toBe(true);
      const aggregateGenerated = fs.readFileSync(
        aggregateGeneratedFile,
        'utf-8'
      );
      const ormGeneratedFile = path.join(dir, 'convex', 'generated', 'orm.ts');
      expect(fs.existsSync(ormGeneratedFile)).toBe(false);
      const crpcGeneratedFile = path.join(
        dir,
        'convex',
        'generated',
        'crpc.ts'
      );
      expect(fs.existsSync(crpcGeneratedFile)).toBe(false);
      const migrationsGeneratedFile = path.join(
        dir,
        'convex',
        'generated',
        'migrations.gen.ts'
      );
      expect(fs.existsSync(migrationsGeneratedFile)).toBe(true);
      const migrationsGenerated = fs.readFileSync(
        migrationsGeneratedFile,
        'utf-8'
      );
      const nestedRuntimeFile = path.join(
        dir,
        'convex',
        'generated',
        'items',
        'queries.runtime.ts'
      );
      expect(fs.existsSync(nestedRuntimeFile)).toBe(true);
      const allRuntimeFile = path.join(
        dir,
        'convex',
        'generated',
        'all.runtime.ts'
      );
      const serverRuntimeFile = path.join(
        dir,
        'convex',
        'generated',
        'server.runtime.ts'
      );
      const aggregateRuntimeFile = path.join(
        dir,
        'convex',
        'generated',
        'aggregate.runtime.ts'
      );
      expect(fs.existsSync(allRuntimeFile)).toBe(false);
      expect(fs.existsSync(serverRuntimeFile)).toBe(true);
      expect(fs.existsSync(aggregateRuntimeFile)).toBe(true);
      const serverRuntimeGenerated = fs.readFileSync(
        serverRuntimeFile,
        'utf-8'
      );
      const aggregateRuntimeGenerated = fs.readFileSync(
        aggregateRuntimeFile,
        'utf-8'
      );
      const nestedRuntimeGenerated = fs.readFileSync(
        nestedRuntimeFile,
        'utf-8'
      );
      expect(generated).toContain(
        'import { createApiLeaf, createGeneratedFunctionReference } from "kitcn/server";'
      );
      expect(generated).toContain(
        'import type { inferApiInputs, inferApiOutputs } from "kitcn/server";'
      );
      expect(generated).toContain(
        'import type { InferInsertModel, InferSelectModel } from "kitcn/orm";'
      );
      expect(generated).not.toContain('GeneratedQueryCtx');
      expect(generated).toContain('import type { httpRouter } from "../http";');
      expect(generated).toContain('import type { tables } from "../schema";');
      expect(generated).not.toContain(
        'import type { relations } from "../schema";'
      );
      expect(generated).toContain(
        'http: undefined as unknown as typeof httpRouter,'
      );
      expect(generated).toContain('export type Api = typeof api;');
      expect(generated).toContain(
        'export type ApiInputs = inferApiInputs<Api>;'
      );
      expect(generated).toContain(
        'export type ApiOutputs = inferApiOutputs<Api>;'
      );
      expect(generated).not.toContain('export type GenericCtx =');
      expect(generated).not.toContain('export type OrmCtx<');
      expect(generated).not.toContain('export type OrmQueryCtx');
      expect(generated).not.toContain('export type OrmMutationCtx');
      expect(generated).toContain(
        'export type TableName = keyof typeof tables;'
      );
      expect(generated).toContain(
        'export type Select<T extends TableName> = InferSelectModel<(typeof tables)[T]>;'
      );
      expect(generated).toContain(
        'export type Insert<T extends TableName> = InferInsertModel<(typeof tables)[T]>;'
      );
      expect(generated).not.toContain('const decorateApiFunction');
      expect(generated).not.toContain('ApiFunctionEntry');
      expect(generated).not.toContain('ApiFunctionLeafMeta');
      expect(generated).not.toContain('ApiFunctionRefFromExport');
      expect(generated).not.toContain('function getGeneratedValue(');
      expect(generated).toContain(
        'import { createApiLeaf, createGeneratedFunctionReference } from "kitcn/server";'
      );
      expect(generated).toContain(
        'createApiLeaf<"query", typeof import("../items/queries").list>(createGeneratedFunctionReference<"query", "public", typeof import("../items/queries").list>("items/queries:list"), { auth: "optional", dev: true, ratelimit: 10, role: "admin", type: "query" })'
      );
      expect(generated).not.toContain('shouldBeIgnored');
      expect(generated).not.toContain('shouldBeIgnoredAuth');
      expect(generated).not.toContain('_generated/api.js');
      expect(generated).not.toContain('convexApi');

      expect(serverGenerated).toContain('import {\n  createOrm,');
      expect(serverGenerated).not.toContain('requireSchemaRelations');
      expect(serverGenerated).not.toContain('getSchemaTriggers');
      expect(serverGenerated).toContain('initCRPC as baseInitCRPC,');
      expect(serverGenerated).toContain('createGeneratedFunctionReference,');
      expect(serverGenerated).toContain("import schema from '../schema';");
      expect(serverGenerated).not.toContain(
        "import { internal } from '../_generated/api.js';"
      );
      expect(serverGenerated).not.toContain('getGeneratedValue(');
      expect(serverGenerated).toContain('const ormFunctions: OrmFunctions = {');
      expect(serverGenerated).toContain(
        'scheduledMutationBatch: createGeneratedFunctionReference<"mutation", "internal", unknown>("generated/server:scheduledMutationBatch"),'
      );
      expect(serverGenerated).not.toContain('const relations =');
      expect(serverGenerated).toContain(
        'export type QueryCtx = OrmCtx<ServerQueryCtx>;'
      );
      expect(serverGenerated).toContain(
        'export type MutationCtx = OrmCtx<ServerMutationCtx>;'
      );
      expect(serverGenerated).toContain(
        'export type ActionCtx = ServerActionCtx;'
      );
      expect(serverGenerated).toContain(
        'export type GenericCtx = QueryCtx | MutationCtx | ActionCtx;'
      );
      expect(serverGenerated).not.toContain('type InstalledPluginKey =');
      expect(serverGenerated).not.toContain('withPluginApi');
      expect(serverGenerated).not.toContain('export type MigrationCtx =');
      expect(serverGenerated).toContain('export type OrmCtx<');
      expect(serverGenerated).toContain(
        'export type OrmCtx<Ctx extends ServerQueryCtx | ServerMutationCtx = ServerQueryCtx> = GenericOrmCtx<Ctx, typeof ormSchema>;'
      );
      expect(serverGenerated).not.toContain('ResolveOrmSchema');
      expect(serverGenerated).not.toContain('export function defineAuth<');
      expect(serverGenerated).toContain(
        'export const initCRPC = baseInitCRPC.dataModel<DataModel>().context({'
      );
      expect(serverGenerated).toContain('query: (ctx) => withOrm(ctx),');
      expect(serverGenerated).toContain('mutation: (ctx) => withOrm(ctx),');
      expect(serverGenerated).toContain('action: (ctx) => ctx,');
      expect(serverGenerated).not.toContain('const procedureRegistry = {');
      expect(serverGenerated).not.toContain(
        'export function createCaller<TCtx extends'
      );
      expect(serverGenerated).not.toContain(
        'export function createHandler<TCtx extends'
      );
      expect(serverGenerated).toContain('export function withOrm<');
      expect(nestedRuntimeGenerated).toContain('const procedureRegistry = {');
      expect(nestedRuntimeGenerated).not.toContain('const handlerRegistry = {');
      expect(nestedRuntimeGenerated).not.toContain(
        'export type ProcedureCallerContext = QueryCtx | MutationCtx | ActionCtx;'
      );
      expect(nestedRuntimeGenerated).not.toContain(
        'export type ProcedureHandlerContext = QueryCtx | MutationCtx;'
      );
      expect(nestedRuntimeGenerated).toContain(
        'type ProcedureCallerContext = QueryCtx | MutationCallerContext | ActionCtx;'
      );
      expect(nestedRuntimeGenerated).toContain(
        "import type { OrmTriggerContext } from 'kitcn/orm';"
      );
      expect(nestedRuntimeGenerated).toContain(
        'type MutationCallerContext = MutationCtx | OrmTriggerContext<any, MutationCtx>;'
      );
      expect(nestedRuntimeGenerated).toContain(
        'type ProcedureHandlerContext = QueryCtx | MutationCtx;'
      );
      expect(nestedRuntimeGenerated).toContain(
        'createGeneratedRegistryRuntime,'
      );
      expect(nestedRuntimeGenerated).toContain(
        'createGeneratedFunctionReference,'
      );
      expect(nestedRuntimeGenerated).toContain('typedProcedureResolver,');
      expect(nestedRuntimeGenerated).not.toContain(
        'function getGeneratedValue('
      );
      expect(nestedRuntimeGenerated).not.toContain(
        'type ProcedureArgsFromExport<'
      );
      expect(nestedRuntimeGenerated).not.toContain(
        'type ProcedureFunctionReference<'
      );
      expect(nestedRuntimeGenerated).toContain('const procedureRegistry = {');
      expect(nestedRuntimeGenerated).toContain(
        'const handlerRegistry = procedureRegistry;'
      );
      expect(nestedRuntimeGenerated).toContain(
        'type ProcedureCallerRegistry = typeof procedureRegistry;'
      );
      expect(nestedRuntimeGenerated).toContain(
        'type ProcedureHandlerRegistry = typeof handlerRegistry;'
      );
      expect(nestedRuntimeGenerated).toContain(
        'type GeneratedProcedureCaller<'
      );
      expect(nestedRuntimeGenerated).toContain(
        'type GeneratedProcedureHandler<'
      );
      expect(nestedRuntimeGenerated).toContain(
        'type GeneratedRegistryCallerForContext,'
      );
      expect(nestedRuntimeGenerated).toContain(
        'type GeneratedRegistryHandlerForContext,'
      );
      expect(nestedRuntimeGenerated).toContain(
        'const generatedRuntime = createGeneratedRegistryRuntime<'
      );
      expect(nestedRuntimeGenerated).toContain('ProcedureHandlerRegistry');
      expect(nestedRuntimeGenerated).toContain(
        'procedureRegistry,\n  handlerRegistry,\n});'
      );
      expect(nestedRuntimeGenerated).toContain(
        'return generatedRuntime.getCallerFactory()(\n    ctx as any\n  ) as GeneratedProcedureCaller<TCtx>;'
      );
      expect(nestedRuntimeGenerated).toContain(
        'return generatedRuntime.getHandlerFactory()(ctx) as GeneratedProcedureHandler<TCtx>;'
      );
      expect(nestedRuntimeGenerated).not.toContain('_generated/api.js');
      expect(nestedRuntimeGenerated).not.toContain(
        "import { api, internal } from '../_generated/api.js';"
      );
      expect(nestedRuntimeGenerated).not.toContain(
        'import {\n  createGenericCallerFactory,'
      );
      expect(nestedRuntimeGenerated).not.toContain(
        'function createCallerFromRegistryFactory() {'
      );
      expect(nestedRuntimeGenerated).not.toContain(
        'let cachedProcedureRegistry: ProcedureRegistryBundle | undefined;'
      );
      expect(nestedRuntimeGenerated).not.toContain(
        'function getCreateCallerFromRegistry(): CallerFactory {'
      );
      expect(nestedRuntimeGenerated).not.toContain(
        'ProcedureActionCallerFromRegistry'
      );
      expect(nestedRuntimeGenerated).not.toContain(
        'ProcedureScheduleCallerFromRegistry'
      );
      expect(nestedRuntimeGenerated).not.toContain(
        'ProcedureCallerFromRegistry'
      );
      expect(nestedRuntimeGenerated).toContain(
        'export function createItemsQueriesCaller<TCtx extends ProcedureCallerContext>('
      );
      expect(nestedRuntimeGenerated).toContain(
        'export function createItemsQueriesHandler<TCtx extends ProcedureHandlerContext>('
      );
      expect(serverRuntimeGenerated).toContain(
        'export function createServerCaller<TCtx extends ProcedureCallerContext>('
      );
      expect(serverRuntimeGenerated).not.toContain(
        'export function createServerHandler<TCtx extends ProcedureHandlerContext>('
      );
      expect(serverRuntimeGenerated).not.toContain(
        'createGenericHandlerFactory'
      );
      expect(serverRuntimeGenerated).toContain(
        'createGeneratedFunctionReference<"mutation", "internal", typeof import("./server").scheduledMutationBatch>("generated/server:scheduledMutationBatch")'
      );
      expect(serverRuntimeGenerated).toContain(
        'createGeneratedFunctionReference<"mutation", "internal", typeof import("./server").scheduledDelete>("generated/server:scheduledDelete")'
      );
      expect(aggregateRuntimeGenerated).toContain(
        'createGeneratedFunctionReference<"mutation", "internal", typeof import("./aggregate").aggregateBackfill>("generated/aggregate:aggregateBackfill")'
      );
      expect(aggregateRuntimeGenerated).toContain(
        'createGeneratedFunctionReference<"mutation", "internal", typeof import("./aggregate").aggregateBackfillChunk>("generated/aggregate:aggregateBackfillChunk")'
      );
      expect(aggregateRuntimeGenerated).toContain(
        'createGeneratedFunctionReference<"query", "internal", typeof import("./aggregate").aggregateBackfillStatus>("generated/aggregate:aggregateBackfillStatus")'
      );
      expect(serverRuntimeGenerated).toContain(
        'createGeneratedFunctionReference<"mutation", "internal", typeof import("./server").migrationRun>("generated/server:migrationRun")'
      );
      expect(serverRuntimeGenerated).toContain(
        'createGeneratedFunctionReference<"mutation", "internal", typeof import("./server").migrationRunChunk>("generated/server:migrationRunChunk")'
      );
      expect(serverRuntimeGenerated).toContain(
        'createGeneratedFunctionReference<"query", "internal", typeof import("./server").migrationStatus>("generated/server:migrationStatus")'
      );
      expect(serverRuntimeGenerated).toContain(
        'createGeneratedFunctionReference<"mutation", "internal", typeof import("./server").migrationCancel>("generated/server:migrationCancel")'
      );
      expect(serverRuntimeGenerated).toContain(
        'createGeneratedFunctionReference<"mutation", "internal", typeof import("./server").resetChunk>("generated/server:resetChunk")'
      );
      expect(serverRuntimeGenerated).toContain(
        'createGeneratedFunctionReference<"action", "internal", typeof import("./server").reset>("generated/server:reset")'
      );
      expect(nestedRuntimeGenerated).toContain(
        "import type { ActionCtx, MutationCtx, QueryCtx } from '../server';"
      );
      expect(nestedRuntimeGenerated).toContain(
        'createGeneratedFunctionReference<"query", "internal", typeof import("../../items/queries").internalOnly>("items/queries:internalOnly")'
      );
      expect(aggregateGenerated).toContain('aggregateBackfill');
      expect(aggregateGenerated).toContain('aggregateBackfillChunk');
      expect(aggregateGenerated).toContain('aggregateBackfillStatus');
      expect(serverGenerated).toContain('migrationRun');
      expect(serverGenerated).toContain('migrationRunChunk');
      expect(serverGenerated).toContain('migrationStatus');
      expect(serverGenerated).toContain('migrationCancel');
      expect(serverGenerated).toContain('resetChunk');
      expect(serverGenerated).toContain('reset');
      expect(migrationsGenerated).toContain("import schema from '../schema';");
      expect(migrationsGenerated).not.toContain('const relations =');
      expect(migrationsGenerated).toContain(
        'migration: MigrationDefinition<typeof schema>'
      );
      expect(migrationsGenerated).toContain(
        'return baseDefineMigration<typeof schema>(migration);'
      );
      expect(migrationsGenerated).not.toContain('export type MigrationCtx =');
      expect(migrationsGenerated).toContain('export function defineMigration(');
      expect(migrationsGenerated).not.toContain('defineMigrationSet');

      const module = await import(pathToFileURL(outputFile).href);
      expect(module).toHaveProperty('api');
      expect(module).not.toHaveProperty('crpcMeta');

      const api = module.api as any;
      expect(api.http).toBeUndefined();

      // Leaf uses merged metadata on top of a cold generated function ref.
      expect(getFunctionName(api.items.queries.list)).toBe(
        'items/queries:list'
      );
      expect(api.items.queries.list.type).toBe('query');
      expect(api.items.queries.list.auth).toBe('optional');
      expect(api.items.queries.list.role).toBe('admin');
      expect(api.items.queries.list.ratelimit).toBe(10);
      expect(api.items.queries.list.dev).toBe(true);
      expect(api.items.queries.list.functionRef).toBe(api.items.queries.list);
      expect(api.items.queries).not.toHaveProperty('internalOnly');
      expect(api.items.queries).not.toHaveProperty('_private');

      expect(getFunctionName(api.posts.create)).toBe('posts:create');
      expect(api.posts.create.type).toBe('mutation');
      expect(api.posts.create.functionRef).toBe(api.posts.create);

      // Hidden metadata key should not exist anymore.
      expect(Object.keys(api)).not.toContain('__kitcnCrpcMeta');

      // HTTP route map is present on api root and should prefer longer/nested keys.
      expect(api._http['todos.get']).toEqual({
        path: '/api/todos/:id',
        method: 'GET',
      });
      expect(api._http['todos.create']).toEqual({
        path: '/api/todos',
        method: 'POST',
      });
      expect(api._http).not.toHaveProperty('get');
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta omits optional type helpers when schema tables and httpRouter are missing', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeFile(
        path.join(dir, 'node_modules', 'kitcn', 'package.json'),
        JSON.stringify({
          name: 'kitcn',
          type: 'module',
          exports: {
            './server': './server.js',
          },
        })
      );
      writeFile(
        path.join(dir, 'node_modules', 'kitcn', 'server.js'),
        `
        export const createApiLeaf = (fnOrRoot, pathOrMeta, maybeMeta) => {
          const meta = maybeMeta ?? pathOrMeta;
          const fn = Array.isArray(pathOrMeta)
            ? pathOrMeta.reduce((current, segment) => current?.[segment], fnOrRoot)
            : fnOrRoot;
          return Object.assign(fn, meta, { functionRef: fn });
        };
        `.trim()
      );

      writeFile(
        path.join(dir, 'convex', '_generated', 'api.js'),
        `
        export const api = {
          todos: {
            list: { ref: 'todos:list' },
          },
        };
        `.trim()
      );

      writeFile(
        path.join(dir, 'convex', 'todos.ts'),
        `
        export const list = {
          _crpcMeta: {
            type: 'query',
          },
        };
        `.trim()
      );

      writeFile(
        path.join(dir, 'convex', 'schema.ts'),
        `
        export default {};
        `.trim()
      );

      writeFile(
        path.join(dir, 'convex', 'http.ts'),
        `
        export default {};
        `.trim()
      );

      await generateMeta(undefined, { silent: true });

      const { outputFile } = getConvexConfig();
      const generated = fs.readFileSync(outputFile, 'utf-8');
      const serverGenerated = fs.readFileSync(
        path.join(dir, 'convex', 'generated', 'server.ts'),
        'utf-8'
      );
      const serverRuntimeFile = path.join(
        dir,
        'convex',
        'generated',
        'server.runtime.ts'
      );
      const todosRuntimeFile = path.join(
        dir,
        'convex',
        'generated',
        'todos.runtime.ts'
      );
      const todosRuntimeGenerated = fs.readFileSync(todosRuntimeFile, 'utf-8');
      expect(generated).toContain(
        'import type { inferApiInputs, inferApiOutputs } from "kitcn/server";'
      );
      expect(generated).not.toContain('WithHttpRouter');
      expect(generated).toContain('export type Api = typeof api;');
      expect(generated).toContain(
        'export type ApiInputs = inferApiInputs<Api>;'
      );
      expect(generated).toContain(
        'export type ApiOutputs = inferApiOutputs<Api>;'
      );
      expect(generated).not.toContain('export type GenericCtx =');
      expect(generated).not.toContain('GenericOrmCtx');
      expect(generated).not.toContain('export type OrmCtx<');
      expect(generated).not.toContain('export type OrmQueryCtx');
      expect(generated).not.toContain('export type OrmMutationCtx');
      expect(generated).not.toContain('InferSelectModel');
      expect(generated).not.toContain('InferInsertModel');
      expect(generated).not.toContain('TableName');
      expect(generated).not.toContain('export type Select<');
      expect(generated).not.toContain('export type Insert<');
      expect(serverGenerated).toContain(
        'export type QueryCtx = ServerQueryCtx;'
      );
      expect(serverGenerated).toContain(
        'export type MutationCtx = ServerMutationCtx;'
      );
      expect(serverGenerated).toContain(
        'export type ActionCtx = ServerActionCtx;'
      );
      expect(serverGenerated).toContain(
        'export type GenericCtx = QueryCtx | MutationCtx | ActionCtx;'
      );
      expect(serverGenerated).not.toContain('export function defineAuth<');
      expect(serverGenerated).toContain(
        'export const initCRPC = baseInitCRPC.dataModel<DataModel>().context({'
      );
      expect(serverGenerated).not.toContain('const procedureRegistry = {');
      expect(serverGenerated).not.toContain(
        'export function createHandler<TCtx extends'
      );
      expect(serverGenerated).not.toContain('createOrm');
      expect(serverGenerated).toContain('withOrm');
      expect(serverGenerated).not.toContain('scheduledMutationBatch');
      expect(serverGenerated).toContain('export type OrmCtx<');
      expect(fs.existsSync(serverRuntimeFile)).toBe(false);
      expect(todosRuntimeGenerated).toContain(
        "import type { ActionCtx, MutationCtx, QueryCtx } from './server';"
      );
      expect(todosRuntimeGenerated).toContain(
        '/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-unused-vars */'
      );
      expect(todosRuntimeGenerated).toContain(
        "import type { OrmTriggerContext } from 'kitcn/orm';"
      );
      expect(todosRuntimeGenerated).not.toContain('type RuntimeServerModule =');
      expect(todosRuntimeGenerated).toContain(
        'const generatedRuntime = createGeneratedRegistryRuntime<'
      );
      expect(todosRuntimeGenerated).toContain(
        'createGeneratedFunctionReference<"query", "public", typeof import("../todos").list>("todos:list")'
      );
      expect(todosRuntimeGenerated).toContain(
        'return generatedRuntime.getCallerFactory()(\n    ctx as any\n  ) as GeneratedProcedureCaller<TCtx>;'
      );
      expect(todosRuntimeGenerated).not.toContain(
        "import { api, internal } from './_generated/api.js';"
      );
      expect(todosRuntimeGenerated).not.toContain('_generated/api.js');
      expect(todosRuntimeGenerated).toContain(
        'export function createTodosCaller<TCtx extends ProcedureCallerContext>('
      );
      expect(todosRuntimeGenerated).toContain(
        'export function createTodosHandler<TCtx extends ProcedureHandlerContext>('
      );
      expect(todosRuntimeGenerated).not.toContain(
        'export type ProcedureCallerContext ='
      );
      expect(todosRuntimeGenerated).not.toContain(
        'export type ProcedureHandlerContext ='
      );
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta supports first-run runtime placeholders with module-named exports', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeFile(
        path.join(dir, 'node_modules', 'kitcn', 'package.json'),
        JSON.stringify({
          name: 'kitcn',
          type: 'module',
          exports: {
            './server': './server.js',
          },
        })
      );
      writeFile(
        path.join(dir, 'node_modules', 'kitcn', 'server.js'),
        `
        export const createApiLeaf = (fnOrRoot, pathOrMeta, maybeMeta) => {
          const meta = maybeMeta ?? pathOrMeta;
          const fn = Array.isArray(pathOrMeta)
            ? pathOrMeta.reduce((current, segment) => current?.[segment], fnOrRoot)
            : fnOrRoot;
          return Object.assign(fn, meta, { functionRef: fn });
        };
        `.trim()
      );

      writeFile(
        path.join(dir, 'convex', '_generated', 'api.js'),
        `
        export const api = {
          foo: {
            list: { ref: 'foo:list' },
          },
        };
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', 'foo.ts'),
        `
        import { createFooCaller } from './generated/foo.runtime';
        void createFooCaller;

        export const list = {
          _crpcMeta: {
            type: 'query',
          },
        };
        `.trim()
      );
      writeFile(path.join(dir, 'convex', 'schema.ts'), 'export default {};');
      writeFile(path.join(dir, 'convex', 'http.ts'), 'export default {};');

      await generateMeta(undefined, { silent: true });

      const runtimeFile = path.join(
        dir,
        'convex',
        'generated',
        'foo.runtime.ts'
      );
      const runtimeGenerated = fs.readFileSync(runtimeFile, 'utf-8');
      expect(runtimeGenerated).toContain(
        'export function createFooCaller<TCtx extends ProcedureCallerContext>('
      );
      expect(runtimeGenerated).toContain(
        'export function createFooHandler<TCtx extends ProcedureHandlerContext>('
      );
      expect(runtimeGenerated).not.toContain('export function createCaller(');
      expect(runtimeGenerated).not.toContain('export function createHandler(');
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta routes self-importing runtimes via _generated/api only when staticApi is enabled', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeScopedFixture(dir);
      writeFile(
        path.join(dir, 'convex', 'foo.ts'),
        `
        import { createFooHandler } from './generated/foo.runtime';

        export const list = {
          _handler: async (ctx) => {
            const handler = createFooHandler(ctx);
            return handler.detail({});
          },
          _crpcMeta: {
            type: 'query',
          },
        };

        export const detail = {
          _handler: async () => ({ ok: true }),
          _crpcMeta: {
            type: 'query',
          },
        };
        `.trim()
      );

      // Dynamic default (staticApi omitted): emit direct module imports to avoid fullApi cycles
      await generateMeta(undefined, { silent: true });

      const runtimeFile = path.join(
        dir,
        'convex',
        'generated',
        'foo.runtime.ts'
      );
      const dynamicRuntime = fs.readFileSync(runtimeFile, 'utf-8');
      expect(dynamicRuntime).not.toContain('../_generated/api');
      expect(dynamicRuntime).toContain(
        'createGeneratedFunctionReference<"query", "public", typeof import("../foo").detail>("foo:detail")'
      );
      expect(dynamicRuntime).toContain(
        'createGeneratedFunctionReference<"query", "public", typeof import("../foo").list>("foo:list")'
      );

      // Opt-in staticApi: true: route self-importing runtimes via ../_generated/api
      writeFile(
        path.join(dir, 'convex.json'),
        JSON.stringify({ codegen: { staticApi: true } })
      );
      await generateMeta(undefined, { silent: true });

      const staticRuntime = fs.readFileSync(runtimeFile, 'utf-8');
      expect(staticRuntime).toContain(
        "import type { api as generatedApi } from '../_generated/api';"
      );
      expect(staticRuntime).toContain(
        'createGeneratedFunctionReference<"query", "public", typeof generatedApi["foo"]["detail"]>("foo:detail")'
      );
      expect(staticRuntime).toContain(
        'createGeneratedFunctionReference<"query", "public", typeof generatedApi["foo"]["list"]>("foo:list")'
      );
      expect(staticRuntime).not.toContain('typeof import("../foo").detail');
      expect(staticRuntime).not.toContain('typeof import("../foo").list');
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta only imports the generated api roots a module actually uses under staticApi', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeScopedFixture(dir);
      writeFile(
        path.join(dir, 'convex.json'),
        JSON.stringify({ codegen: { staticApi: true } })
      );
      writeFile(
        path.join(dir, 'convex', 'pub.ts'),
        `
        import { createPubHandler } from './generated/pub.runtime';
        void createPubHandler;

        export const list = { _crpcMeta: { type: 'query' } };
        export const detail = { _crpcMeta: { type: 'query' } };
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', 'priv.ts'),
        `
        import { createPrivHandler } from './generated/priv.runtime';
        void createPrivHandler;

        export const sweep = { _crpcMeta: { type: 'mutation', internal: true } };
        export const purge = { _crpcMeta: { type: 'mutation', internal: true } };
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', 'mixed.ts'),
        `
        import { createMixedHandler } from './generated/mixed.runtime';
        void createMixedHandler;

        export const list = { _crpcMeta: { type: 'query' } };
        export const sweep = { _crpcMeta: { type: 'mutation', internal: true } };
        `.trim()
      );

      await generateMeta(undefined, { silent: true });

      const readRuntime = (moduleName: string) =>
        fs.readFileSync(
          path.join(dir, 'convex', 'generated', `${moduleName}.runtime.ts`),
          'utf-8'
        );

      const pubRuntime = readRuntime('pub');
      expect(pubRuntime).toContain(
        "import type { api as generatedApi } from '../_generated/api';"
      );
      expect(pubRuntime).not.toContain('generatedInternal');

      const privRuntime = readRuntime('priv');
      expect(privRuntime).toContain(
        "import type { internal as generatedInternal } from '../_generated/api';"
      );
      expect(privRuntime).not.toContain('generatedApi');

      const mixedRuntime = readRuntime('mixed');
      expect(mixedRuntime).toContain(
        "import type {\n  api as generatedApi,\n  internal as generatedInternal,\n} from '../_generated/api';"
      );
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta parses cold _generated/api imports (internal, components, encodeWire) without node_modules/convex', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      // Cold project: no node_modules/convex and only api.d.ts (no runtime api.js)
      writeFile(
        path.join(dir, 'convex', '_generated', 'api.d.ts'),
        'export declare const api: any; export declare const internal: any; export declare const components: any;'
      );
      writeFile(
        path.join(dir, 'convex', 'jobs', 'workflow.ts'),
        `
        import { decodeWire, encodeWire } from 'kitcn/server';
        import { api, components, internal } from '../_generated/api.js';

        const fnSym = Symbol.for('functionName');
        const refSym = Symbol.for('toReferencePath');

        const encoded = encodeWire({ since: new Date('2026-06-01T00:00:00.000Z') });
        if (encoded.since?.__crpc !== 1 || encoded.since?.t !== '$date') {
          throw new Error('encodeWire shim did not encode Date');
        }
        const decoded = decodeWire(encoded);
        if (!(decoded.since instanceof Date)) {
          throw new Error('decodeWire shim did not restore Date');
        }
        if (internal.jobs.workflow.run[fnSym] !== 'jobs/workflow:run') {
          throw new Error('internal placeholder returned wrong functionName');
        }
        if (api.jobs.workflow.default[fnSym] !== 'jobs/workflow') {
          throw new Error('default export placeholder returned wrong functionName');
        }
        if (
          Object.prototype.toString.call(internal.jobs.workflow.run) !==
          '[object FunctionReference]'
        ) {
          throw new Error('placeholder missing FunctionReference toStringTag');
        }
        if (
          components.workflow.lib.start[refSym] !==
          '_reference/childComponent/workflow/lib/start'
        ) {
          throw new Error('components placeholder returned wrong toReferencePath');
        }

        export const run = {
          _crpcMeta: { type: 'mutation', internal: true },
        };
        `.trim()
      );

      await generateMeta(undefined, { silent: true });

      const runtimeFile = path.join(
        dir,
        'convex',
        'generated',
        'jobs',
        'workflow.runtime.ts'
      );
      expect(fs.existsSync(runtimeFile)).toBe(true);
      expect(fs.readFileSync(runtimeFile, 'utf-8')).toContain(
        '"jobs/workflow:run"'
      );
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta parses cold crons.ts calling real cronJobs().interval() with encodeWire(Date)', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();
    const repoConvexPkg = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../../../../node_modules/convex'
    );

    process.chdir(dir);
    try {
      fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
      fs.symlinkSync(repoConvexPkg, path.join(dir, 'node_modules', 'convex'));

      writeFile(
        path.join(dir, 'convex', 'crons.ts'),
        `
        import { cronJobs } from 'convex/server';
        import { encodeWire } from 'kitcn/server';
        import { internal } from './_generated/api';

        const crons = cronJobs();
        crons.interval(
          'dispatch',
          { minutes: 5 },
          internal.jobs.dispatch,
          encodeWire({ since: new Date('2026-06-01T00:00:00.000Z') })
        );

        export const ping = {
          _crpcMeta: { type: 'query', internal: true },
        };
        export default crons;
        `.trim()
      );

      await generateMeta(undefined, { silent: true });

      expect(
        fs.existsSync(path.join(dir, 'convex', 'generated', 'crons.runtime.ts'))
      ).toBe(true);
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta ignores exported _generated/api proxy references in cold and warm modules', async () => {
    const repoConvexPkg = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../../../../node_modules/convex'
    );

    for (const withRealConvex of [false, true]) {
      const dir = mkTempDir();
      const oldCwd = process.cwd();
      process.chdir(dir);
      try {
        if (withRealConvex) {
          fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
          fs.symlinkSync(
            repoConvexPkg,
            path.join(dir, 'node_modules', 'convex')
          );
          writeFile(
            path.join(dir, 'convex', '_generated', 'api.js'),
            `
            import { anyApi, componentsGeneric } from 'convex/server';
            export const api = anyApi;
            export const internal = anyApi;
            export const components = componentsGeneric();
            `.trim()
          );
        }
        writeFile(
          path.join(dir, 'convex', 'workflows.ts'),
          `
          import { api, components, internal } from './_generated/api';

          export const dispatchRef = internal.jobs.dispatch;
          export const publicRef = api.jobs.list;
          export const wf = components.workflow;
          export const ping = {
            _crpcMeta: { type: 'query', internal: true },
          };
          `.trim()
        );

        await generateMeta(undefined, { silent: true });

        const runtimeFile = path.join(
          dir,
          'convex',
          'generated',
          'workflows.runtime.ts'
        );
        const runtimeGenerated = fs.readFileSync(runtimeFile, 'utf-8');
        expect(runtimeGenerated).toContain('"workflows:ping"');
        expect(runtimeGenerated).not.toContain('dispatchRef');
        expect(runtimeGenerated).not.toContain('publicRef');
        expect(runtimeGenerated).not.toContain('"wf"');
      } finally {
        process.chdir(oldCwd);
      }
    }
  });

  test('generateMeta supports scaffolded crpc imports during first-run placeholder generation', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();
    const errorLines: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => {
      errorLines.push(args.map(String).join(' '));
    };

    process.chdir(dir);
    try {
      writeScopedFixture(dir);
      writeFile(
        path.join(dir, 'convex', 'lib', 'crpc.ts'),
        `
        import { initCRPC } from '../generated/server';

        const c = initCRPC
          .meta<{
            auth?: 'optional' | 'required';
          }>()
          .create();

        export const publicRoute = c.httpAction;
        export const router = c.router;
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', 'http.ts'),
        `
        import './lib/crpc';

        export default {};
        `.trim()
      );

      await expect(generateMeta(undefined, { silent: true })).resolves.toBe(
        undefined
      );

      expect(errorLines).toEqual([]);
      const serverGenerated = fs.readFileSync(
        path.join(dir, 'convex', 'generated', 'server.ts'),
        'utf8'
      );
      expect(serverGenerated).toContain('export const initCRPC =');
      expect(
        fs.readFileSync(
          path.join(oldCwd, 'packages', 'kitcn', 'src', 'cli', 'codegen.ts'),
          'utf8'
        )
      ).toContain('return `// @ts-nocheck');
      expect(
        fs.readFileSync(
          path.join(
            oldCwd,
            'packages',
            'kitcn',
            'src',
            'cli',
            'backend-core.ts'
          ),
          'utf8'
        )
      ).toContain(
        'const INIT_GENERATED_SERVER_STUB_TEMPLATE = `// @ts-nocheck'
      );
    } finally {
      console.error = originalError;
      process.chdir(oldCwd);
    }
  });

  test('generateMeta trims configured path segments from runtime symbol names', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeFile(
        path.join(dir, 'node_modules', 'kitcn', 'package.json'),
        JSON.stringify({
          name: 'kitcn',
          type: 'module',
          exports: {
            './server': './server.js',
          },
        })
      );
      writeFile(
        path.join(dir, 'node_modules', 'kitcn', 'server.js'),
        `
        export const createApiLeaf = (fnOrRoot, pathOrMeta, maybeMeta) => {
          const meta = maybeMeta ?? pathOrMeta;
          const fn = Array.isArray(pathOrMeta)
            ? pathOrMeta.reduce((current, segment) => current?.[segment], fnOrRoot)
            : fnOrRoot;
          return Object.assign(fn, meta, { functionRef: fn });
        };
        `.trim()
      );

      writeFile(
        path.join(dir, 'convex', '_generated', 'api.js'),
        `
        export const api = {
          plugins: {
            resend: {
              list: { ref: 'plugins:resend:list' },
            },
          },
        };
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', 'plugins', 'resend.ts'),
        `
        export const list = {
          _crpcMeta: {
            type: 'query',
          },
        };
        `.trim()
      );
      writeFile(path.join(dir, 'convex', 'schema.ts'), 'export default {};');
      writeFile(path.join(dir, 'convex', 'http.ts'), 'export default {};');

      await generateMeta(undefined, {
        silent: true,
        trimSegments: ['plugins'],
      });

      const runtimeFile = path.join(
        dir,
        'convex',
        'generated',
        'plugins',
        'resend.runtime.ts'
      );
      const runtimeGenerated = fs.readFileSync(runtimeFile, 'utf-8');
      expect(runtimeGenerated).toContain(
        'export function createResendCaller<TCtx extends ProcedureCallerContext>('
      );
      expect(runtimeGenerated).toContain(
        'export function createResendHandler<TCtx extends ProcedureHandlerContext>('
      );
      expect(runtimeGenerated).not.toContain(
        'export function createPluginsResendCaller<'
      );
      expect(runtimeGenerated).not.toContain(
        'export function createPluginsResendHandler<'
      );
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta always trims plugins segment even when trimSegments omits it', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeFile(
        path.join(dir, 'node_modules', 'kitcn', 'package.json'),
        JSON.stringify({
          name: 'kitcn',
          type: 'module',
          exports: {
            './server': './server.js',
          },
        })
      );
      writeFile(
        path.join(dir, 'node_modules', 'kitcn', 'server.js'),
        `
        export const createApiLeaf = (fnOrRoot, pathOrMeta, maybeMeta) => {
          const meta = maybeMeta ?? pathOrMeta;
          const fn = Array.isArray(pathOrMeta)
            ? pathOrMeta.reduce((current, segment) => current?.[segment], fnOrRoot)
            : fnOrRoot;
          return Object.assign(fn, meta, { functionRef: fn });
        };
        `.trim()
      );

      writeFile(
        path.join(dir, 'convex', '_generated', 'api.js'),
        `
        export const api = {
          plugins: {
            resend: {
              list: { ref: 'plugins:resend:list' },
            },
          },
        };
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', 'plugins', 'resend.ts'),
        `
        export const list = {
          _crpcMeta: {
            type: 'query',
          },
        };
        `.trim()
      );
      writeFile(path.join(dir, 'convex', 'schema.ts'), 'export default {};');
      writeFile(path.join(dir, 'convex', 'http.ts'), 'export default {};');

      await generateMeta(undefined, {
        silent: true,
        trimSegments: ['generated'],
      });

      const runtimeFile = path.join(
        dir,
        'convex',
        'generated',
        'plugins',
        'resend.runtime.ts'
      );
      const runtimeGenerated = fs.readFileSync(runtimeFile, 'utf-8');
      expect(runtimeGenerated).toContain(
        'export function createResendCaller<TCtx extends ProcedureCallerContext>('
      );
      expect(runtimeGenerated).not.toContain(
        'export function createPluginsResendCaller<'
      );
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta trims generated segment by default', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeFile(
        path.join(dir, 'node_modules', 'kitcn', 'package.json'),
        JSON.stringify({
          name: 'kitcn',
          type: 'module',
          exports: {
            './server': './server.js',
          },
        })
      );
      writeFile(
        path.join(dir, 'node_modules', 'kitcn', 'server.js'),
        `
        export const createApiLeaf = (fnOrRoot, pathOrMeta, maybeMeta) => {
          const meta = maybeMeta ?? pathOrMeta;
          const fn = Array.isArray(pathOrMeta)
            ? pathOrMeta.reduce((current, segment) => current?.[segment], fnOrRoot)
            : fnOrRoot;
          return Object.assign(fn, meta, { functionRef: fn });
        };
        `.trim()
      );

      writeFile(
        path.join(dir, 'convex', '_generated', 'api.js'),
        `
        export const api = {
          plugins: {
            generated: {
              resend: {
                list: { ref: 'plugins:generated:resend:list' },
              },
            },
          },
        };
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', 'plugins', 'generated', 'resend.ts'),
        `
        export const list = {
          _crpcMeta: {
            type: 'query',
          },
        };
        `.trim()
      );
      writeFile(path.join(dir, 'convex', 'schema.ts'), 'export default {};');
      writeFile(path.join(dir, 'convex', 'http.ts'), 'export default {};');

      await generateMeta(undefined, {
        silent: true,
      });

      const runtimeFile = path.join(
        dir,
        'convex',
        'generated',
        'plugins',
        'generated',
        'resend.runtime.ts'
      );
      const runtimeGenerated = fs.readFileSync(runtimeFile, 'utf-8');
      expect(runtimeGenerated).toContain(
        'export function createResendCaller<TCtx extends ProcedureCallerContext>('
      );
      expect(runtimeGenerated).not.toContain(
        'export function createGeneratedResendCaller<'
      );
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta appends stable hash suffix when trimmed runtime symbol names collide', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeFile(
        path.join(dir, 'node_modules', 'kitcn', 'package.json'),
        JSON.stringify({
          name: 'kitcn',
          type: 'module',
          exports: {
            './server': './server.js',
          },
        })
      );
      writeFile(
        path.join(dir, 'node_modules', 'kitcn', 'server.js'),
        `
        export const createApiLeaf = (fnOrRoot, pathOrMeta, maybeMeta) => {
          const meta = maybeMeta ?? pathOrMeta;
          const fn = Array.isArray(pathOrMeta)
            ? pathOrMeta.reduce((current, segment) => current?.[segment], fnOrRoot)
            : fnOrRoot;
          return Object.assign(fn, meta, { functionRef: fn });
        };
        `.trim()
      );

      writeFile(
        path.join(dir, 'convex', '_generated', 'api.js'),
        `
        export const api = {
          plugins: {
            "foo-bar": {
              list: { ref: 'plugins:foo-bar:list' },
            },
            foo_bar: {
              list: { ref: 'plugins:foo_bar:list' },
            },
          },
        };
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', 'plugins', 'foo-bar.ts'),
        `
        export const list = {
          _crpcMeta: {
            type: 'query',
          },
        };
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', 'plugins', 'foo_bar.ts'),
        `
        export const list = {
          _crpcMeta: {
            type: 'query',
          },
        };
        `.trim()
      );
      writeFile(path.join(dir, 'convex', 'schema.ts'), 'export default {};');
      writeFile(path.join(dir, 'convex', 'http.ts'), 'export default {};');

      await generateMeta(undefined, {
        silent: true,
        trimSegments: ['plugins'],
      });

      const firstRuntime = fs.readFileSync(
        path.join(dir, 'convex', 'generated', 'plugins', 'foo-bar.runtime.ts'),
        'utf-8'
      );
      const secondRuntime = fs.readFileSync(
        path.join(dir, 'convex', 'generated', 'plugins', 'foo_bar.runtime.ts'),
        'utf-8'
      );
      const combinedRuntime = `${firstRuntime}\n${secondRuntime}`;

      expect(combinedRuntime).toContain(
        'export function createFooBarPluginsCaller<TCtx extends ProcedureCallerContext>('
      );
      expect(combinedRuntime).toMatch(HASHED_RUNTIME_CALLER_RE);
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta keeps table helpers but omits Orm* helpers when schema relations metadata is missing', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeFile(
        path.join(dir, 'node_modules', 'kitcn', 'package.json'),
        JSON.stringify({
          name: 'kitcn',
          type: 'module',
          exports: {
            './server': './server.js',
          },
        })
      );
      writeFile(
        path.join(dir, 'node_modules', 'kitcn', 'server.js'),
        `
        export const createApiLeaf = (fnOrRoot, pathOrMeta, maybeMeta) => {
          const meta = maybeMeta ?? pathOrMeta;
          const fn = Array.isArray(pathOrMeta)
            ? pathOrMeta.reduce((current, segment) => current?.[segment], fnOrRoot)
            : fnOrRoot;
          return Object.assign(fn, meta, { functionRef: fn });
        };
        `.trim()
      );

      writeFile(
        path.join(dir, 'convex', '_generated', 'api.js'),
        `
        export const api = {
          todos: {
            list: { ref: 'todos:list' },
          },
        };
        `.trim()
      );

      writeFile(
        path.join(dir, 'convex', 'todos.ts'),
        `
        export const list = {
          _crpcMeta: {
            type: 'query',
          },
        };
        `.trim()
      );

      writeFile(
        path.join(dir, 'convex', 'schema.ts'),
        `
        export const tables = {
          todos: { table: 'todos' },
        };
        export default {};
        `.trim()
      );

      writeFile(
        path.join(dir, 'convex', 'http.ts'),
        `
        export default {};
        `.trim()
      );

      await generateMeta(undefined, { silent: true });

      const { outputFile } = getConvexConfig();
      const generated = fs.readFileSync(outputFile, 'utf-8');
      const serverGeneratedFile = path.join(
        dir,
        'convex',
        'generated',
        'server.ts'
      );
      const serverGenerated = fs.readFileSync(serverGeneratedFile, 'utf-8');
      const serverRuntimeFile = path.join(
        dir,
        'convex',
        'generated',
        'server.runtime.ts'
      );
      expect(generated).not.toContain('export type GenericCtx =');
      expect(generated).toContain(
        'export type TableName = keyof typeof tables;'
      );
      expect(generated).toContain(
        'export type Select<T extends TableName> = InferSelectModel<(typeof tables)[T]>;'
      );
      expect(generated).toContain(
        'export type Insert<T extends TableName> = InferInsertModel<(typeof tables)[T]>;'
      );

      expect(generated).not.toContain('import type { relations }');
      expect(generated).not.toContain('GenericOrmCtx');
      expect(generated).not.toContain('export type OrmCtx<');
      expect(generated).not.toContain('export type OrmQueryCtx');
      expect(generated).not.toContain('export type OrmMutationCtx');
      expect(serverGenerated).toContain(
        'export type QueryCtx = ServerQueryCtx;'
      );
      expect(serverGenerated).toContain(
        'export type MutationCtx = ServerMutationCtx;'
      );
      expect(serverGenerated).toContain(
        'export type ActionCtx = ServerActionCtx;'
      );
      expect(serverGenerated).toContain(
        'export type GenericCtx = QueryCtx | MutationCtx | ActionCtx;'
      );
      expect(serverGenerated).not.toContain('export function defineAuth<');
      expect(serverGenerated).toContain(
        'export const initCRPC = baseInitCRPC.dataModel<DataModel>().context({'
      );
      expect(serverGenerated).toContain('query: (ctx) => ctx,');
      expect(serverGenerated).toContain('mutation: (ctx) => ctx,');
      expect(serverGenerated).toContain('action: (ctx) => ctx,');
      expect(serverGenerated).not.toContain('createOrm');
      expect(serverGenerated).toContain('export function withOrm<');
      expect(serverGenerated).not.toContain('scheduledMutationBatch');
      expect(serverGenerated).toContain(
        'export type OrmCtx<Ctx = QueryCtx> = Ctx;'
      );
      expect(fs.existsSync(serverRuntimeFile)).toBe(false);
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta wires schema triggers metadata into generated orm module', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeFile(
        path.join(dir, 'node_modules', 'kitcn', 'package.json'),
        JSON.stringify({
          name: 'kitcn',
          type: 'module',
          exports: {
            './server': './server.js',
          },
        })
      );
      writeFile(
        path.join(dir, 'node_modules', 'kitcn', 'server.js'),
        `
        export const createApiLeaf = (fnOrRoot, pathOrMeta, maybeMeta) => {
          const meta = maybeMeta ?? pathOrMeta;
          const fn = Array.isArray(pathOrMeta)
            ? pathOrMeta.reduce((current, segment) => current?.[segment], fnOrRoot)
            : fnOrRoot;
          return Object.assign(fn, meta, { functionRef: fn });
        };
        `.trim()
      );

      writeFile(
        path.join(dir, 'convex', '_generated', 'api.js'),
        `
        export const api = {
          todos: {
            list: { ref: 'todos:list' },
          },
        };
        `.trim()
      );

      writeFile(
        path.join(dir, 'convex', 'todos.ts'),
        `
        export const list = {
          _crpcMeta: {
            type: 'query',
          },
        };
        `.trim()
      );

      writeFile(
        path.join(dir, 'convex', 'schema.ts'),
        `
        const OrmSchemaOptions = Symbol.for('kitcn:OrmSchemaOptions');
        const OrmSchemaRelations = Symbol.for('kitcn:OrmSchemaRelations');
        const OrmSchemaTriggers = Symbol.for('kitcn:OrmSchemaTriggers');
        export const tables = {
          todos: { table: 'todos' },
        };
        const schema = { tables };
        Object.defineProperty(schema, OrmSchemaOptions, {
          value: {},
          enumerable: false,
        });
        Object.defineProperty(schema, OrmSchemaRelations, {
          value: {
            todos: { table: tables.todos },
          },
          enumerable: false,
        });
        Object.defineProperty(schema, OrmSchemaTriggers, {
          value: {
            todos: {},
          },
          enumerable: false,
        });
        export default schema;
        `.trim()
      );

      await generateMeta(undefined, { silent: true });

      const generatedServerFile = path.join(
        dir,
        'convex',
        'generated',
        'server.ts'
      );
      const generatedServer = fs.readFileSync(generatedServerFile, 'utf-8');
      expect(generatedServer).toContain("import schema from '../schema';");
      expect(generatedServer).not.toContain('const relations =');
      expect(generatedServer).not.toContain('const triggers =');
      expect(generatedServer).toContain('const ormSchema = schema;');
      expect(generatedServer).toContain('schema: ormSchema,');
      expect(generatedServer).toContain('ormFunctions,');
      // Every procedure module imports this file, so an unused optional
      // runtime named here lands in every Convex function of the app. This
      // schema declares no aggregate/rank index and the app has no migrations
      // manifest, so neither runtime may appear.
      expect(generatedServer).not.toContain('kitcn/orm/aggregate-index');
      expect(generatedServer).not.toContain('kitcn/orm/migrations');
      expect(generatedServer).not.toContain('capabilities:');
      const generatedAggregate = fs.readFileSync(
        path.join(dir, 'convex', 'generated', 'aggregate.ts'),
        'utf-8'
      );
      expect(generatedAggregate).toContain(
        "import { aggregateCapability } from 'kitcn/orm/aggregate-index';"
      );
      expect(generatedAggregate).toContain(
        'capabilities: [aggregateCapability()],'
      );
      expect(generatedAggregate).toContain('aggregateBackfillStatus,');
      expect(generatedServer).toContain(
        '"generated/aggregate:aggregateBackfillChunk"'
      );
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generated orm module registers the capabilities the app uses', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();
    process.chdir(dir);

    try {
      writeRealOrmFixture(dir);
      writeFile(
        path.join(dir, 'package.json'),
        JSON.stringify({ name: 'caps-both', private: true, type: 'module' })
      );
      writeFile(
        path.join(dir, 'convex', 'schema.ts'),
        `
        import { aggregateIndex, convexTable, defineSchema, text } from 'kitcn/orm';

        export const todos = convexTable(
          'todos',
          { title: text().notNull() },
          (t) => [aggregateIndex('byTitle').on(t.title)]
        );

        export default defineSchema({ todos });
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', 'migrations', 'manifest.ts'),
        `
        import { defineMigrationSet } from 'kitcn/orm';

        export const migrations = defineMigrationSet([]);
        `.trim()
      );

      await generateMeta(undefined, { silent: true });

      const generatedServer = fs.readFileSync(
        path.join(dir, 'convex', 'generated', 'server.ts'),
        'utf-8'
      );
      expect(generatedServer).toContain(
        "import { aggregateCapability } from 'kitcn/orm/aggregate-index';"
      );
      expect(generatedServer).toContain(
        "import { migrationCapability } from 'kitcn/orm/migrations';"
      );
      expect(generatedServer).toContain(
        'capabilities: [aggregateCapability(), migrationCapability()],'
      );
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generated orm module registers the aggregate capability alone', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();
    process.chdir(dir);

    try {
      writeRealOrmFixture(dir);
      writeFile(
        path.join(dir, 'package.json'),
        JSON.stringify({
          name: 'caps-aggregate',
          private: true,
          type: 'module',
        })
      );
      writeFile(
        path.join(dir, 'convex', 'schema.ts'),
        `
        import { convexTable, defineSchema, rankIndex, integer, text } from 'kitcn/orm';

        export const scores = convexTable(
          'scores',
          { player: text().notNull(), points: integer().notNull() },
          (t) => [
            rankIndex('byPoints')
              .all()
              .orderBy({ column: t.points, direction: 'desc' }),
          ]
        );

        export default defineSchema({ scores });
        `.trim()
      );

      await generateMeta(undefined, { silent: true });

      const generatedServer = fs.readFileSync(
        path.join(dir, 'convex', 'generated', 'server.ts'),
        'utf-8'
      );
      expect(generatedServer).toContain(
        "import { aggregateCapability } from 'kitcn/orm/aggregate-index';"
      );
      expect(generatedServer).not.toContain('kitcn/orm/migrations');
      expect(generatedServer).toContain(
        'capabilities: [aggregateCapability()],'
      );
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta regenerates a generated/server.ts that predates the aggregate capability', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();
    process.chdir(dir);

    try {
      writeRealOrmFixture(dir);
      writeFile(
        path.join(dir, 'package.json'),
        JSON.stringify({ name: 'stale-server', private: true, type: 'module' })
      );
      writeFile(
        path.join(dir, 'convex', 'schema.ts'),
        `
        import { aggregateIndex, convexTable, defineSchema, integer, text } from 'kitcn/orm';

        export const orders = convexTable(
          'orders',
          { orgId: text().notNull(), amount: integer().notNull() },
          (t) => [aggregateIndex('orders_by_org').on(t.orgId).sum(t.amount)]
        );

        export default defineSchema({ orders });
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', '_generated', 'server.js'),
        `
        export const httpAction = () => ({});
        export const internalMutation = () => ({});
        export const internalQuery = () => ({});
        `.trim()
      );
      // The shape kitcn emitted before createOrm() required capabilities: a
      // schema with an aggregateIndex, but no capability registered.
      const generatedServerFile = path.join(
        dir,
        'convex',
        'generated',
        'server.ts'
      );
      writeFile(
        generatedServerFile,
        `
// biome-ignore-all format: generated
// This file is auto-generated by kitcn
// Do not edit manually. Run \`kitcn codegen\` to regenerate.

import { createOrm, type GenericOrmCtx, type OrmFunctions } from 'kitcn/orm';
import {
  createGeneratedFunctionReference,
  initCRPC as baseInitCRPC,
  registerProcedureNameLookup,
} from 'kitcn/server';
import type { DataModel } from '../_generated/dataModel';
import type {
  ActionCtx as ServerActionCtx,
  MutationCtx as ServerMutationCtx,
  QueryCtx as ServerQueryCtx,
} from '../_generated/server';
import { httpAction, internalMutation } from '../_generated/server';
import schema from '../schema';

const ormFunctions: OrmFunctions = {
  scheduledMutationBatch: createGeneratedFunctionReference<"mutation", "internal", unknown>("generated/server:scheduledMutationBatch"),
  scheduledDelete: createGeneratedFunctionReference<"mutation", "internal", unknown>("generated/server:scheduledDelete"),
};
const ormSchema = schema;

registerProcedureNameLookup({}, "convex");

export const orm = createOrm({
  schema: ormSchema,
  ormFunctions,
  internalMutation,
});

export type OrmCtx<Ctx extends ServerQueryCtx | ServerMutationCtx = ServerQueryCtx> = GenericOrmCtx<Ctx, typeof ormSchema>;
export type QueryCtx = OrmCtx<ServerQueryCtx>;
export type MutationCtx = OrmCtx<ServerMutationCtx>;
export type ActionCtx = ServerActionCtx;
export type GenericCtx = QueryCtx | MutationCtx | ActionCtx;

export function withOrm<Ctx extends ServerQueryCtx | ServerMutationCtx>(ctx: Ctx) {
  return orm.with(ctx) as OrmCtx<Ctx>;
}

export const initCRPC = baseInitCRPC.dataModel<DataModel>().context({
  query: (ctx) => withOrm(ctx),
  mutation: (ctx) => withOrm(ctx),
  action: (ctx) => ctx,
});
export { httpAction, internalMutation };
`.trim()
      );
      writeFile(
        path.join(dir, 'convex', 'orders.ts'),
        `
        import { initCRPC } from './generated/server';

        const c = initCRPC.create();

        export const list = c.query.query(async () => []);
        `.trim()
      );

      await expect(generateMeta(undefined, { silent: true })).resolves.toBe(
        undefined
      );

      const generatedServer = fs.readFileSync(generatedServerFile, 'utf-8');
      expect(generatedServer).toContain(
        "import { aggregateCapability } from 'kitcn/orm/aggregate-index';"
      );
      expect(generatedServer).toContain(
        'capabilities: [aggregateCapability()],'
      );

      // The repair lands before the parse loop, so the same run still collects
      // procedure metadata rather than degrading to an empty lookup.
      expect(
        fs.readFileSync(
          path.join(dir, 'convex', 'generated', 'procedure-names.gen.ts'),
          'utf-8'
        )
      ).toContain('name: "orders:list"');

      // Idempotent: a second run over the repaired tree changes nothing.
      await expect(generateMeta(undefined, { silent: true })).resolves.toBe(
        undefined
      );
      expect(fs.readFileSync(generatedServerFile, 'utf-8')).toBe(
        generatedServer
      );
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta replaces a stale generated server during cold bootstrap', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeScopedFixture(dir);
      writeFile(
        path.join(dir, 'convex', 'generated', 'server.ts'),
        `
        throw new Error('stale generated server loaded');
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', 'lib', 'crpc.ts'),
        `
        import { initCRPC } from '../generated/server';

        const c = initCRPC.meta<{}>().create();

        export const publicQuery = c.query;
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', 'todos.ts'),
        `
        import { publicQuery } from './lib/crpc';

        export const list = publicQuery.query(async () => []);
        `.trim()
      );

      await expect(generateMeta(undefined, { silent: true })).resolves.toBe(
        undefined
      );
      expect(
        fs.readFileSync(
          path.join(dir, 'convex', 'generated', 'server.ts'),
          'utf-8'
        )
      ).not.toContain('stale generated server loaded');
      expect(
        fs.readFileSync(
          path.join(dir, 'convex', 'generated', 'procedure-names.gen.ts'),
          'utf-8'
        )
      ).toContain('"todos:list"');
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta keeps the procedure name lookup across a scoped run', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeScopedFixture(dir);
      writeFile(
        path.join(dir, 'convex', 'lib', 'crpc.ts'),
        `
        import { initCRPC } from '../generated/server';

        const c = initCRPC.meta<{}>().create();

        export const publicQuery = c.query;
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', 'todos.ts'),
        `
        import { publicQuery } from './lib/crpc';

        export const list = publicQuery.query(async () => []);
        `.trim()
      );

      await generateMeta(undefined, { silent: true });

      const procedureNamesFile = path.join(
        dir,
        'convex',
        'generated',
        'procedure-names.gen.ts'
      );
      const afterFullRun = fs.readFileSync(procedureNamesFile, 'utf-8');
      expect(afterFullRun).toContain('"todos:list"');

      // A scoped run never parses modules, so it must not rewrite parse-derived
      // output with the empty lookup it happens to be holding.
      await generateMeta(undefined, { silent: true, scope: 'orm' });
      expect(fs.readFileSync(procedureNamesFile, 'utf-8')).toBe(afterFullRun);

      await generateMeta(undefined, { silent: true, scope: 'auth' });
      expect(fs.readFileSync(procedureNamesFile, 'utf-8')).toBe(afterFullRun);
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta migrates an inline procedure lookup during a first scoped run', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeScopedFixture(dir);
      writeFile(
        path.join(dir, 'convex', 'generated', 'server.ts'),
        `
        registerProcedureNameLookup(
          {
            "todos.ts": [{ column: 1, line: 4, name: "todos:list" }],
          },
          "convex"
        );
        `.trim()
      );

      await generateMeta(undefined, { silent: true, scope: 'orm' });

      expect(
        fs.readFileSync(
          path.join(dir, 'convex', 'generated', 'procedure-names.gen.ts'),
          'utf-8'
        )
      ).toContain('"todos:list"');
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta leaves generated/server.ts importable after a fatal parse failure', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeScopedFixture(dir);
      writeFile(
        path.join(dir, 'convex', 'broken.ts'),
        `
        throw new Error('parse failure');
        export const list = { _crpcMeta: { type: 'query' } };
        `.trim()
      );

      await expect(generateMeta(undefined, { silent: true })).rejects.toThrow(
        'kitcn codegen aborted because module parsing failed'
      );

      // Rolling the leaf back would leave an unresolvable import behind in any
      // server.ts the aborted run did not also remove.
      const serverFile = path.join(dir, 'convex', 'generated', 'server.ts');
      if (fs.existsSync(serverFile)) {
        expect(
          fs.existsSync(
            path.join(dir, 'convex', 'generated', 'procedure-names.gen.ts')
          )
        ).toBe(true);
      }
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta fails instead of downgrading generated output when the schema cannot load', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeRealOrmFixture(dir);
      writeFile(
        path.join(dir, 'package.json'),
        JSON.stringify({ name: 'schema-boom', private: true, type: 'module' })
      );
      writeFile(
        path.join(dir, 'convex', 'schema.ts'),
        `
        import { convexTable, defineSchema, text } from 'kitcn/orm';

        export const todos = convexTable('todos', { title: text().notNull() });

        export default defineSchema({ todos });
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', '_generated', 'server.js'),
        `
        export const httpAction = () => ({});
        export const internalMutation = () => ({});
        export const internalQuery = () => ({});
        `.trim()
      );

      await generateMeta(undefined, { silent: true });
      const aggregateFile = path.join(
        dir,
        'convex',
        'generated',
        'aggregate.ts'
      );
      expect(fs.existsSync(aggregateFile)).toBe(true);
      const ormServer = fs.readFileSync(
        path.join(dir, 'convex', 'generated', 'server.ts'),
        'utf-8'
      );

      // A schema that throws must not read as "this project has no ORM": that
      // would rewrite server.ts as the non-ORM variant and delete aggregate.ts.
      writeFile(
        path.join(dir, 'convex', 'schema.ts'),
        `
        throw new Error('schema boom');
        `.trim()
      );

      await expect(generateMeta(undefined, { silent: true })).rejects.toThrow(
        'kitcn codegen could not load'
      );
      expect(fs.existsSync(aggregateFile)).toBe(true);
      expect(
        fs.readFileSync(
          path.join(dir, 'convex', 'generated', 'server.ts'),
          'utf-8'
        )
      ).toBe(ormServer);
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta fails on a table definition error in the schema', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeRealOrmFixture(dir);
      writeFile(
        path.join(dir, 'package.json'),
        JSON.stringify({
          name: 'schema-invalid',
          private: true,
          type: 'module',
        })
      );
      writeFile(
        path.join(dir, 'convex', 'schema.ts'),
        `
        import { convexTable, defineSchema, index, text } from 'kitcn/orm';

        export const todos = convexTable(
          'todos',
          { title: text().notNull() },
          () => [index('by_title') as any]
        );

        export default defineSchema({ todos });
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', '_generated', 'server.js'),
        `
        export const httpAction = () => ({});
        export const internalMutation = () => ({});
        export const internalQuery = () => ({});
        `.trim()
      );

      await expect(generateMeta(undefined, { silent: true })).rejects.toThrow(
        TABLE_DEFINITION_ERROR
      );
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta fails on a kitcn table definition error inside a Convex schema', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeRealOrmFixture(dir);
      writeFile(
        path.join(dir, 'package.json'),
        JSON.stringify({
          name: 'native-invalid',
          private: true,
          type: 'module',
        })
      );
      fs.symlinkSync(
        fileURLToPath(
          new URL('../../../../node_modules/convex', import.meta.url)
        ),
        path.join(dir, 'node_modules', 'convex'),
        'dir'
      );
      writeFile(
        path.join(dir, 'convex', 'schema.ts'),
        `
        import { defineSchema } from 'convex/server';
        import { convexTable, index, text } from 'kitcn/orm';

        export const todos = convexTable(
          'todos',
          { title: text().notNull() },
          () => [index('by_title') as any]
        );

        export default defineSchema({ todos });
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', '_generated', 'server.js'),
        `
        export const httpAction = () => ({});
        export const internalMutation = () => ({});
        export const internalQuery = () => ({});
        `.trim()
      );

      await expect(generateMeta(undefined, { silent: true })).rejects.toThrow(
        TABLE_DEFINITION_ERROR
      );
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta does not validate fabricated values for required env fields', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();
    const previousSecret = process.env.REQUIRED_CODEGEN_SECRET;

    process.chdir(dir);
    // biome-ignore lint/performance/noDelete: the test requires a truly absent env key
    delete process.env.REQUIRED_CODEGEN_SECRET;
    try {
      writeScopedFixture(dir);
      writeRealOrmFixture(dir);
      writeFile(
        path.join(dir, 'convex', 'schema.ts'),
        `
        import { createEnv } from 'kitcn/server';

        const requiredString = {
          safeParse(value: unknown) {
            return value === undefined
              ? {
                  success: false,
                  error: {
                    issues: [{ code: 'invalid_type', path: [] }],
                  },
                }
              : { success: true, data: value };
          },
        };
        const envSchema = {
          shape: { REQUIRED_CODEGEN_SECRET: requiredString },
          safeParse(value: Record<string, unknown>) {
            if (value.REQUIRED_CODEGEN_SECRET !== 'schema-valid') {
              return {
                success: false,
                error: {
                  issues: [
                    {
                      code: 'invalid_type',
                      path: ['REQUIRED_CODEGEN_SECRET'],
                    },
                  ],
                },
              };
            }
            return { success: true, data: value };
          },
          parse(value: Record<string, unknown>) {
            if (value.REQUIRED_CODEGEN_SECRET !== 'schema-valid') {
              throw new Error('required constrained secret is invalid');
            }
            return value;
          },
          partial() {
            throw new Error('partial cannot be used with refinements');
          },
        };
        const getEnv = createEnv({ schema: envSchema });
        getEnv();

        export default {};
        `.trim()
      );

      await expect(
        generateMeta(undefined, { silent: true, scope: 'orm' })
      ).resolves.toBe(undefined);
    } finally {
      process.chdir(oldCwd);
      if (previousSecret === undefined) {
        // biome-ignore lint/performance/noDelete: restore the process env exactly
        delete process.env.REQUIRED_CODEGEN_SECRET;
      } else {
        process.env.REQUIRED_CODEGEN_SECRET = previousSecret;
      }
    }
  });

  test('generateMeta rejects invalid provided env values without partial parsing', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();
    const previousSecret = process.env.REQUIRED_CODEGEN_SECRET;

    process.chdir(dir);
    process.env.REQUIRED_CODEGEN_SECRET = 'invalid';
    try {
      writeScopedFixture(dir);
      writeRealOrmFixture(dir);
      writeFile(
        path.join(dir, 'convex', 'schema.ts'),
        `
        import { createEnv } from 'kitcn/server';

        const requiredString = {
          safeParse(value: unknown) {
            return value === 'schema-valid'
              ? { success: true, data: value }
              : {
                  success: false,
                  error: {
                    issues: [{ code: 'invalid_value', path: [] }],
                  },
                };
          },
        };
        const envSchema = {
          shape: { REQUIRED_CODEGEN_SECRET: requiredString },
          safeParse(value: Record<string, unknown>) {
            if (value.REQUIRED_CODEGEN_SECRET !== 'schema-valid') {
              return {
                success: false,
                error: {
                  issues: [
                    {
                      code: 'invalid_value',
                      path: ['REQUIRED_CODEGEN_SECRET'],
                    },
                  ],
                },
              };
            }
            return { success: true, data: value };
          },
          parse(value: Record<string, unknown>) {
            if (value.REQUIRED_CODEGEN_SECRET !== 'schema-valid') {
              throw new Error('provided constrained secret is invalid');
            }
            return value;
          },
        };
        const getEnv = createEnv({ schema: envSchema });
        getEnv();

        export default {};
        `.trim()
      );

      await expect(
        generateMeta(undefined, { silent: true, scope: 'orm' })
      ).rejects.toThrow('provided constrained secret is invalid');
    } finally {
      process.chdir(oldCwd);
      if (previousSecret === undefined) {
        // biome-ignore lint/performance/noDelete: restore the process env exactly
        delete process.env.REQUIRED_CODEGEN_SECRET;
      } else {
        process.env.REQUIRED_CODEGEN_SECRET = previousSecret;
      }
    }
  });

  test('generateMeta bootstraps schema imports from missing module runtimes', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeScopedFixture(dir);
      writeFile(
        path.join(dir, 'convex', 'user.ts'),
        `
        export const list = {
          _crpcMeta: {
            type: 'query',
          },
        };
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', 'schema.ts'),
        `
        import { createUserCaller } from './generated/user.runtime';

        void createUserCaller;

        export default {};
        `.trim()
      );

      await expect(
        generateMeta(undefined, { silent: true, scope: 'orm' })
      ).resolves.toBe(undefined);
      expect(
        fs.existsSync(path.join(dir, 'convex', 'generated', 'user.runtime.ts'))
      ).toBe(false);
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta never writes temporary runtime files into the functions dir', async () => {
    const dir = fs.realpathSync(mkTempDir());
    const oldCwd = process.cwd();
    const functionsDir = path.join(dir, 'convex');
    const inFunctionsDir = (targets: unknown[]) =>
      targets
        .map((target) => path.resolve(String(target)))
        .filter((target) => target.startsWith(`${functionsDir}${path.sep}`));
    const writeSpy = vi.spyOn(fs, 'writeFileSync');
    const rmSync = fs.rmSync;
    const removed: string[] = [];
    const rmSpy = vi
      .spyOn(fs, 'rmSync')
      .mockImplementation((target, options) => {
        if (fs.existsSync(target)) {
          removed.push(String(target));
        }
        rmSync(target, options);
      });

    process.chdir(dir);
    try {
      writeRuntimeImportFixture(dir);

      for (const run of ['bootstrap', 'unchanged']) {
        writeSpy.mockClear();
        removed.length = 0;
        await generateMeta(undefined, { silent: true });

        const written = inFunctionsDir(
          writeSpy.mock.calls.map(([target]) => target)
        );
        expect({ run, removed: inFunctionsDir(removed) }).toEqual({
          run,
          removed: [],
        });
        expect({
          run,
          missing: written.filter((target) => !fs.existsSync(target)),
        }).toEqual({ run, missing: [] });
        if (run === 'unchanged') {
          expect(written).toEqual([]);
        }
      }

      expect(
        fs.existsSync(path.join(functionsDir, 'generated', 'todos.runtime.ts'))
      ).toBe(true);
      expect(fs.existsSync(path.join(functionsDir, 'generated', 'model'))).toBe(
        false
      );
    } finally {
      writeSpy.mockRestore();
      rmSpy.mockRestore();
      process.chdir(oldCwd);
    }
  });

  test('writeRuntimePlaceholder publishes one complete file across racing processes', async () => {
    const dir = fs.realpathSync(mkTempDir());
    const placeholdersDir = path.join(dir, 'placeholders');
    const goFile = path.join(dir, 'go');
    const workers = 4;
    const rounds = 200;
    const script = `
      import fs from 'node:fs';
      import { writeRuntimePlaceholder } from './src/cli/codegen.ts';
      const [dir, placeholdersDir, goFile, id, rounds] = process.argv.slice(1);
      fs.writeFileSync(dir + '/ready-' + id, '');
      while (!fs.existsSync(goFile)) {}
      for (let round = 0; round < Number(rounds); round++) {
        const content = '// placeholder ' + round + '\\n' + 'x'.repeat(65536);
        const file = writeRuntimePlaceholder(placeholdersDir, content);
        if (fs.readFileSync(file, 'utf8') !== content) {
          throw new Error('partial placeholder at round ' + round);
        }
      }
    `;
    const children = Array.from({ length: workers }, (_, id) =>
      Bun.spawn(
        [
          'bun',
          '-e',
          script,
          dir,
          placeholdersDir,
          goFile,
          String(id),
          String(rounds),
        ],
        {
          cwd: path.join(process.cwd(), 'packages', 'kitcn'),
          stderr: 'pipe',
          stdout: 'pipe',
        }
      )
    );
    const deadline = Date.now() + 30_000;
    while (
      fs.readdirSync(dir).filter((file) => file.startsWith('ready-')).length <
        workers &&
      Date.now() < deadline
    ) {
      await Bun.sleep(10);
    }
    fs.writeFileSync(goFile, '');
    const results = await Promise.all(
      children.map(async (child) => ({
        exitCode: await child.exited,
        stderr: await new Response(child.stderr).text(),
      }))
    );

    expect(results).toEqual(
      Array.from({ length: workers }, () => ({ exitCode: 0, stderr: '' }))
    );
    const files = fs.readdirSync(placeholdersDir);
    expect(files.filter((file) => !file.endsWith('.ts'))).toEqual([]);
    expect(files).toHaveLength(rounds);
  });

  test('writeRuntimePlaceholder treats a rename lost to another publisher as success', () => {
    const dir = fs.realpathSync(mkTempDir());
    const content = 'export function createTodosCaller() {}\n';
    const renameSync = fs.renameSync;
    const writeSpy = vi.spyOn(fs, 'writeFileSync');

    try {
      for (const code of ['EEXIST', 'EPERM']) {
        const placeholdersDir = path.join(dir, code);
        const renameSpy = vi
          .spyOn(fs, 'renameSync')
          .mockImplementation((from, to) => {
            renameSync(from, to);
            throw Object.assign(new Error(code), { code });
          });
        try {
          const file = writeRuntimePlaceholder(placeholdersDir, content);
          expect(fs.readFileSync(file, 'utf8')).toBe(content);
          expect(fs.readdirSync(placeholdersDir)).toEqual([
            path.basename(file),
          ]);
          expect(
            writeSpy.mock.calls.map(([target]) => String(target))
          ).not.toContain(file);
        } finally {
          renameSpy.mockRestore();
        }
      }

      const placeholdersDir = path.join(dir, 'failed');
      const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation(() => {
        throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      });
      try {
        expect(() => writeRuntimePlaceholder(placeholdersDir, content)).toThrow(
          'EPERM'
        );
        expect(fs.readdirSync(placeholdersDir)).toEqual([]);
      } finally {
        renameSpy.mockRestore();
      }
    } finally {
      writeSpy.mockRestore();
    }
  });

  test('generateMeta reuses placeholders without growing the jiti cache', async () => {
    const dir = fs.realpathSync(mkTempDir());
    const oldCwd = process.cwd();
    const placeholdersDir = path.join(
      dir,
      'node_modules',
      '.kitcn',
      'runtime-placeholders'
    );

    process.chdir(dir);
    try {
      writeRuntimeImportFixture(dir);
      const schemaPath = path.join(dir, 'convex', 'schema.ts');
      writeFile(
        schemaPath,
        `import { createModelHelpersCaller } from './generated/model/helpers.runtime';
void createModelHelpersCaller;
${fs.readFileSync(schemaPath, 'utf8')}`
      );

      const jitiCacheDir = createProjectJiti(dir).options.fsCache;
      if (typeof jitiCacheDir !== 'string') {
        throw new Error('project Jiti transform cache must be enabled');
      }
      const snapshots: Array<{ cache: number; placeholders: string[] }> = [];
      for (let run = 0; run < 3; run++) {
        await generateMeta(undefined, { silent: true });
        snapshots.push({
          cache: fs.existsSync(jitiCacheDir)
            ? fs.readdirSync(jitiCacheDir).length
            : 0,
          placeholders: fs.readdirSync(placeholdersDir).sort(),
        });
      }

      expect(snapshots[2]?.cache).toBeGreaterThan(0);
      expect(snapshots[2]).toEqual(snapshots[1]);
      expect(snapshots[2]?.placeholders).toEqual(snapshots[0]?.placeholders);
      expect(
        fs.existsSync(
          path.join(dir, 'convex', 'generated', 'model', 'helpers.runtime.ts')
        )
      ).toBe(false);
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta resolves missing runtimes through package and tsconfig maps', async () => {
    const oldCwd = process.cwd();
    const outcomes: Record<string, string> = {};

    try {
      for (const mapCase of runtimeMapCasesFor('bun')) {
        const dir = fs.realpathSync(mkTempDir());
        process.chdir(dir);
        writeRuntimeMapFixture(dir, mapCase);
        outcomes[mapCase.name] = toRuntimeMapOutcome(
          await generateMeta(undefined, { silent: true }).then(
            () => 'ok',
            (error: Error) => error.message
          )
        );
      }
    } finally {
      process.chdir(oldCwd);
    }

    expect(outcomes).toEqual(
      expectedRuntimeMapOutcomes(runtimeMapCasesFor('bun'))
    );
  });

  test('generateMeta resolves missing runtimes through package and tsconfig maps on node', () => {
    const cases = runtimeMapCasesFor('node');
    const dirs = cases.map((mapCase) => {
      const dir = fs.realpathSync(mkTempDir());
      writeRuntimeMapFixture(dir, mapCase);
      return dir;
    });

    const result = Bun.spawnSync(
      [
        'node',
        '--import',
        'jiti/register',
        '-e',
        `const { default: codegen } = await import('./src/cli/codegen.ts');
        const outcomes = [];
        for (const dir of process.argv.slice(1)) {
          process.chdir(dir);
          outcomes.push(await codegen.generateMeta(undefined, { silent: true }).then(
            () => 'ok',
            (error) => error.message
          ));
        }
        console.log(JSON.stringify(outcomes));`,
        ...dirs,
      ],
      {
        cwd: path.join(process.cwd(), 'packages', 'kitcn'),
        stderr: 'pipe',
        stdout: 'pipe',
      }
    );

    expect(result.stderr.toString()).toBe('');
    const outcomes = JSON.parse(result.stdout.toString()) as string[];
    expect(
      Object.fromEntries(
        cases.map((mapCase, index) => [
          mapCase.name,
          toRuntimeMapOutcome(outcomes[index] ?? ''),
        ])
      )
    ).toEqual(expectedRuntimeMapOutcomes(cases));
  });

  test.skipIf(!TMP_IS_CASE_INSENSITIVE)(
    'generateMeta resolves a case-flipped runtime import on a case-insensitive volume (skipped on case-sensitive volumes)',
    async () => {
      const dir = fs.realpathSync(mkTempDir());
      const oldCwd = process.cwd();

      process.chdir(dir);
      try {
        writeScopedFixture(dir);
        writeFile(
          path.join(dir, 'convex', 'todos.ts'),
          `
          import * as runtime from './generated/TODOS.runtime';
          void runtime;

          export const list = {
            _crpcMeta: {
              type: 'query',
            },
          };
          `.trim()
        );

        await expect(
          generateMeta(undefined, { silent: true })
        ).resolves.toBeUndefined();
      } finally {
        process.chdir(oldCwd);
      }
    }
  );

  test('generateMeta resolves missing runtimes through a symlinked functions dir', async () => {
    const dir = fs.realpathSync(mkTempDir());
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      fs.mkdirSync(path.join(dir, 'real-convex'));
      fs.symlinkSync('real-convex', path.join(dir, 'convex'));
      writeScopedFixture(dir);
      writeFile(
        path.join(dir, 'convex', 'lib', 'helper.ts'),
        `
        import { createTodosCaller } from '../generated/todos.runtime';
        export const helper = createTodosCaller;
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', 'todos.ts'),
        `
        import { helper } from './lib/helper';
        void helper;

        export const list = {
          _crpcMeta: {
            type: 'query',
          },
        };
        `.trim()
      );

      await expect(
        generateMeta(undefined, { silent: true })
      ).resolves.toBeUndefined();
      expect(
        fs.existsSync(
          path.join(dir, 'real-convex', 'generated', 'todos.runtime.ts')
        )
      ).toBe(true);
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta keeps an existing runtime imported with a .js extension on node', () => {
    const dir = fs.realpathSync(mkTempDir());
    writeScopedFixture(dir);
    writeFile(
      path.join(dir, 'convex', '_generated', 'server.js'),
      'export {};'
    );
    writeFile(
      path.join(dir, 'convex', 'generated', 'todos.runtime.ts'),
      `
      export const marker = true;
      export function createTodosCaller() {}
      export function createTodosHandler() {}
      `.trim()
    );
    writeFile(
      path.join(dir, 'convex', 'todos.ts'),
      `
      import * as runtime from './generated/todos.runtime.js';
      if (!('marker' in runtime)) {
        throw new Error('placeholder shadowed the real runtime');
      }

      export const list = {
        _crpcMeta: {
          type: 'query',
        },
      };
      `.trim()
    );

    const result = Bun.spawnSync(
      [
        'node',
        '--import',
        'jiti/register',
        '-e',
        'const { default: codegen } = await import("./src/cli/codegen.ts"); process.chdir(process.argv[1]); await codegen.generateMeta(undefined, { silent: true });',
        dir,
      ],
      {
        cwd: path.join(process.cwd(), 'packages', 'kitcn'),
        stderr: 'pipe',
        stdout: 'pipe',
      }
    );

    expect({
      exitCode: result.exitCode,
      stderr: result.stderr.toString(),
    }).toEqual({ exitCode: 0, stderr: '' });
  });

  test('generateMeta rejects dedicated triggers file exports', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeFile(
        path.join(dir, 'node_modules', 'kitcn', 'package.json'),
        JSON.stringify({
          name: 'kitcn',
          type: 'module',
          exports: {
            './server': './server.js',
          },
        })
      );
      writeFile(
        path.join(dir, 'node_modules', 'kitcn', 'server.js'),
        `
        export const createApiLeaf = (fnOrRoot, pathOrMeta, maybeMeta) => {
          const meta = maybeMeta ?? pathOrMeta;
          const fn = Array.isArray(pathOrMeta)
            ? pathOrMeta.reduce((current, segment) => current?.[segment], fnOrRoot)
            : fnOrRoot;
          return Object.assign(fn, meta, { functionRef: fn });
        };
        `.trim()
      );

      writeFile(
        path.join(dir, 'convex', '_generated', 'api.js'),
        `
        export const api = {
          todos: {
            list: { ref: 'todos:list' },
          },
        };
        `.trim()
      );

      writeFile(
        path.join(dir, 'convex', 'todos.ts'),
        `
        export const list = {
          _crpcMeta: {
            type: 'query',
          },
        };
        `.trim()
      );

      writeFile(
        path.join(dir, 'convex', 'schema.ts'),
        `
        const OrmSchemaOptions = Symbol.for('kitcn:OrmSchemaOptions');

        const schema = {};
        Object.defineProperty(schema, OrmSchemaOptions, {
          value: { strict: true },
          enumerable: false,
        });

        export const tables = {
          todos: { table: 'todos' },
        };
        export default schema;
        `.trim()
      );

      writeFile(
        path.join(dir, 'convex', 'triggers.ts'),
        `
        export const triggers = {
          todos: {},
        };
        `.trim()
      );

      await expect(generateMeta(undefined, { silent: true })).rejects.toThrow(
        'Codegen error: do not export `triggers` from schema.ts or triggers.ts. Chain triggers on the default schema export with `defineSchema(...).relations(...).triggers(...)`.'
      );
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta wires migrations manifest into generated server when present', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeScopedFixture(dir);
      writeFile(
        path.join(dir, 'convex', 'migrations', 'manifest.ts'),
        `
        export const migrations = {
          migrations: [],
          ids: [],
          byId: {},
        };
        `.trim()
      );

      await generateMeta(undefined, { silent: true });

      const serverGeneratedFile = path.join(
        dir,
        'convex',
        'generated',
        'server.ts'
      );
      const serverGenerated = fs.readFileSync(serverGeneratedFile, 'utf-8');
      const migrationsGeneratedFile = path.join(
        dir,
        'convex',
        'generated',
        'migrations.gen.ts'
      );
      const migrationsGenerated = fs.readFileSync(
        migrationsGeneratedFile,
        'utf-8'
      );

      expect(serverGenerated).toContain(
        "import { migrations } from '../migrations/manifest';"
      );
      expect(serverGenerated).toContain('migrations,');
      expect(migrationsGenerated).toContain('export function defineMigration(');
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta rejects named triggers export', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeFile(
        path.join(dir, 'node_modules', 'kitcn', 'package.json'),
        JSON.stringify({
          name: 'kitcn',
          type: 'module',
          exports: {
            './server': './server.js',
          },
        })
      );
      writeFile(
        path.join(dir, 'node_modules', 'kitcn', 'server.js'),
        `
        export const createApiLeaf = (fnOrRoot, pathOrMeta, maybeMeta) => {
          const meta = maybeMeta ?? pathOrMeta;
          const fn = Array.isArray(pathOrMeta)
            ? pathOrMeta.reduce((current, segment) => current?.[segment], fnOrRoot)
            : fnOrRoot;
          return Object.assign(fn, meta, { functionRef: fn });
        };
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', '_generated', 'api.js'),
        `
        export const api = {};
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', 'schema.ts'),
        `
        const OrmSchemaOptions = Symbol.for('kitcn:OrmSchemaOptions');

        const schema = {};
        Object.defineProperty(schema, OrmSchemaOptions, {
          value: { strict: true },
          enumerable: false,
        });

        export const triggers = {
          todos: {},
        };
        export default schema;
        `.trim()
      );
      await expect(generateMeta(undefined, { silent: true })).rejects.toThrow(
        'Codegen error: do not export `triggers` from schema.ts or triggers.ts. Chain triggers on the default schema export with `defineSchema(...).relations(...).triggers(...)`.'
      );
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta does not infer HTTP router from legacy appRouter export', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeFile(
        path.join(dir, 'node_modules', 'kitcn', 'package.json'),
        JSON.stringify({
          name: 'kitcn',
          type: 'module',
          exports: {
            './server': './server.js',
          },
        })
      );
      writeFile(
        path.join(dir, 'node_modules', 'kitcn', 'server.js'),
        `
        export const createApiLeaf = (fnOrRoot, pathOrMeta, maybeMeta) => {
          const meta = maybeMeta ?? pathOrMeta;
          const fn = Array.isArray(pathOrMeta)
            ? pathOrMeta.reduce((current, segment) => current?.[segment], fnOrRoot)
            : fnOrRoot;
          return Object.assign(fn, meta, { functionRef: fn });
        };
        `.trim()
      );

      writeFile(
        path.join(dir, 'convex', '_generated', 'api.js'),
        `
        export const api = {
          todos: {
            list: { ref: 'todos:list' },
          },
        };
        `.trim()
      );

      writeFile(
        path.join(dir, 'convex', 'todos.ts'),
        `
        export const list = {
          _crpcMeta: { type: 'query' },
        };
        `.trim()
      );

      writeFile(
        path.join(dir, 'convex', 'http.ts'),
        `
        export const appRouter = {
          _def: { router: true, procedures: {} },
        };
        `.trim()
      );

      await generateMeta(undefined, { silent: true });

      const { outputFile } = getConvexConfig();
      const generated = fs.readFileSync(outputFile, 'utf-8');
      expect(generated).not.toContain('import type { httpRouter }');
      expect(generated).not.toContain('WithHttpRouter');
      expect(generated).toContain('export type Api = typeof api;');
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta emits generated auth runtime in server contract when auth.ts exports default auth definition', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeFile(
        path.join(dir, 'node_modules', 'kitcn', 'package.json'),
        JSON.stringify({
          name: 'kitcn',
          type: 'module',
          exports: {
            './server': './server.js',
          },
        })
      );
      writeFile(
        path.join(dir, 'node_modules', 'kitcn', 'server.js'),
        `
        export const createApiLeaf = (fnOrRoot, pathOrMeta, maybeMeta) => {
          const meta = maybeMeta ?? pathOrMeta;
          const fn = Array.isArray(pathOrMeta)
            ? pathOrMeta.reduce((current, segment) => current?.[segment], fnOrRoot)
            : fnOrRoot;
          return Object.assign(fn, meta, { functionRef: fn });
        };
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', '_generated', 'api.js'),
        `
        export const api = {
          todos: {
            list: { ref: 'todos:list' },
          },
        };
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', 'todos.ts'),
        `
        export const list = {
          _crpcMeta: {
            type: 'query',
          },
        };
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', 'schema.ts'),
        `
        const OrmSchemaOptions = Symbol.for('kitcn:OrmSchemaOptions');
        const OrmSchemaRelations = Symbol.for('kitcn:OrmSchemaRelations');
        export const tables = {
          todos: { table: 'todos' },
        };
        const schema = { tables };
        Object.defineProperty(schema, OrmSchemaOptions, {
          value: {},
          enumerable: false,
        });
        Object.defineProperty(schema, OrmSchemaRelations, {
          value: {
            todos: { table: tables.todos },
          },
          enumerable: false,
        });
        export default schema;
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', 'auth.ts'),
        `
        export default (_ctx) => ({
          baseURL: "http://localhost:3000",
          triggers: {},
        });
        `.trim()
      );

      await generateMeta(undefined, { silent: true });

      const generatedAuthFile = path.join(
        dir,
        'convex',
        'generated',
        'auth.ts'
      );
      const generatedAuth = fs.readFileSync(generatedAuthFile, 'utf-8');
      expect(generatedAuth).toContain('createAuthRuntime');
      expect(generatedAuth).toContain(
        "import * as authDefinitionModule from '../auth';"
      );
      expect(generatedAuth).toContain('type AuthRuntime,');
      expect(generatedAuth).toContain('getInvalidAuthDefinitionExportReason,');
      expect(generatedAuth).toContain(
        'type AuthDefinitionFromFile = typeof authDefinitionModule.default;'
      );
      expect(generatedAuth).toContain('const authRuntime: AuthRuntime<');
      expect(generatedAuth).toContain('= createAuthRuntime<');
      expect(generatedAuth).toContain('ReturnType<AuthDefinitionFromFile>');
      const authRuntimeKeys = Object.keys(createDisabledAuthRuntime()).sort();
      expect(getGeneratedAuthExportNames(generatedAuth).sort()).toEqual(
        authRuntimeKeys
      );
      expect(generatedAuth).toContain(
        'const authDefinition = resolveGeneratedAuthDefinition<AuthDefinitionFromFile>('
      );
      expect(generatedAuth).toContain(
        'getInvalidAuthDefinitionExportReason("convex/auth.ts")'
      );
      expect(generatedAuth).toContain('export function defineAuth<');
      expect(generatedAuth).toContain('auth: authDefinition,');
      expect(generatedAuth).toContain('context: withOrm,');
      expect(generatedAuth).toContain('authEnabled,');
      const generatedRuntimeFile = path.join(
        dir,
        'convex',
        'generated',
        'auth.runtime.ts'
      );
      const generatedRuntime = fs.readFileSync(generatedRuntimeFile, 'utf-8');
      expect(generatedRuntime).toContain(
        '"create": ["mutation", typedProcedureResolver('
      );
      expect(generatedRuntime).toContain(
        '"findOne": ["query", typedProcedureResolver('
      );
      for (const name of authRuntimeKeys) {
        if (!AUTH_RUNTIME_NON_PROCEDURE_EXPORTS.has(name)) {
          expect(generatedRuntime).toContain(`"${name}": [`);
        }
      }
      expect(generatedRuntime).not.toContain('"beforeCreate": [');
      expect(generatedRuntime).not.toContain('"onCreate": [');
      expect(generatedRuntime).toContain(
        'export function createAuthCaller<TCtx extends ProcedureCallerContext>('
      );
      expect(generatedRuntime).toContain(
        'export function createAuthHandler<TCtx extends ProcedureHandlerContext>('
      );
      expect(generatedAuth).not.toContain('createDisabledAuthRuntime');
      expect(generatedAuth).not.toContain('const authFunctions: AuthFunctions');
      expect(generatedAuth).not.toContain(
        'import { type AuthFunctions, createApi, createClient } from "kitcn/auth";'
      );
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta emits auth runtime without ORM wiring when schema relations metadata is missing', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeFile(
        path.join(dir, 'node_modules', 'kitcn', 'package.json'),
        JSON.stringify({
          name: 'kitcn',
          type: 'module',
          exports: {
            './server': './server.js',
          },
        })
      );
      writeFile(
        path.join(dir, 'node_modules', 'kitcn', 'server.js'),
        `
        export const createApiLeaf = (fnOrRoot, pathOrMeta, maybeMeta) => {
          const meta = maybeMeta ?? pathOrMeta;
          const fn = Array.isArray(pathOrMeta)
            ? pathOrMeta.reduce((current, segment) => current?.[segment], fnOrRoot)
            : fnOrRoot;
          return Object.assign(fn, meta, { functionRef: fn });
        };
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', '_generated', 'api.js'),
        `
        export const api = {
          todos: {
            list: { ref: 'todos:list' },
          },
        };
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', 'todos.ts'),
        `
        export const list = {
          _crpcMeta: {
            type: 'query',
          },
        };
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', 'schema.ts'),
        `
        export const tables = {
          todos: { table: 'todos' },
        };
        export default {};
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', 'auth.ts'),
        `
        export default (_ctx) => ({
          baseURL: "http://localhost:3000",
          triggers: {},
        });
        `.trim()
      );

      await generateMeta(undefined, { silent: true });

      const generatedAuthFile = path.join(
        dir,
        'convex',
        'generated',
        'auth.ts'
      );
      const generatedAuth = fs.readFileSync(generatedAuthFile, 'utf-8');
      expect(generatedAuth).toContain('createAuthRuntime');
      expect(generatedAuth).toContain(
        "import * as authDefinitionModule from '../auth';"
      );
      expect(generatedAuth).toContain('getInvalidAuthDefinitionExportReason,');
      expect(generatedAuth).toContain(
        'type AuthDefinitionFromFile = typeof authDefinitionModule.default;'
      );
      expect(generatedAuth).toContain('createAuthRuntime<');
      expect(generatedAuth).toContain('ReturnType<AuthDefinitionFromFile>');
      expect(generatedAuth).toContain(
        'getInvalidAuthDefinitionExportReason("convex/auth.ts")'
      );
      expect(generatedAuth).toContain('export function defineAuth<');
      expect(generatedAuth).not.toContain('import { withOrm } from');
      expect(generatedAuth).not.toContain('context: withOrm,');
      expect(generatedAuth).not.toContain('createDisabledAuthRuntime');

      const generatedServerFile = path.join(
        dir,
        'convex',
        'generated',
        'server.ts'
      );
      const generatedServer = fs.readFileSync(generatedServerFile, 'utf-8');
      expect(generatedServer).toContain(
        'export const initCRPC = baseInitCRPC.dataModel<DataModel>().context({'
      );
      expect(generatedServer).not.toContain('orm.with(');
      expect(generatedServer).not.toContain('import { createOrm');
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta emits disabled auth runtime when auth.ts is missing', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeFile(
        path.join(dir, 'node_modules', 'kitcn', 'package.json'),
        JSON.stringify({
          name: 'kitcn',
          type: 'module',
          exports: {
            './server': './server.js',
          },
        })
      );
      writeFile(
        path.join(dir, 'node_modules', 'kitcn', 'server.js'),
        `
        export const createApiLeaf = (fnOrRoot, pathOrMeta, maybeMeta) => {
          const meta = maybeMeta ?? pathOrMeta;
          const fn = Array.isArray(pathOrMeta)
            ? pathOrMeta.reduce((current, segment) => current?.[segment], fnOrRoot)
            : fnOrRoot;
          return Object.assign(fn, meta, { functionRef: fn });
        };
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', '_generated', 'api.js'),
        `
        export const api = {
          todos: {
            list: { ref: 'todos:list' },
          },
        };
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', 'todos.ts'),
        `
        export const list = {
          _crpcMeta: {
            type: 'query',
          },
        };
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', 'schema.ts'),
        `
        const OrmSchemaOptions = Symbol.for('kitcn:OrmSchemaOptions');

        const schema = {};
        Object.defineProperty(schema, OrmSchemaOptions, {
          value: { strict: true },
          enumerable: false,
        });

        export const tables = {
          todos: { table: 'todos' },
        };
        export default schema;
        `.trim()
      );

      await generateMeta(undefined, { silent: true });

      const generatedAuthFile = path.join(
        dir,
        'convex',
        'generated',
        'auth.ts'
      );
      const generatedAuth = fs.readFileSync(generatedAuthFile, 'utf-8');
      expect(generatedAuth).toContain('createDisabledAuthRuntime');
      expect(generatedAuth).toContain('const authRuntime: AuthRuntime<');
      expect(generatedAuth).toContain(
        '> = createDisabledAuthRuntime<DataModel, typeof schema, MutationCtx, GenericCtx>({'
      );
      expect(generatedAuth).toContain('getGeneratedAuthDisabledReason(');
      expect(generatedAuth).toContain('"missing_auth_file"');
      expect(generatedAuth).toContain('"convex/auth.ts"');
      expect(generatedAuth).toContain("} from 'kitcn/auth/generated';");
      expect(generatedAuth).toContain('export function defineAuth<');
      expect(generatedAuth).toContain('authEnabled,');
      expect(generatedAuth).not.toContain(
        "import * as authDefinitionModule from '../auth';"
      );
      expect(generatedAuth).not.toContain("} from 'kitcn/auth';");
      expect(generatedAuth).not.toContain('createAuthRuntime,');
      expect(generatedAuth).not.toContain('createAuthRuntime<DataModel');
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta keeps generated auth and migrations schema-free when schema metadata is absent', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeFile(
        path.join(dir, 'node_modules', 'kitcn', 'package.json'),
        JSON.stringify({
          name: 'kitcn',
          type: 'module',
          exports: {
            './server': './server.js',
          },
        })
      );
      writeFile(
        path.join(dir, 'node_modules', 'kitcn', 'server.js'),
        `
        export const createApiLeaf = (fnOrRoot, pathOrMeta, maybeMeta) => {
          const meta = maybeMeta ?? pathOrMeta;
          const fn = Array.isArray(pathOrMeta)
            ? pathOrMeta.reduce((current, segment) => current?.[segment], fnOrRoot)
            : fnOrRoot;
          return Object.assign(fn, meta, { functionRef: fn });
        };
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', '_generated', 'api.js'),
        `
        export const api = {
          todos: {
            list: { ref: 'todos:list' },
          },
        };
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', 'todos.ts'),
        `
        export const list = {
          _crpcMeta: {
            type: 'query',
          },
        };
        `.trim()
      );

      await generateMeta(undefined, { silent: true });

      const generatedAuth = fs.readFileSync(
        path.join(dir, 'convex', 'generated', 'auth.ts'),
        'utf-8'
      );
      const generatedMigrations = fs.readFileSync(
        path.join(dir, 'convex', 'generated', 'migrations.gen.ts'),
        'utf-8'
      );

      expect(generatedAuth).toContain('createDisabledAuthRuntime');
      expect(generatedAuth).not.toContain("import schema from '../schema';");
      expect(generatedAuth).toContain(
        "import type { GenericSchema, SchemaDefinition } from 'convex/server';"
      );
      expect(generatedAuth).toContain(
        'type GeneratedSchema = SchemaDefinition<GenericSchema, true>;'
      );
      expect(generatedAuth).toContain(
        '> = createDisabledAuthRuntime<DataModel, GeneratedSchema, MutationCtx, GenericCtx>({'
      );
      expect(generatedMigrations).toContain(
        "export { defineMigration } from 'kitcn/orm';"
      );
      expect(generatedMigrations).not.toContain(
        "import schema from '../schema';"
      );
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta uses convex.json functions dir in disabled auth guidance', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeFile(
        path.join(dir, 'convex.json'),
        JSON.stringify({ functions: 'custom/convex' }, null, 2)
      );
      writeFile(
        path.join(dir, 'custom', 'convex', 'todos.ts'),
        `
        export const list = {
          _crpcMeta: {
            type: 'query',
          },
        };
        `.trim()
      );
      writeFile(
        path.join(dir, 'custom', 'convex', 'schema.ts'),
        `
        const OrmSchemaOptions = Symbol.for('kitcn:OrmSchemaOptions');

        const schema = {};
        Object.defineProperty(schema, OrmSchemaOptions, {
          value: { strict: true },
          enumerable: false,
        });

        export const tables = {
          todos: { table: 'todos' },
        };
        export default schema;
        `.trim()
      );

      await generateMeta(undefined, { silent: true });

      const generatedAuthFile = path.join(
        dir,
        'custom',
        'convex',
        'generated',
        'auth.ts'
      );
      const generatedAuth = fs.readFileSync(generatedAuthFile, 'utf-8');
      expect(generatedAuth).toContain('getGeneratedAuthDisabledReason(');
      expect(generatedAuth).toContain('"missing_auth_file"');
      expect(generatedAuth).toContain('"custom/convex/auth.ts"');
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta emits disabled auth runtime when auth.ts exists without default auth export', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeFile(
        path.join(dir, 'node_modules', 'kitcn', 'package.json'),
        JSON.stringify({
          name: 'kitcn',
          type: 'module',
          exports: {
            './server': './server.js',
          },
        })
      );
      writeFile(
        path.join(dir, 'node_modules', 'kitcn', 'server.js'),
        `
        export const createApiLeaf = (fnOrRoot, pathOrMeta, maybeMeta) => {
          const meta = maybeMeta ?? pathOrMeta;
          const fn = Array.isArray(pathOrMeta)
            ? pathOrMeta.reduce((current, segment) => current?.[segment], fnOrRoot)
            : fnOrRoot;
          return Object.assign(fn, meta, { functionRef: fn });
        };
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', '_generated', 'api.js'),
        `
        export const api = {
          todos: {
            list: { ref: 'todos:list' },
          },
        };
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', 'todos.ts'),
        `
        export const list = {
          _crpcMeta: {
            type: 'query',
          },
        };
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', 'schema.ts'),
        `
        export default {};
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', 'auth.ts'),
        `
        export const getAuthOptions = (_ctx) => ({
          baseURL: "http://localhost:3000",
        });
        `.trim()
      );

      await generateMeta(undefined, { silent: true });

      const generatedAuthFile = path.join(
        dir,
        'convex',
        'generated',
        'auth.ts'
      );
      const generatedAuth = fs.readFileSync(generatedAuthFile, 'utf-8');
      expect(generatedAuth).toContain('createDisabledAuthRuntime');
      expect(generatedAuth).toContain('getGeneratedAuthDisabledReason(');
      expect(generatedAuth).toContain('"missing_default_export"');
      expect(generatedAuth).toContain('"convex/auth.ts"');
      expect(generatedAuth).toContain("} from 'kitcn/auth/generated';");
      expect(generatedAuth).toContain('export function defineAuth<');
      expect(generatedAuth).not.toContain(
        "import * as authDefinitionModule from '../auth';"
      );
      expect(generatedAuth).not.toContain("} from 'kitcn/auth';");
      expect(generatedAuth).not.toContain('createAuthRuntime,');
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta rejects reserved root http namespace', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeFile(
        path.join(dir, 'node_modules', 'kitcn', 'package.json'),
        JSON.stringify({
          name: 'kitcn',
          type: 'module',
          exports: {
            './server': './server.js',
          },
        })
      );
      writeFile(
        path.join(dir, 'node_modules', 'kitcn', 'server.js'),
        `
        export const createApiLeaf = (fn, meta) =>
          Object.assign(fn, meta, { functionRef: fn });
        `.trim()
      );

      writeFile(
        path.join(dir, 'convex', '_generated', 'api.js'),
        `
        export const api = {
          http: {
            list: { ref: 'http:list' },
          },
        };
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', 'http.ts'),
        `
        export const list = {
          _crpcMeta: { type: 'query' },
        };
        `.trim()
      );

      await expect(generateMeta(undefined, { silent: true })).rejects.toThrow(
        RESERVED_HTTP_NAMESPACE_ERROR
      );
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta rejects reserved runtime caller export names', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeFile(
        path.join(dir, 'node_modules', 'kitcn', 'package.json'),
        JSON.stringify({
          name: 'kitcn',
          type: 'module',
          exports: {
            './server': './server.js',
          },
        })
      );
      writeFile(
        path.join(dir, 'node_modules', 'kitcn', 'server.js'),
        `
        export const createApiLeaf = (fn, meta) =>
          Object.assign(fn, meta, { functionRef: fn });
        `.trim()
      );

      writeFile(
        path.join(dir, 'convex', '_generated', 'api.js'),
        `
        export const api = {
          todos: {
            actions: { ref: 'todos:actions' },
          },
        };
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', 'todos.ts'),
        `
        export const actions = {
          _crpcMeta: { type: 'query' },
        };
        `.trim()
      );

      await expect(generateMeta(undefined, { silent: true })).rejects.toThrow(
        RESERVED_RUNTIME_NAMESPACE_ERROR
      );
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta scope=auth emits server+auth outputs only and removes stale cRPC outputs', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeScopedFixture(dir);
      writeFile(path.join(dir, 'convex', 'shared', 'api.ts'), 'export {};');
      writeFile(
        path.join(dir, 'convex', 'generated', 'todos.runtime.ts'),
        'export {};'
      );
      writeFile(
        path.join(dir, 'convex', 'generated', 'items', 'queries.runtime.ts'),
        'export {};'
      );

      await generateMeta(undefined, { silent: true, scope: 'auth' as any });

      expect(
        fs.existsSync(path.join(dir, 'convex', 'generated', 'server.ts'))
      ).toBe(true);
      expect(
        fs.existsSync(path.join(dir, 'convex', 'generated', 'auth.ts'))
      ).toBe(true);
      expect(
        fs.existsSync(path.join(dir, 'convex', 'generated', 'auth.runtime.ts'))
      ).toBe(true);
      expect(
        fs.existsSync(
          path.join(dir, 'convex', 'generated', 'server.runtime.ts')
        )
      ).toBe(true);
      const serverRuntimeGenerated = fs.readFileSync(
        path.join(dir, 'convex', 'generated', 'server.runtime.ts'),
        'utf-8'
      );
      expect(serverRuntimeGenerated).toContain(
        'export function createServerCaller<TCtx extends ProcedureCallerContext>('
      );
      expect(serverRuntimeGenerated).not.toContain(
        'export function createServerHandler<TCtx extends ProcedureHandlerContext>('
      );
      expect(fs.existsSync(path.join(dir, 'convex', 'shared', 'api.ts'))).toBe(
        false
      );
      expect(
        fs.existsSync(path.join(dir, 'convex', 'generated', 'todos.runtime.ts'))
      ).toBe(false);
      expect(
        fs.existsSync(
          path.join(dir, 'convex', 'generated', 'items', 'queries.runtime.ts')
        )
      ).toBe(false);
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta scope=orm emits only generated/server.ts and removes auth+cRPC artifacts', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeScopedFixture(dir);
      writeFile(path.join(dir, 'convex', 'shared', 'api.ts'), 'export {};');
      writeFile(path.join(dir, 'convex', 'generated', 'auth.ts'), 'export {};');
      writeFile(
        path.join(dir, 'convex', 'generated', 'auth.runtime.ts'),
        'export {};'
      );
      writeFile(
        path.join(dir, 'convex', 'generated', 'todos.runtime.ts'),
        'export {};'
      );

      await generateMeta(undefined, { silent: true, scope: 'orm' as any });

      expect(
        fs.existsSync(path.join(dir, 'convex', 'generated', 'server.ts'))
      ).toBe(true);
      expect(
        fs.existsSync(
          path.join(dir, 'convex', 'generated', 'migrations.gen.ts')
        )
      ).toBe(true);
      expect(
        fs.existsSync(path.join(dir, 'convex', 'generated', 'auth.ts'))
      ).toBe(false);
      expect(
        fs.existsSync(path.join(dir, 'convex', 'generated', 'auth.runtime.ts'))
      ).toBe(false);
      expect(
        fs.existsSync(
          path.join(dir, 'convex', 'generated', 'server.runtime.ts')
        )
      ).toBe(true);
      expect(
        fs.existsSync(path.join(dir, 'convex', 'generated', 'todos.runtime.ts'))
      ).toBe(false);
      expect(fs.existsSync(path.join(dir, 'convex', 'shared', 'api.ts'))).toBe(
        false
      );
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta removes stale scoped outputs when switching all -> auth -> orm', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeScopedFixture(dir);

      await generateMeta(undefined, { silent: true, scope: 'all' as any });
      expect(fs.existsSync(path.join(dir, 'convex', 'shared', 'api.ts'))).toBe(
        true
      );
      expect(
        fs.existsSync(path.join(dir, 'convex', 'generated', 'todos.runtime.ts'))
      ).toBe(true);
      expect(
        fs.existsSync(path.join(dir, 'convex', 'generated', 'auth.runtime.ts'))
      ).toBe(true);
      expect(
        fs.existsSync(
          path.join(dir, 'convex', 'generated', 'server.runtime.ts')
        )
      ).toBe(true);

      await generateMeta(undefined, { silent: true, scope: 'auth' as any });
      expect(fs.existsSync(path.join(dir, 'convex', 'shared', 'api.ts'))).toBe(
        false
      );
      expect(
        fs.existsSync(path.join(dir, 'convex', 'generated', 'todos.runtime.ts'))
      ).toBe(false);
      expect(
        fs.existsSync(path.join(dir, 'convex', 'generated', 'auth.runtime.ts'))
      ).toBe(true);
      expect(
        fs.existsSync(
          path.join(dir, 'convex', 'generated', 'server.runtime.ts')
        )
      ).toBe(true);
      expect(
        fs.existsSync(path.join(dir, 'convex', 'generated', 'auth.ts'))
      ).toBe(true);

      await generateMeta(undefined, { silent: true, scope: 'orm' as any });
      expect(fs.existsSync(path.join(dir, 'convex', 'shared', 'api.ts'))).toBe(
        false
      );
      expect(
        fs.existsSync(path.join(dir, 'convex', 'generated', 'auth.ts'))
      ).toBe(false);
      expect(
        fs.existsSync(path.join(dir, 'convex', 'generated', 'auth.runtime.ts'))
      ).toBe(false);
      expect(
        fs.existsSync(
          path.join(dir, 'convex', 'generated', 'server.runtime.ts')
        )
      ).toBe(true);
      expect(
        fs.existsSync(path.join(dir, 'convex', 'generated', 'server.ts'))
      ).toBe(true);
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta with scope=all keeps api and auth outputs', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeScopedFixture(dir);
      await generateMeta(undefined, {
        silent: true,
        scope: 'all',
      } as any);

      expect(fs.existsSync(path.join(dir, 'convex', 'shared', 'api.ts'))).toBe(
        true
      );
      expect(
        fs.existsSync(path.join(dir, 'convex', 'generated', 'server.ts'))
      ).toBe(true);
      expect(
        fs.existsSync(path.join(dir, 'convex', 'generated', 'auth.ts'))
      ).toBe(true);
      expect(
        fs.existsSync(path.join(dir, 'convex', 'generated', 'auth.runtime.ts'))
      ).toBe(true);
      expect(
        fs.existsSync(
          path.join(dir, 'convex', 'generated', 'server.runtime.ts')
        )
      ).toBe(true);
      expect(
        fs.existsSync(path.join(dir, 'convex', 'generated', 'todos.runtime.ts'))
      ).toBe(true);
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta with scope=orm removes api.ts and auth outputs', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeScopedFixture(dir);
      await generateMeta(undefined, {
        silent: true,
        scope: 'orm',
      } as any);

      expect(fs.existsSync(path.join(dir, 'convex', 'shared', 'api.ts'))).toBe(
        false
      );
      expect(
        fs.existsSync(path.join(dir, 'convex', 'generated', 'server.ts'))
      ).toBe(true);
      expect(
        fs.existsSync(path.join(dir, 'convex', 'generated', 'auth.ts'))
      ).toBe(false);
      expect(
        fs.existsSync(path.join(dir, 'convex', 'generated', 'auth.runtime.ts'))
      ).toBe(false);
      expect(
        fs.existsSync(
          path.join(dir, 'convex', 'generated', 'server.runtime.ts')
        )
      ).toBe(true);
      expect(
        fs.existsSync(path.join(dir, 'convex', 'generated', 'todos.runtime.ts'))
      ).toBe(false);
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta preserves module runtime file when module parse fails', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeScopedFixture(dir);
      writeFile(
        path.join(dir, 'convex', 'todos.ts'),
        `
        throw new Error('parse failure');
        export const list = {
          _crpcMeta: {
            type: 'query',
          },
        };
        `.trim()
      );
      const todosRuntimeFile = path.join(
        dir,
        'convex',
        'generated',
        'todos.runtime.ts'
      );
      const runtimeSentinel = '// keep me';
      writeFile(todosRuntimeFile, runtimeSentinel);

      await expect(generateMeta(undefined, { silent: true })).rejects.toThrow(
        'kitcn codegen aborted because module parsing failed'
      );

      expect(fs.existsSync(todosRuntimeFile)).toBe(true);
      expect(fs.readFileSync(todosRuntimeFile, 'utf-8')).toContain(
        runtimeSentinel
      );
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta removes newly-created runtime placeholder when module parse fails without prior runtime file', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeScopedFixture(dir);
      writeFile(
        path.join(dir, 'convex', 'broken.ts'),
        `
        throw new Error('parse failure');
        export const list = {
          _crpcMeta: {
            type: 'query',
          },
        };
        `.trim()
      );
      const brokenRuntimeFile = path.join(
        dir,
        'convex',
        'generated',
        'broken.runtime.ts'
      );

      await expect(generateMeta(undefined, { silent: true })).rejects.toThrow(
        'kitcn codegen aborted because module parsing failed'
      );

      expect(fs.existsSync(brokenRuntimeFile)).toBe(false);
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta preserves existing shared api and generated plugin runtimes on fatal parse failure', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeScopedFixture(dir);
      writeFile(
        path.join(dir, 'convex', 'todos.ts'),
        `
        throw new Error('parse failure');
        export const list = {
          _crpcMeta: {
            type: 'query',
          },
        };
        `.trim()
      );

      const sharedApiFile = path.join(dir, 'convex', 'shared', 'api.ts');
      const sharedApiSentinel = '// keep shared api';
      writeFile(sharedApiFile, sharedApiSentinel);

      const pluginRuntimeFile = path.join(
        dir,
        'convex',
        'generated',
        'plugins',
        'resend.runtime.ts'
      );
      const pluginRuntimeSentinel = '// keep resend runtime';
      writeFile(pluginRuntimeFile, pluginRuntimeSentinel);

      await expect(generateMeta(undefined, { silent: true })).rejects.toThrow(
        'kitcn codegen aborted because module parsing failed'
      );

      expect(fs.readFileSync(sharedApiFile, 'utf-8')).toContain(
        sharedApiSentinel
      );
      expect(fs.readFileSync(pluginRuntimeFile, 'utf-8')).toContain(
        pluginRuntimeSentinel
      );
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta suppresses expected http.ts bootstrap warnings when kitcn is not installed yet', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();
    const originalError = console.error;
    const errorLines: string[] = [];

    console.error = (...args: unknown[]) => {
      errorLines.push(args.map(String).join(' '));
    };

    process.chdir(dir);
    try {
      writeScopedFixture(dir);
      fs.rmSync(path.join(dir, 'node_modules', 'kitcn'), {
        force: true,
        recursive: true,
      });
      writeFile(
        path.join(dir, 'convex', 'http.ts'),
        `
        import { createHttpRouter } from 'kitcn/server';

        export const http = createHttpRouter({});
        `.trim()
      );

      await generateMeta(undefined, { silent: true });

      expect(errorLines.join('\n')).not.toContain('Failed to parse http.ts');
    } finally {
      console.error = originalError;
      process.chdir(oldCwd);
    }
  });

  test('generateMeta resolves scaffold imports when local kitcn install is symlinked into a bun-style cache path', async () => {
    const dir = mkTempDir();
    try {
      writeFile(
        path.join(dir, 'convex.json'),
        `${JSON.stringify({ functions: 'convex/functions' }, null, 2)}\n`
      );
      writeFile(
        path.join(dir, 'node_modules', 'convex', 'package.json'),
        JSON.stringify({
          name: 'convex',
          type: 'module',
          exports: {
            './server': './server.js',
          },
        })
      );
      writeFile(
        path.join(dir, 'node_modules', 'convex', 'server.js'),
        `export const queryGeneric = () => ({})
export const mutationGeneric = () => ({})
export const actionGeneric = () => ({})
export const internalQueryGeneric = () => ({})
export const internalMutationGeneric = () => ({})
export const internalActionGeneric = () => ({})
`.trim()
      );

      const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kitcn-cache-'));
      writeFile(
        path.join(cacheDir, 'package.json'),
        JSON.stringify({
          name: 'kitcn',
          type: 'module',
          exports: {
            './server': './dist/server/index.js',
          },
        })
      );
      writeFile(
        path.join(cacheDir, 'dist', 'server', 'index.js'),
        `
        export { queryGeneric as initCRPC } from 'convex/server';
        export const createHttpRouter = () => ({});
        `.trim()
      );
      fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
      fs.symlinkSync(cacheDir, path.join(dir, 'node_modules', 'kitcn'));

      writeFile(
        path.join(dir, 'convex', 'functions', 'http.ts'),
        `
        import { createHttpRouter } from 'kitcn/server';
        export default createHttpRouter({}, {});
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', 'functions', 'messages.ts'),
        `
        import { initCRPC } from 'kitcn/server';
        export const list = initCRPC;
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', 'functions', 'schema.ts'),
        'export default {};'
      );

      const result = Bun.spawnSync(
        [
          'bun',
          '--cwd',
          path.join(process.cwd(), 'packages', 'kitcn'),
          '-e',
          'import { generateMeta, getConvexConfig } from "./src/cli/codegen.ts"; process.chdir(process.argv[1]); await generateMeta(undefined, { silent: true }); console.log(getConvexConfig().outputFile);',
          dir,
        ],
        {
          cwd: process.cwd(),
          stderr: 'pipe',
          stdout: 'pipe',
        }
      );

      expect(result.exitCode).toBe(0);
      const outputFile = result.stdout.toString().trim();
      expect(fs.existsSync(outputFile)).toBe(true);
    } finally {
      fs.rmSync(path.join(dir, 'node_modules', 'kitcn'), {
        force: true,
        recursive: true,
      });
    }
  });

  test('generateMeta resolves the nested scaffold chain through lib/crpc and generated/server placeholders under a bun-style cache path', async () => {
    const dir = mkTempDir();
    try {
      writeFile(
        path.join(dir, 'convex.json'),
        `${JSON.stringify({ functions: 'convex/functions' }, null, 2)}\n`
      );
      writeFile(
        path.join(dir, 'node_modules', 'convex', 'package.json'),
        JSON.stringify({
          name: 'convex',
          type: 'module',
          exports: {
            './server': './server.js',
          },
        })
      );
      writeFile(
        path.join(dir, 'node_modules', 'convex', 'server.js'),
        `export const queryGeneric = () => ({})
export const mutationGeneric = () => ({})
export const actionGeneric = () => ({})
export const internalQueryGeneric = () => ({})
export const internalMutationGeneric = () => ({})
export const internalActionGeneric = () => ({})
export const GenericActionCtx = {};
export const GenericDataModel = {};
export const GenericMutationCtx = {};
export const GenericQueryCtx = {};
`.trim()
      );

      const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kitcn-cache-'));
      writeFile(
        path.join(cacheDir, 'package.json'),
        JSON.stringify({
          name: 'kitcn',
          type: 'module',
          exports: {
            './server': './dist/server/index.js',
          },
        })
      );
      writeFile(
        path.join(cacheDir, 'dist', 'server', 'index.js'),
        `
        export { queryGeneric as initCRPC } from 'convex/server';
        export const createHttpRouter = (_app, httpRouter) => httpRouter ?? {};
        export const CRPCError = class extends Error {};
        export const createEnv = ({ schema }) => () => schema?.parse?.(process.env) ?? process.env;
        export const registerProcedureNameLookup = () => {};
        `.trim()
      );
      fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
      fs.symlinkSync(cacheDir, path.join(dir, 'node_modules', 'kitcn'));

      writeFile(
        path.join(dir, 'convex', 'lib', 'crpc.ts'),
        `import { initCRPC } from '../functions/generated/server';
const c = initCRPC.meta<{}>().create();
export const publicQuery = c.query;
export const publicMutation = c.mutation;
export const publicAction = c.action;
export const router = c.router;
`
      );
      writeFile(
        path.join(dir, 'convex', 'functions', 'messages.ts'),
        `import { publicQuery } from '../lib/crpc';
export const list = publicQuery.query(async () => []);
`
      );
      writeFile(
        path.join(dir, 'convex', 'functions', 'http.ts'),
        `import { createHttpRouter } from 'kitcn/server';
import { router } from '../lib/crpc';
export default createHttpRouter({}, router({}));
`
      );
      writeFile(
        path.join(dir, 'convex', 'functions', 'schema.ts'),
        'export default {};'
      );

      const result = Bun.spawnSync(
        [
          'bun',
          '--cwd',
          path.join(process.cwd(), 'packages', 'kitcn'),
          '-e',
          'import { generateMeta, getConvexConfig } from "./src/cli/codegen.ts"; process.chdir(process.argv[1]); await generateMeta(undefined, { silent: true }); console.log(getConvexConfig().outputFile);',
          dir,
        ],
        {
          cwd: process.cwd(),
          stderr: 'pipe',
          stdout: 'pipe',
        }
      );

      expect(result.exitCode).toBe(0);
      const outputFile = result.stdout.toString().trim();
      expect(fs.existsSync(outputFile)).toBe(true);
    } finally {
      fs.rmSync(path.join(dir, 'node_modules', 'kitcn'), {
        force: true,
        recursive: true,
      });
    }
  });

  test('generateMeta parses query chains that call paginated() after input()', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeScopedFixture(dir);
      writeFile(
        path.join(dir, 'convex', 'lib', 'crpc.ts'),
        `
        import { initCRPC } from '../generated/server';

        const c = initCRPC.meta<{}>().create();

        export const publicQuery = c.query;
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', 'messages.ts'),
        `
        import { publicQuery } from './lib/crpc';

        const schema = {} as any;

        export const listConversations = publicQuery
          .input(schema)
          .paginated({ limit: 40, item: schema })
          .query(async () => ({
            continueCursor: null,
            isDone: true,
            page: [],
          }));
        `.trim()
      );

      await expect(generateMeta(undefined, { silent: true })).resolves.toBe(
        undefined
      );

      const generatedApi = fs.readFileSync(
        path.join(dir, 'convex', 'shared', 'api.ts'),
        'utf-8'
      );
      expect(generatedApi).toContain('{ limit: 40, type: "query" }');
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta evaluates a module shared by many procedure modules once per run', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();
    const log = path.join(dir, 'evaluations.log');
    const writeShared = (type: string) =>
      writeFile(
        path.join(dir, 'convex', 'lib', 'shared.ts'),
        `
        import fs from 'node:fs';
        fs.appendFileSync(${JSON.stringify(log)}, 'shared\\n');
        export const meta = { type: '${type}' };
        `.trim()
      );
    const evaluations = () =>
      fs.readFileSync(log, 'utf-8').trim().split('\n').length;
    const api = () =>
      fs.readFileSync(path.join(dir, 'convex', 'shared', 'api.ts'), 'utf-8');

    process.chdir(dir);
    try {
      writeScopedFixture(dir);
      writeShared('query');
      for (const name of ['a', 'b', 'c']) {
        writeFile(
          path.join(dir, 'convex', `${name}.ts`),
          `
          import { meta } from './lib/shared';
          export const ${name}Proc = { _crpcMeta: meta };
          `.trim()
        );
      }

      await generateMeta(undefined, { silent: true });
      expect(evaluations()).toBe(1);
      expect(api()).not.toContain('mutation');

      writeShared('mutation');
      await generateMeta(undefined, { silent: true });
      expect(evaluations()).toBe(2);
      expect(api()).toContain('mutation');
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta fails every procedure module that imports a module that throws', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeScopedFixture(dir);
      writeFile(
        path.join(dir, 'convex', 'lib', 'broken.ts'),
        "throw new Error('broken helper');"
      );
      for (const name of ['a', 'b']) {
        writeFile(
          path.join(dir, 'convex', `${name}.ts`),
          `
          import './lib/broken';
          export const ${name}Query = { _crpcMeta: { type: 'query' } };
          `.trim()
        );
      }

      const error = await generateMeta(undefined, { silent: true }).then(
        () => null,
        (caught: unknown) => String(caught)
      );
      expect(error).toContain(
        'kitcn codegen aborted because module parsing failed'
      );
      expect(error).toContain('- a.ts: broken helper');
      expect(error).toContain('- b.ts: broken helper');
    } finally {
      process.chdir(oldCwd);
    }
  });

  const writeConvexFiles = (dir: string, files: Record<string, string>) => {
    for (const [file, source] of Object.entries(files)) {
      writeFile(path.join(dir, 'convex', file), source);
    }
  };
  const generateIn = async (files: Record<string, string>) => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();
    process.chdir(dir);
    try {
      writeScopedFixture(dir);
      writeConvexFiles(dir, files);
      return await generateMeta(undefined, { silent: true }).then(
        () => ({
          api: fs.readFileSync(
            path.join(dir, 'convex', 'shared', 'api.ts'),
            'utf-8'
          ),
          error: null,
        }),
        (caught: unknown) => ({ api: null, error: String(caught) })
      );
    } finally {
      process.chdir(oldCwd);
    }
  };
  const registry = [
    'const names = new Set<string>();',
    'export function register(name: string) {',
    "  if (names.has(name)) throw new Error('duplicate ' + name);",
    '  names.add(name);',
    '}',
    'export const size = () => String(names.size);',
  ].join('\n');

  test('generateMeta gives a procedure module its own entry into an import cycle', async () => {
    // x.ts sorts first and enters the cycle at b.ts, so a.ts reads Q before
    // b.ts sets it; y.ts enters at a.ts.
    const { api, error } = await generateIn({
      'lib/a.ts': "import { Q } from './b';\nexport const P = 'p:' + Q;",
      'lib/b.ts':
        "import { P } from './a';\nexport const Q = 'Q';\nexport const readP = () => P;",
      'x.ts':
        "import { readP } from './lib/b';\nexport const xQuery = { _crpcMeta: { type: 'query' }, readP };",
      'y.ts':
        "import { P } from './lib/a';\nexport const yQuery = { _crpcMeta: { type: 'query', p: P } };",
    });
    expect(error).toBeNull();
    expect(api).toContain('p: "p:Q"');
  });

  test('generateMeta evaluates a procedure module once when another one imports it', async () => {
    const { api, error } = await generateIn({
      'lib/registry.ts': registry,
      'x.ts':
        "import { yQuery } from './y';\nexport const xQuery = { _crpcMeta: { type: 'query' }, yQuery };",
      'y.ts':
        "import { register } from './lib/registry';\nregister('y');\nexport const yQuery = { _crpcMeta: { type: 'query' } };",
    });
    expect(error).toBeNull();
    expect(api).toContain('xQuery');
    expect(api).toContain('yQuery');
  });

  test('generateMeta does not repeat the side effects of a module in an import cycle', async () => {
    // Only z.ts registers, and z.ts sits in a cycle with lib/back.ts.
    const { api, error } = await generateIn({
      'lib/registry.ts': registry,
      'lib/back.ts':
        "import { zQuery } from '../z';\nexport const back = () => zQuery;",
      'x.ts':
        "import { register } from './lib/registry';\nexport const xQuery = { _crpcMeta: { type: 'query' }, register };",
      'y.ts':
        "import { zQuery } from './z';\nexport const yQuery = { _crpcMeta: { type: 'query' }, zQuery };",
      'z.ts':
        "import { register } from './lib/registry';\nimport { back } from './lib/back';\nregister('z');\nexport const zQuery = { _crpcMeta: { type: 'query' }, back };",
    });
    expect(error).toBeNull();
    expect(api).toContain('zQuery');
  });

  test('generateMeta counts one evaluation of a module in an import cycle for each procedure module', async () => {
    const { api, error } = await generateIn({
      'lib/counter.ts':
        'let n = 0;\nexport const next = () => String((n += 1));',
      'lib/a.ts':
        "import { Q } from './b';\nimport { next } from './counter';\nexport const P = 'p:' + Q + ':' + next();",
      'lib/b.ts':
        "import { P } from './a';\nexport const Q = 'Q';\nexport const readP = () => P;",
      'w.ts':
        "import { next } from './lib/counter';\nexport const wQuery = { _crpcMeta: { type: 'query' }, next };",
      'x.ts':
        "import { readP } from './lib/b';\nexport const xQuery = { _crpcMeta: { type: 'query' }, readP };",
      'y.ts':
        "import { P } from './lib/a';\nexport const yQuery = { _crpcMeta: { type: 'query', p: P } };",
    });
    expect(error).toBeNull();
    expect(api).toContain('p: "p:Q:1"');
  });

  test('generateMeta keeps one module instance per run for procedure modules outside import cycles', async () => {
    const { error } = await generateIn({
      'lib/registry.ts': registry,
      'x.ts':
        "import { register } from './lib/registry';\nregister('send');\nexport const xQuery = { _crpcMeta: { type: 'query' } };",
      'y.ts':
        "import { register } from './lib/registry';\nregister('send');\nexport const yQuery = { _crpcMeta: { type: 'query' } };",
    });
    expect(error).toContain('- y.ts: duplicate send');
    expect(error).not.toContain('- x.ts');
  });

  test('generateMeta parses a procedure module with a computed import in a graph of its own', async () => {
    const { api, error } = await generateIn({
      'lib/registry.ts': registry,
      'a.ts':
        "import { register } from './lib/registry';\nregister('a');\nexport const aQuery = { _crpcMeta: { type: 'query' } };",
      'b.ts':
        "import { register, size } from './lib/registry';\nconst load = (file: string) => import(file);\nregister('b');\nexport const bQuery = { _crpcMeta: { type: 'query', seen: size() }, load };",
    });
    expect(error).toBeNull();
    expect(api).toContain('seen: "1"');
  });

  const caughtCycle = (load: string) => ({
    'lib/a.ts': `let P = 'p:fallback';\ntry {\n  P = 'p:' + ${load}.Q;\n} catch {}\nexport { P };`,
    'lib/b.ts':
      "import { P } from './a';\nexport const Q = 'Q';\nexport const readP = () => P;",
    'x.ts':
      "import { P } from './lib/a';\nexport const xQuery = { _crpcMeta: { type: 'query', p: P } };",
  });

  test('generateMeta parses a procedure module that loads through require.call in a graph of its own', async () => {
    const { api, error } = await generateIn(
      caughtCycle("require.call(null, './b')")
    );
    expect(error).toBeNull();
    expect(api).toContain('p: "p:Q"');
  });

  test('generateMeta parses a procedure module that loads through module?.require in a graph of its own', async () => {
    const { api, error } = await generateIn(
      caughtCycle("module?.require('./b')")
    );
    expect(error).toBeNull();
    expect(api).toContain('p: "p:Q"');
  });

  test('generateMeta rejects a procedure module whose shared-graph violation project code caught', async () => {
    // arguments[1] is the module wrapper's require, a load the scan does not see.
    const { api, error } = await generateIn(caughtCycle("arguments[1]('./b')"));
    expect(api).toBeNull();
    expect(error).toContain('- x.ts: ');
    expect(error).toContain('lib/a.ts');
  });

  test('generateMeta parses modules that import tsx files', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    try {
      writeScopedFixture(dir);
      writeFile(
        path.join(dir, 'node_modules', 'react', 'package.json'),
        JSON.stringify({
          name: 'react',
          type: 'module',
          exports: {
            './jsx-runtime': './jsx-runtime.js',
            './jsx-dev-runtime': './jsx-dev-runtime.js',
          },
        })
      );
      writeFile(
        path.join(dir, 'node_modules', 'react', 'jsx-runtime.js'),
        `
        export const Fragment = Symbol.for('react.fragment');
        export const jsx = (type, props) => ({ type, props });
        export const jsxs = jsx;
        `.trim()
      );
      writeFile(
        path.join(dir, 'node_modules', 'react', 'jsx-dev-runtime.js'),
        `
        export const Fragment = Symbol.for('react.fragment');
        export const jsxDEV = (type, props) => ({ type, props });
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', 'lib', 'email-otp.tsx'),
        `
        export function EmailOtp(props: { code: string }) {
          return <div>{props.code}</div>;
        }
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', 'resend.ts'),
        `
        import { EmailOtp } from './lib/email-otp';

        void EmailOtp;

        export const sendOtp = {
          _crpcMeta: {
            type: 'action',
          },
        };
        `.trim()
      );

      const result = Bun.spawnSync(
        [
          'bun',
          '--cwd',
          path.join(oldCwd, 'packages', 'kitcn'),
          '-e',
          'import { generateMeta } from "./src/cli/codegen.ts"; process.chdir(process.argv[1]); await generateMeta(undefined, { silent: true });',
          dir,
        ],
        {
          cwd: oldCwd,
          env: {
            ...process.env,
            JITI_TRY_NATIVE: '0',
          },
          stderr: 'pipe',
          stdout: 'pipe',
        }
      );
      expect(result.exitCode).toBe(0);
      expect(result.stderr.toString()).toBe('');

      const generatedApi = fs.readFileSync(
        path.join(dir, 'convex', 'shared', 'api.ts'),
        'utf-8'
      );
      expect(generatedApi).toContain('sendOtp');
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta skips non-procedure helper ts files even if importing them would fail', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeScopedFixture(dir);
      writeFile(
        path.join(dir, 'convex', 'test.setup.ts'),
        `
        ({} as Record<string, never>).glob();

        export const testSetup = true;
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', 'test.call-tracking.ts'),
        `
        ({} as Record<string, never>).glob();

        export const testCallTracking = true;
        `.trim()
      );

      await expect(generateMeta(undefined, { silent: true })).resolves.toBe(
        undefined
      );

      expect(
        fs.existsSync(
          path.join(dir, 'convex', 'generated', 'test.setup.runtime.ts')
        )
      ).toBe(false);
      expect(
        fs.existsSync(
          path.join(dir, 'convex', 'generated', 'test.call-tracking.runtime.ts')
        )
      ).toBe(false);
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta parses scaffolded http route chains from generated/server placeholders', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeScopedFixture(dir);
      writeFile(
        path.join(dir, 'convex', 'lib', 'crpc.ts'),
        `
        import { initCRPC } from '../generated/server';

        const c = initCRPC.meta<{}>().create();

        export const publicRoute = c.httpAction;
        export const router = c.router;
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', 'routes.ts'),
        `
        import { publicRoute, router } from './lib/crpc';

        export const authRoute = publicRoute
          .use(async ({ next }) => next())
          .post('/api/auth/demo')
          .mutation(async () => ({ ok: true }));

        export const authRouter = router({ demo: authRoute });
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', 'http.ts'),
        `
        import { router } from './lib/crpc';
        import { authRouter } from './routes';

        export const httpRouter = router({ auth: authRouter });
        `.trim()
      );

      await expect(generateMeta(undefined, { silent: true })).resolves.toBe(
        undefined
      );

      const generated = await import(
        pathToFileURL(getConvexConfig().outputFile).href
      );
      expect(generated.api._http['auth.demo']).toEqual({
        method: 'POST',
        path: '/api/auth/demo',
      });
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta resolves tsconfig path aliases during module parsing', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeFile(
        path.join(dir, 'convex.json'),
        `${JSON.stringify({ functions: 'convex/functions' }, null, 2)}\n`
      );
      writeFile(
        path.join(dir, 'tsconfig.json'),
        `${JSON.stringify(
          {
            compilerOptions: {
              baseUrl: '.',
              paths: {
                '@/*': ['./*'],
              },
            },
          },
          null,
          2
        )}\n`
      );
      writeFile(
        path.join(dir, 'lib', 'crpc.ts'),
        `
        export const publicQuery = {
          query(handler: unknown) {
            return {
              _crpcMeta: {
                type: 'query',
              },
              _handler: handler,
            };
          },
        };
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', 'functions', 'internal', 'dialpad.ts'),
        `
        import { publicQuery } from '@/lib/crpc';

        export const list = publicQuery.query(async () => []);
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', 'functions', 'http.ts'),
        'export default {};'
      );
      writeFile(
        path.join(dir, 'convex', 'functions', 'schema.ts'),
        'export default {};'
      );

      await expect(generateMeta(undefined, { silent: true })).resolves.toBe(
        undefined
      );
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta resolves tsconfig path aliases when parse-time kitcn/server rewriting is active', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeFile(
        path.join(dir, 'node_modules', 'kitcn', 'package.json'),
        JSON.stringify({
          name: 'kitcn',
          type: 'module',
          exports: {
            './server': './server.js',
          },
        })
      );
      writeFile(
        path.join(dir, 'node_modules', 'kitcn', 'server.js'),
        `
        export const createEnv = ({ schema }) => () =>
          typeof schema?.parse === 'function' ? schema.parse(process.env) : process.env;
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex.json'),
        `${JSON.stringify({ functions: 'convex/functions' }, null, 2)}\n`
      );
      writeFile(
        path.join(dir, 'tsconfig.json'),
        `${JSON.stringify(
          {
            compilerOptions: {
              baseUrl: '.',
              paths: {
                '@/*': ['./*'],
              },
            },
          },
          null,
          2
        )}\n`
      );
      writeFile(
        path.join(dir, 'lib', 'crpc.ts'),
        `
        export const publicQuery = {
          query(handler: unknown) {
            return {
              _crpcMeta: {
                type: 'query',
              },
              _handler: handler,
            };
          },
        };
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', 'functions', 'internal', 'dialpad.ts'),
        `
        import { createEnv } from 'kitcn/server';
        import { publicQuery } from '@/lib/crpc';

        const getEnv = createEnv({ schema: undefined });
        void getEnv;

        export const list = publicQuery.query(async () => []);
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', 'functions', 'http.ts'),
        'export default {};'
      );
      writeFile(
        path.join(dir, 'convex', 'functions', 'schema.ts'),
        'export default {};'
      );

      await expect(generateMeta(undefined, { silent: true })).resolves.toBe(
        undefined
      );
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta still logs unexpected http.ts parse failures', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();
    const originalError = console.error;
    const errorLines: string[] = [];

    console.error = (...args: unknown[]) => {
      errorLines.push(args.map(String).join(' '));
    };

    process.chdir(dir);
    try {
      writeScopedFixture(dir);
      writeFile(
        path.join(dir, 'convex', 'http.ts'),
        `
        throw new Error('parse failure');
        `.trim()
      );

      await expect(generateMeta(undefined, { silent: true })).rejects.toThrow(
        'kitcn codegen aborted because module parsing failed'
      );

      expect(errorLines.join('\n')).toContain('Failed to parse http.ts');
    } finally {
      console.error = originalError;
      process.chdir(oldCwd);
    }
  });

  test('generateMeta regenerates stale runtime files that still import generated/crpc', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeScopedFixture(dir);
      writeFile(
        path.join(dir, 'convex', 'todos.ts'),
        `
        import { createTodosCaller } from './generated/todos.runtime';
        void createTodosCaller;

        export const list = {
          _crpcMeta: {
            type: 'query',
          },
        };
        `.trim()
      );
      writeFile(
        path.join(dir, 'convex', 'generated', 'todos.runtime.ts'),
        `
        import type { ActionCtx, MutationCtx, QueryCtx } from './crpc';

        export function createTodosCaller(_ctx: QueryCtx | MutationCtx | ActionCtx) {
          return null;
        }
        `.trim()
      );

      await generateMeta(undefined, { silent: true });

      const generatedTodosRuntime = fs.readFileSync(
        path.join(dir, 'convex', 'generated', 'todos.runtime.ts'),
        'utf-8'
      );
      expect(generatedTodosRuntime).toContain(
        "import type { ActionCtx, MutationCtx, QueryCtx } from './server';"
      );
      expect(generatedTodosRuntime).not.toContain("from './crpc'");
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta throws deterministic error for invalid scope', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeScopedFixture(dir);
      await expect(
        generateMeta(undefined, { silent: true, scope: 'bad' as any })
      ).rejects.toThrow(
        'Invalid codegen scope "bad". Expected one of: all, auth, orm.'
      );
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta ignores plugin codegen module metadata from schema extensions', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeScopedFixture(dir);
      writeFile(
        path.join(dir, 'convex', 'schema.ts'),
        `
        const OrmSchemaExtensions = Symbol.for('kitcn:OrmSchemaExtensions');

        const schema = {};
        Object.defineProperty(schema, OrmSchemaExtensions, {
          value: [
            {
              key: 'resend',
              schema: {
                tableNames: [],
                inject: (value) => value,
              },
              codegen: {
                generatedModules: [
                  {
                    moduleName: 'generated/plugins/resend',
                    content: "export const pluginSentinel = 'resend';\\n",
                  },
                ],
              },
            },
          ],
          enumerable: false,
        });

        export const tables = {};
        export default schema;
        `.trim()
      );

      await generateMeta(undefined, { silent: true });

      const generatedPluginFile = path.join(
        dir,
        'convex',
        'generated',
        'plugins',
        'resend.ts'
      );
      expect(fs.existsSync(generatedPluginFile)).toBe(false);
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta removes stale generated/plugins directory artifacts', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeScopedFixture(dir);

      const generatedPluginFile = path.join(
        dir,
        'convex',
        'generated',
        'plugins',
        'resend.ts'
      );
      writeFile(generatedPluginFile, 'export const stale = true;\n');

      await generateMeta(undefined, { silent: true });

      expect(fs.existsSync(generatedPluginFile)).toBe(false);
      expect(
        fs.existsSync(path.join(dir, 'convex', 'generated', 'plugins'))
      ).toBe(false);
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta does not reconcile plugin lockfile', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeScopedFixture(dir);
      writeFile(
        path.join(dir, 'convex', 'schema.ts'),
        `
        const OrmSchemaExtensions = Symbol.for('kitcn:OrmSchemaExtensions');

        const schema = {};
        Object.defineProperty(schema, OrmSchemaExtensions, {
          value: [
            {
              key: 'ratelimit',
              schema: {
                tableNames: [],
                inject: (value) => value,
              },
            },
            {
              key: 'resend',
              schema: {
                tableNames: [],
                inject: (value) => value,
              },
            },
          ],
          enumerable: false,
        });

        export const tables = {};
        export default schema;
        `.trim()
      );

      await generateMeta(undefined, { silent: true });

      const lockfilePath = path.join(dir, 'convex', 'plugins.lock.json');
      expect(fs.existsSync(lockfilePath)).toBe(false);
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta leaves existing plugin lockfile untouched', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeScopedFixture(dir);
      writeFile(
        path.join(dir, 'convex', 'plugins.lock.json'),
        JSON.stringify(
          {
            version: 1,
            installedPlugins: ['resend'],
          },
          null,
          2
        )
      );
      writeFile(
        path.join(dir, 'convex', 'schema.ts'),
        `
        const OrmSchemaExtensions = Symbol.for('kitcn:OrmSchemaExtensions');

        const schema = {};
        Object.defineProperty(schema, OrmSchemaExtensions, {
          value: [
            {
              key: 'resend',
              schema: {
                tableNames: [],
                inject: (value) => value,
              },
            },
          ],
          enumerable: false,
        });

        export const tables = {};
        export default schema;
        `.trim()
      );

      const lockfilePath = path.join(dir, 'convex', 'plugins.lock.json');
      const before = fs.readFileSync(lockfilePath, 'utf8');
      await generateMeta(undefined, { silent: true });
      const after = fs.readFileSync(lockfilePath, 'utf8');
      expect(after).toBe(before);
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta emits plugin-runtime-agnostic generated/server contract', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeScopedFixture(dir);
      writeFile(
        path.join(dir, 'convex', 'schema.ts'),
        `
        const OrmSchemaExtensions = Symbol.for('kitcn:OrmSchemaExtensions');

        const schema = {};
        Object.defineProperty(schema, OrmSchemaExtensions, {
          value: [
            {
              key: 'resend',
              schema: {
                tableNames: [],
                inject: (value) => value,
              },
            },
            {
              key: 'ratelimit',
              schema: {
                tableNames: [],
                inject: (value) => value,
              },
            },
          ],
          enumerable: false,
        });

        export const tables = {};
        export default schema;
        `.trim()
      );

      await generateMeta(undefined, { silent: true });

      const generatedServerFile = path.join(
        dir,
        'convex',
        'generated',
        'server.ts'
      );
      const serverSource = fs.readFileSync(generatedServerFile, 'utf8');
      expect(serverSource).not.toContain('InstalledPluginKey');
      expect(serverSource).not.toContain('AnyPluginApiToken');
      expect(serverSource).not.toContain('PluginApiCtx');
      expect(serverSource).not.toContain('withPluginApi');
      expect(serverSource).not.toContain('options?: PluginOptions<TToken>');
      expect(serverSource).not.toContain('createPluginApiContext,');
      expect(serverSource).not.toContain("from 'kitcn/plugins';");
      const crpcSource = fs.readFileSync(
        path.join(dir, 'convex', 'generated', 'server.ts'),
        'utf8'
      );
      expect(crpcSource).toContain('action: (ctx) => ctx,');
      expect(serverSource).not.toContain('kitcn/plugins/resend');
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta treats defineSchema() output as ORM-backed without a relations export', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeScopedFixture(dir);
      writeFile(
        path.join(dir, 'convex', 'schema.ts'),
        `
        const OrmSchemaOptions = Symbol.for('kitcn:OrmSchemaOptions');

        const schema = {};
        Object.defineProperty(schema, OrmSchemaOptions, {
          value: { strict: true },
          enumerable: false,
        });

        export const tables = {};
        export default schema;
        `.trim()
      );

      await generateMeta(undefined, { silent: true });

      const serverSource = fs.readFileSync(
        path.join(dir, 'convex', 'generated', 'server.ts'),
        'utf8'
      );
      expect(serverSource).toContain('import {\n  createOrm,');
      expect(serverSource).toContain(
        'export type QueryCtx = OrmCtx<ServerQueryCtx>;'
      );
      expect(serverSource).toContain('query: (ctx) => withOrm(ctx),');
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta loads cyclic revision-pointer schemas as ORM-backed', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeRealOrmFixture(dir);
      writeFile(
        path.join(dir, 'package.json'),
        JSON.stringify({
          name: 'issue-218-repro',
          private: true,
          type: 'module',
        })
      );
      writeFile(
        path.join(dir, 'convex', 'schema.ts'),
        `
        import { convexTable, defineSchema, id, integer, text } from "kitcn/orm";

        export const pageLocales = convexTable("pageLocales", {
          title: text().notNull(),
          currentRevisionId: id("pageLocaleRevisions").references(
            () => pageLocaleRevisions.id
          ),
          publishedRevisionId: id("pageLocaleRevisions").references(
            () => pageLocaleRevisions.id
          ),
        });

        export const pageLocaleRevisions = convexTable("pageLocaleRevisions", {
          pageLocaleId: id("pageLocales")
            .references(() => pageLocales.id, { onDelete: "cascade" })
            .notNull(),
          revisionNumber: integer().notNull(),
          title: text().notNull(),
        });

        export const tables = { pageLocales, pageLocaleRevisions };
        export default defineSchema(tables);
        `.trim()
      );

      await expect(generateMeta(undefined, { silent: true })).resolves.toBe(
        undefined
      );

      const serverSource = fs.readFileSync(
        path.join(dir, 'convex', 'generated', 'server.ts'),
        'utf8'
      );
      expect(serverSource).toContain('import {\n  createOrm,');
      expect(serverSource).toContain('query: (ctx) => withOrm(ctx),');
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta rejects explicit relations export even when schema metadata exists', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeScopedFixture(dir);
      writeFile(
        path.join(dir, 'convex', 'schema.ts'),
        `
        const OrmSchemaOptions = Symbol.for('kitcn:OrmSchemaOptions');
        const OrmSchemaRelations = Symbol.for('kitcn:OrmSchemaRelations');

        export const tables = {
          todos: { table: 'todos' },
          users: { table: 'users' },
        };
        export const relations = {
          todos: {
            table: tables.todos,
            relations: {
              owner: { table: tables.users },
            },
          },
          users: {
            table: tables.users,
            relations: {
              todos: { table: tables.todos },
            },
          },
        };

        const schema = { tables };
        Object.defineProperty(schema, OrmSchemaOptions, {
          value: { strict: true },
          enumerable: false,
        });
        Object.defineProperty(schema, OrmSchemaRelations, {
          value: {
            todos: { table: tables.todos },
          },
          enumerable: false,
        });

        export default schema;
        `.trim()
      );

      await expect(generateMeta(undefined, { silent: true })).rejects.toThrow(
        'Codegen error: do not export `relations` from schema.ts. Chain relations on the default schema export with `defineSchema(...).relations(...)`.'
      );
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta leaves no parse snapshot when a module throws at import time', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeScopedFixture(dir);
      writeFile(
        path.join(dir, 'convex', 'todos.ts'),
        `
        import { initCRPC } from 'kitcn/server';
        throw new Error('boom');
        export const list = { _crpcMeta: { type: 'query' }, c: initCRPC };
        `.trim()
      );

      await expect(generateMeta(undefined, { silent: true })).rejects.toThrow(
        'boom'
      );

      expect(
        fs
          .readdirSync(path.join(dir, 'convex'))
          .filter((entry) => entry.includes('.kitcn-parse.'))
      ).toEqual([]);
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta recovers once the failing module is removed', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeScopedFixture(dir);
      writeFile(
        path.join(dir, 'convex', 'todos.ts'),
        `
        import { initCRPC } from 'kitcn/server';
        throw new Error('boom');
        export const list = { _crpcMeta: { type: 'query' }, c: initCRPC };
        `.trim()
      );

      await expect(generateMeta(undefined, { silent: true })).rejects.toThrow(
        'boom'
      );

      fs.rmSync(path.join(dir, 'convex', 'todos.ts'));
      writeFile(
        path.join(dir, 'convex', 'tasks.ts'),
        `
        import { initCRPC } from 'kitcn/server';
        export const list = { _crpcMeta: { type: 'query' }, c: initCRPC };
        `.trim()
      );

      await generateMeta(undefined, { silent: true });

      const { outputFile } = getConvexConfig();
      expect(fs.readFileSync(outputFile, 'utf-8')).toContain('tasks');
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta keeps a user file that matches the parse snapshot suffix', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeScopedFixture(dir);
      const userFile = path.join(dir, 'convex', 'parser.kitcn-parse.ts');
      writeFile(userFile, 'export const userOwned = 42;');

      await generateMeta(undefined, { silent: true });

      expect(fs.readFileSync(userFile, 'utf-8')).toBe(
        'export const userOwned = 42;'
      );
      const { outputFile } = getConvexConfig();
      expect(fs.readFileSync(outputFile, 'utf-8')).not.toContain('kitcn-parse');
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta never overwrites a file sitting at a parse snapshot path', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeScopedFixture(dir);
      // `todos.ts` imports `kitcn/server`, so earlier builds rewrote it into a
      // sibling snapshot at exactly this path, clobbering whatever was there.
      writeFile(
        path.join(dir, 'convex', 'todos.ts'),
        `
        import { initCRPC } from 'kitcn/server';
        export const list = { _crpcMeta: { type: 'query' }, c: initCRPC };
        `.trim()
      );
      const collidingFile = path.join(dir, 'convex', 'todos.ts.kitcn-parse.ts');
      writeFile(collidingFile, 'export const userOwned = 42;');

      await generateMeta(undefined, { silent: true });

      expect(fs.readFileSync(collidingFile, 'utf-8')).toBe(
        'export const userOwned = 42;'
      );
      const { outputFile } = getConvexConfig();
      expect(fs.readFileSync(outputFile, 'utf-8')).toContain('todos');
      expect(fs.readFileSync(outputFile, 'utf-8')).not.toContain('kitcn-parse');
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('generateMeta reads each file once and walks the functions dir once', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      writeScopedFixture(dir);
      // Generate first so the measured run sees the steady state a watch cycle
      // sees: every generated file already on disk and up to date.
      await generateMeta(undefined, { silent: true });

      const functionsDir = path.join(fs.realpathSync(dir), 'convex');
      const readsByFile = new Map<string, number>();
      let functionsDirWalks = 0;
      const originalReadFileSync = fs.readFileSync;
      const originalReaddirSync = fs.readdirSync;
      const readFileSpy = vi
        .spyOn(fs, 'readFileSync')
        .mockImplementation((file, options) => {
          if (typeof file === 'string') {
            readsByFile.set(file, (readsByFile.get(file) ?? 0) + 1);
          }
          return originalReadFileSync(file, options);
        });
      const readdirSpy = vi
        .spyOn(fs, 'readdirSync')
        .mockImplementation((target, options) => {
          if (target === functionsDir) {
            functionsDirWalks += 1;
          }
          return originalReaddirSync(target, options);
        });

      try {
        await generateMeta(undefined, { silent: true });
      } finally {
        readFileSpy.mockRestore();
        readdirSpy.mockRestore();
      }

      expect(functionsDirWalks).toBe(1);
      // Both files are rewritten by the emit phase and read back by it while
      // deciding which generated api types the module runtime imports. A cache
      // that did not remember its own writes would read them from disk twice.
      expect(
        readsByFile.get(path.join(functionsDir, 'generated', 'auth.ts'))
      ).toBe(1);
      expect(
        readsByFile.get(path.join(functionsDir, 'generated', 'aggregate.ts'))
      ).toBe(1);
      expect(
        readsByFile.get(path.join(functionsDir, 'generated', 'server.ts'))
      ).toBe(1);
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('V8 isolate crons entry importing internal ref to use-node tsx action bundles with zero target-module inputs', async () => {
    const repoRoot = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../../../..'
    );
    const exampleFunctionsDir = path.join(
      repoRoot,
      'example',
      'convex',
      'functions'
    );
    const emailActionPath = path.join(
      exampleFunctionsDir,
      'plugins',
      'email.tsx'
    );
    expect(fs.readFileSync(emailActionPath, 'utf8')).toMatch(
      USE_NODE_DIRECTIVE_RE
    );

    const apiImportPath = path.join(exampleFunctionsDir, '_generated', 'api');
    const virtualEntryKey = path.relative(
      repoRoot,
      path.join(exampleFunctionsDir, 'crons.ts')
    );
    const result = await esbuild({
      absWorkingDir: repoRoot,
      stdin: {
        contents: `
          import { cronJobs } from 'convex/server';
          import { internal } from ${JSON.stringify(apiImportPath)};

          const crons = cronJobs();
          crons.interval(
            'digest',
            { hours: 24 },
            internal.plugins.email.sendTemplatedEmail,
            {
              to: 'user@example.com',
              subject: 'Daily digest',
              title: 'Daily digest',
              body: 'Summary',
            }
          );
          export default crons;
        `,
        resolveDir: exampleFunctionsDir,
        sourcefile: 'crons.ts',
        loader: 'ts',
      },
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: 'esnext',
      write: false,
      metafile: true,
    });

    expect(result.errors).toEqual([]);
    const inputPaths = Object.keys(result.metafile.inputs);
    expect(
      inputPaths.some((filePath) => filePath.endsWith('_generated/api.js'))
    ).toBe(true);
    expect(
      inputPaths.some((filePath) => filePath.includes('plugins/email'))
    ).toBe(false);
    expect(
      inputPaths.some((filePath) => filePath.includes('.runtime.ts'))
    ).toBe(false);
    let checkedRealInputs = 0;
    for (const inputFile of inputPaths) {
      if (inputFile === virtualEntryKey) {
        continue;
      }
      const absoluteInput = path.resolve(repoRoot, inputFile);
      expect(fs.existsSync(absoluteInput)).toBe(true);
      expect(fs.readFileSync(absoluteInput, 'utf8')).not.toMatch(
        USE_NODE_DIRECTIVE_RE
      );
      checkedRealInputs += 1;
    }
    expect(checkedRealInputs).toBeGreaterThan(0);
  });

  test('codegen no longer contains plugin codegen/lockfile reconciliation paths', () => {
    const source = fs.readFileSync(
      path.join(process.cwd(), 'packages/kitcn/src/cli/codegen.ts'),
      'utf8'
    );
    expect(source).not.toContain('resolvePluginCodegenManifest(');
    expect(source).not.toContain('resolvePluginGeneratedModules(');
    expect(source).not.toContain('resolvePluginRuntimeProcedureEntries(');
    expect(source).not.toContain('reconcilePluginLockfile(');
  });
});

test('codegen checks missing, stale and orphaned files without writes or a backend', async () => {
  const dir = mkTempDir();
  const oldCwd = process.cwd();
  const server = 'convex/generated/server.ts';
  const orphan = 'convex/generated/orphan.runtime.ts';
  const execa = vi.fn(async () => ({
    exitCode: 0,
    stdout: 'backend output',
    stderr: '',
  }));
  const syncEnv = vi.fn();
  const deps = { execa: execa as unknown as RunDeps['execa'], syncEnv };
  const output = vi.spyOn(console, 'info').mockImplementation(() => {});
  const report = () => {
    expect(output).toHaveBeenCalledTimes(1);
    const value = JSON.parse(output.mock.calls[0]![0]);
    output.mockClear();
    return value;
  };
  const check = async (...args: string[]) => {
    const write = vi.spyOn(fs, 'writeFileSync');
    const mkdir = vi.spyOn(fs, 'mkdirSync');
    const remove = vi.spyOn(fs, 'rmSync');
    try {
      const code = await handleCodegenCommand(
        ['codegen', '--check', '--json', ...args],
        deps
      );
      expect(write).not.toHaveBeenCalled();
      expect(mkdir).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
      return { code, ...report() };
    } finally {
      write.mockRestore();
      mkdir.mockRestore();
      remove.mockRestore();
    }
  };
  try {
    process.chdir(dir);
    writeScopedFixture(dir);
    writeFile(
      'convex/todos.ts',
      `import {initCRPC} from './generated/server.js';
      import {createTodosCaller} from './generated/todos.runtime';
      console.info('module loaded');
      if (!createTodosCaller) throw new Error('missing caller');
      const c = initCRPC.meta().create();
      export const list = c.query.query(async () => []);`
    );
    const missing = await check();
    expect(missing.created).toContain(server);
    expect(missing.code).toBe(1);
    expect(fs.existsSync('convex/generated')).toBe(false);
    expect(execa).not.toHaveBeenCalled();
    expect(syncEnv).not.toHaveBeenCalled();
    expect(await run(['codegen', '--json'], deps)).toBe(0);
    expect(report()).toMatchObject({
      command: 'codegen',
      mode: 'write',
      ok: true,
      created: missing.created,
    });
    expect(execa.mock.calls[0]?.flat()).not.toContain('--json');
    expect(await check()).toMatchObject({
      code: 0,
      mode: 'check',
      ok: true,
      unchanged: missing.created,
    });
    const scoped = await check('--scope', 'orm');
    expect(scoped.deleted).toContain('convex/shared/api.ts');
    expect(scoped.code).toBe(1);
    const fresh = fs.readFileSync(server, 'utf8');
    writeFile(server, 'throw new Error("stale server");');
    expect(await check()).toMatchObject({ code: 1, updated: [server] });
    writeFile(server, fresh);
    writeFile(orphan, 'export {};');
    expect(await check()).toMatchObject({ code: 1, deleted: [orphan] });
    fs.rmSync(orphan, { force: true });

    const stalePlugin = 'convex/generated/plugins/stale.runtime.ts';
    writeFile(stalePlugin, 'export {};');
    expect(await check()).toMatchObject({ code: 1, deleted: [stalePlugin] });
    expect(fs.existsSync(stalePlugin)).toBe(true);

    expect(await handleCodegenCommand(['codegen', '--check'], deps)).toBe(1);
    expect(output.mock.calls.at(-1)?.[0]).toContain(
      'Out-of-date kitcn outputs:'
    );
    expect(output.mock.calls.at(-1)?.[0]).toContain(stalePlugin);
    output.mockClear();

    fs.rmSync('convex/generated/plugins', { recursive: true, force: true });
    expect(await handleCodegenCommand(['codegen', '--check'], deps)).toBe(0);
    expect(output.mock.calls.at(-1)?.[0]).toBe('Kitcn outputs are up to date.');
    output.mockClear();

    expect(
      await handleCodegenCommand(
        ['codegen', '--check', '--json', '--env-file', '.env.work'],
        deps
      )
    ).toBe(1);
    expect(report()).toMatchObject({
      command: 'codegen',
      mode: 'check',
      ok: false,
      error: 'Option "--env-file" is not supported with --check.',
    });

    const failingExeca = vi.fn(async () => ({
      exitCode: 1,
      stdout: '  backend failed on stdout\n',
      stderr: '   \n',
    }));
    expect(
      await run(['codegen', '--json'], {
        execa: failingExeca as unknown as RunDeps['execa'],
        syncEnv,
      })
    ).toBe(1);
    expect(report()).toMatchObject({
      command: 'codegen',
      mode: 'write',
      ok: false,
      error: 'backend failed on stdout',
    });

    expect(execa).toHaveBeenCalledTimes(1);
  } finally {
    output.mockRestore();
    process.chdir(oldCwd);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
