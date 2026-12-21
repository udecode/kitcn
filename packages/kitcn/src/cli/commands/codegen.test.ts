import { describe, expect, mock, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { run as runCli } from '../cli';
import {
  CODEGEN_HELP_TEXT,
  handleCodegenCommand,
  parseCodegenCommandArgs,
} from './codegen';

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../..'
);
const KITCN_PKG_ROOT = path.join(REPO_ROOT, 'packages', 'kitcn');
const REPO_NODE_MODULES = path.join(REPO_ROOT, 'node_modules');
const TSC_BIN = path.join(REPO_NODE_MODULES, 'typescript', 'bin', 'tsc');

type FsEntrySnapshot =
  | { readonly kind: 'dir' }
  | { readonly kind: 'symlink'; readonly target: string }
  | {
      readonly hash: string;
      readonly kind: 'file';
      readonly mtimeMs: number;
      readonly size: number;
    };

function snapshotTree(rootDir: string): Record<string, FsEntrySnapshot> {
  const entries: Record<string, FsEntrySnapshot> = {};
  const walk = (absDir: string, relDir: string) => {
    const names = fs.readdirSync(absDir).sort();
    for (const name of names) {
      const childAbs = path.join(absDir, name);
      const childRel = relDir ? `${relDir}/${name}` : name;
      const stat = fs.lstatSync(childAbs);
      if (stat.isSymbolicLink()) {
        entries[childRel] = {
          kind: 'symlink',
          target: fs.readlinkSync(childAbs),
        };
      } else if (stat.isDirectory()) {
        entries[childRel] = { kind: 'dir' };
        walk(childAbs, childRel);
      } else if (stat.isFile()) {
        const bytes = fs.readFileSync(childAbs);
        entries[childRel] = {
          kind: 'file',
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          hash: createHash('sha256').update(bytes).digest('hex'),
        };
      }
    }
  };
  walk(rootDir, '');
  return entries;
}

function mkTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'kitcn-cmd-codegen-'));
}

function writeFile(filePath: string, content: string) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function setupOfflineProject(dir: string) {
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
    JSON.stringify({
      name: 'offline-codegen-fixture',
      private: true,
      type: 'module',
    })
  );
  writeFile(
    path.join(dir, 'convex.json'),
    JSON.stringify({
      functions: 'convex/functions',
      codegen: { staticDataModel: true },
    })
  );
  writeFile(
    path.join(dir, 'kitcn.json'),
    JSON.stringify({
      paths: {
        lib: 'convex/lib',
        shared: 'convex/shared',
      },
      codegen: {
        contracts: true,
        tableIds: true,
      },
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
    `import type { SystemTableNames } from 'convex/server';
import type { GenericId } from 'convex/values';

export type DataModel = {
  todos: {
    document: { _id: Id<'todos'>; title: string };
    fieldPaths: '_id' | 'title';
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
    path.join(dir, 'convex', 'functions', '_generated', 'server.js'),
    `export const query = (def) => def;
export const mutation = (def) => def;
export const action = (def) => def;
export const internalQuery = (def) => def;
export const internalMutation = (def) => def;
export const internalAction = (def) => def;
export const httpAction = (fn) => fn;
`
  );
  writeFile(
    path.join(dir, 'convex', 'functions', '_generated', 'server.d.ts'),
    `import type { GenericActionCtx, GenericMutationCtx, GenericQueryCtx, QueryBuilder, MutationBuilder, ActionBuilder, HttpActionBuilder } from 'convex/server';
import type { DataModel } from './dataModel';
export type QueryCtx = GenericQueryCtx<DataModel>;
export type MutationCtx = GenericMutationCtx<DataModel>;
export type ActionCtx = GenericActionCtx<DataModel>;
export declare const query: QueryBuilder<DataModel, 'public'>;
export declare const mutation: MutationBuilder<DataModel, 'public'>;
export declare const action: ActionBuilder<DataModel, 'public'>;
export declare const internalQuery: QueryBuilder<DataModel, 'internal'>;
export declare const internalMutation: MutationBuilder<DataModel, 'internal'>;
export declare const internalAction: ActionBuilder<DataModel, 'internal'>;
export declare const httpAction: HttpActionBuilder;
`
  );
  writeFile(
    path.join(dir, 'convex', 'functions', '_generated', 'api.js'),
    'export const api = {};\nexport const internal = {};\nexport const components = {};\n'
  );
  writeFile(
    path.join(dir, 'convex', 'functions', '_generated', 'api.d.ts'),
    `import type * as todos from "../todos.js";
import type { ApiFromModules, FilterApi, FunctionReference } from "convex/server";

declare const fullApi: ApiFromModules<{
  todos: typeof todos;
}>;
export declare const api: FilterApi<typeof fullApi, FunctionReference<any, "public">>;
export declare const internal: FilterApi<typeof fullApi, FunctionReference<any, "internal">>;
export declare const components: {};
`
  );
  writeFile(
    path.join(dir, 'convex', 'functions', 'schema.ts'),
    'export default { tables: {} };\n'
  );
  writeFile(
    path.join(dir, 'convex', 'functions', 'todos.ts'),
    `import type { RegisteredQuery } from 'convex/server';
import type { Id } from './_generated/dataModel';

export const get = Object.assign(
  {},
  { _crpcMeta: { type: 'query', auth: 'optional' } }
) as unknown as RegisteredQuery<
  'public',
  { id: Id<'todos'> },
  Promise<{ title: string }>
>;
`
  );
}

describe('cli/commands/codegen', () => {
  test('parseCodegenCommandArgs separates codegen flags from passthrough args', () => {
    expect(
      parseCodegenCommandArgs([
        '--contracts',
        '--table-ids',
        '--offline',
        '--check',
        '--json',
        '--silent',
        '--prod',
      ])
    ).toEqual({
      check: true,
      contracts: true,
      json: true,
      offline: true,
      passthroughArgs: ['--prod'],
      silent: true,
      tableIds: true,
    });
  });

  test('prints help with new flags without running backend', async () => {
    const execaStub = mock(async () => ({ exitCode: 0 }));
    const lines: string[] = [];
    const origInfo = console.info;
    console.info = (...args: unknown[]) => lines.push(args.join(' '));
    try {
      const code = await handleCodegenCommand(['codegen', '--help'], {
        execa: execaStub as never,
      });
      expect(code).toBe(0);
      expect(execaStub).not.toHaveBeenCalled();
      expect(lines.join('\n')).toBe(CODEGEN_HELP_TEXT);
      expect(CODEGEN_HELP_TEXT).toContain('--contracts');
      expect(CODEGEN_HELP_TEXT).toContain('--table-ids');
      expect(CODEGEN_HELP_TEXT).toContain('--offline');
      expect(CODEGEN_HELP_TEXT).toContain('--check');
      expect(CODEGEN_HELP_TEXT).toContain('--json');
    } finally {
      console.info = origInfo;
    }
  });

  test('rejects --contracts/--table-ids under non-all scope and rejects passthrough flags under --check/--offline', async () => {
    await expect(
      handleCodegenCommand(['codegen', '--scope', 'orm', '--contracts'])
    ).rejects.toThrow('--contracts and --table-ids require --scope all.');

    await expect(
      handleCodegenCommand(['codegen', '--check', '--prod'])
    ).rejects.toThrow('Unsupported flag(s) for offline/check codegen: --prod.');
  });

  test('offline write emits api.ts, tableIds.d.ts, and sharded contracts; --check verifies clean and drifted states without mutating files', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();
    const execaStub = mock(async () => ({ exitCode: 0 }));

    setupOfflineProject(dir);
    process.chdir(dir);

    const captureJson = async (argv: string[]) => {
      const out: string[] = [];
      const origInfo = console.info;
      console.info = (...args: unknown[]) => out.push(args.join(' '));
      try {
        const exitCode = await handleCodegenCommand(argv, {
          execa: execaStub as never,
        });
        return { exitCode, payload: JSON.parse(out.join('\n')) };
      } finally {
        console.info = origInfo;
      }
    };

    try {
      // 1. Offline write generates everything from config (`contracts: true`, `tableIds: true`)
      //    with ZERO Convex backend CLI invocations.
      const writeRun = await captureJson(['codegen', '--offline', '--json']);
      expect(writeRun.exitCode).toBe(0);
      expect(writeRun.payload.ok).toBe(true);
      expect(writeRun.payload.offline).toBe(true);
      expect(writeRun.payload.tableIds.status).toBe('written');
      expect(writeRun.payload.contracts.totalFiles).toBe(3); // _leaf.d.ts, api.d.ts, todos.d.ts
      expect(execaStub).not.toHaveBeenCalled();

      // Verify real, concrete non-`unknown` contract types were emitted and typecheck cleanly.
      const todosContractPath = path.join(
        dir,
        'convex',
        'shared',
        'contracts',
        'todos.d.ts'
      );
      const todosContract = fs.readFileSync(todosContractPath, 'utf8');
      expect(todosContract).toContain('import("../tableIds").Id<"todos">');
      expect(todosContract).toContain('title: string;');
      expect(todosContract).not.toContain(': unknown');
      expect(todosContract).not.toContain('=> never');

      writeFile(
        path.join(dir, 'src', 'consumer.ts'),
        `import type { ApiInputs, ApiOutputs } from '@convex/api';
import type { Id } from '@convex/tableIds';

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Expect<T extends true> = T;

type _Input = Expect<Equal<ApiInputs['todos']['get'], { id: Id<'todos'> }>>;
type _Output = Expect<Equal<ApiOutputs['todos']['get'], { title: string }>>;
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
            paths: {
              '@convex/api': ['./convex/shared/contracts/api.d.ts'],
              '@convex/*': ['./convex/shared/*'],
            },
          },
          include: ['src/consumer.ts'],
        })
      );
      const consumerCheck = spawnSync(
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
      expect(consumerCheck.status).toBe(0);

      // Remove node_modules/.kitcn written during offline write so we prove
      // `--check` NEVER creates node_modules/.kitcn, .tmp, or ANY other file.
      fs.rmSync(path.join(dir, 'node_modules', '.kitcn'), {
        recursive: true,
        force: true,
      });
      const beforeCleanSnapshot = snapshotTree(dir);

      // 2. Clean --check exits 0 and makes ZERO repo mutations (including node_modules/.kitcn and .tmp).
      const cleanCheck = await captureJson(['codegen', '--check', '--json']);
      expect(cleanCheck.exitCode).toBe(0);
      expect(cleanCheck.payload.ok).toBe(true);
      expect(cleanCheck.payload.meta.ok).toBe(true);
      expect(cleanCheck.payload.apiDts.ok).toBe(true);
      expect(cleanCheck.payload.bundle.ok).toBe(true);
      expect(cleanCheck.payload.tableIds.ok).toBe(true);
      expect(cleanCheck.payload.contracts.ok).toBe(true);
      expect(execaStub).not.toHaveBeenCalled();
      expect(snapshotTree(dir)).toEqual(beforeCleanSnapshot);
      expect(fs.existsSync(path.join(dir, 'node_modules', '.kitcn'))).toBe(
        false
      );
      expect(fs.existsSync(path.join(dir, '.tmp'))).toBe(false);

      // 3. Drifted contract + drifted api.ts fails --check with exit 1 and ZERO mutations.
      const apiPath = path.join(dir, 'convex', 'shared', 'api.ts');
      const originalApi = fs.readFileSync(apiPath, 'utf8');
      const originalTodosContract = fs.readFileSync(todosContractPath, 'utf8');
      fs.writeFileSync(
        todosContractPath,
        `${originalTodosContract}\n// drifted\n`,
        'utf8'
      );
      fs.writeFileSync(apiPath, `${originalApi}\n// extra\n`, 'utf8');
      const beforeDriftSnapshot = snapshotTree(dir);

      const driftCheck = await captureJson([
        'codegen',
        '--check',
        '--offline',
        '--json',
      ]);
      expect(driftCheck.exitCode).toBe(1);
      expect(driftCheck.payload.ok).toBe(false);
      expect(driftCheck.payload.meta.drift.modified).toContain(
        'convex/shared/api.ts'
      );
      expect(driftCheck.payload.contracts.drift.modified).toContain(
        'todos.d.ts'
      );
      expect(snapshotTree(dir)).toEqual(beforeDriftSnapshot);

      // 3b. Unowned banner-less .d.ts in contracts/ reports the banner refusal rather than a misleading drift hint.
      fs.writeFileSync(todosContractPath, '// manual edit\n', 'utf8');
      const unownedCheck = await captureJson([
        'codegen',
        '--check',
        '--offline',
        '--json',
      ]);
      expect(unownedCheck.exitCode).toBe(1);
      expect(unownedCheck.payload.contracts.error).toContain(
        'missing the generated contract banner'
      );
      fs.writeFileSync(todosContractPath, originalTodosContract, 'utf8');

      // 4. Introducing a Node builtin in a V8 isolate fails --check with bundle violation.
      writeFile(
        path.join(dir, 'convex', 'functions', 'badIsolate.ts'),
        `import fs from 'node:fs';
export const read = () => fs.existsSync('.');
`
      );
      const bundleFail = await captureJson(['codegen', '--check', '--json']);
      expect(bundleFail.exitCode).toBe(1);
      expect(bundleFail.payload.bundle.ok).toBe(false);
      expect(
        bundleFail.payload.bundle.errors.some(
          (err: { kind: string }) => err.kind === 'runtime-boundary'
        )
      ).toBe(true);
    } finally {
      process.chdir(oldCwd);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('--check warns (exit 0) on Node globals inside non-"use node" function bodies while failing (exit 1) on top-level await', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();
    const execaStub = mock(async () => ({ exitCode: 0 }));

    setupOfflineProject(dir);
    writeFile(
      path.join(dir, 'convex', 'functions', 'encodingHelper.ts'),
      `export const toBase64 = (value: string) => Buffer.from(value).toString('base64');\n`
    );
    process.chdir(dir);

    const captureJson = async (argv: string[]) => {
      const out: string[] = [];
      const origInfo = console.info;
      console.info = (...args: unknown[]) => out.push(args.join(' '));
      try {
        const exitCode = await handleCodegenCommand(argv, {
          execa: execaStub as never,
        });
        return { exitCode, payload: JSON.parse(out.join('\n')) };
      } finally {
        console.info = origInfo;
      }
    };

    try {
      const writeRun = await captureJson(['codegen', '--offline', '--json']);
      expect(writeRun.exitCode).toBe(0);

      const warnCheck = await captureJson(['codegen', '--check', '--json']);
      expect(warnCheck.exitCode).toBe(0);
      expect(warnCheck.payload.ok).toBe(true);
      expect(warnCheck.payload.bundle.ok).toBe(true);
      expect(warnCheck.payload.bundle.warnings.length).toBeGreaterThan(0);
      expect(
        warnCheck.payload.bundle.warnings.some((w: { message: string }) =>
          w.message.includes('"Buffer"')
        )
      ).toBe(true);

      writeFile(
        path.join(dir, 'convex', 'functions', 'topAwait.ts'),
        'export const booted = await Promise.resolve(true);\n'
      );
      const failCheck = await captureJson(['codegen', '--check', '--json']);
      expect(failCheck.exitCode).toBe(1);
      expect(failCheck.payload.bundle.ok).toBe(false);
      expect(
        failCheck.payload.bundle.errors.some((e: { message: string }) =>
          e.message.includes('Top-level await')
        )
      ).toBe(true);
    } finally {
      process.chdir(oldCwd);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('--check supports staticApi: true _generated/api.d.ts projects cleanly', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();
    const execaStub = mock(async () => ({ exitCode: 0 }));

    setupOfflineProject(dir);
    writeFile(
      path.join(dir, 'convex.json'),
      JSON.stringify({
        functions: 'convex/functions',
        codegen: { staticApi: true, staticDataModel: true },
      })
    );
    writeFile(
      path.join(dir, 'convex', 'functions', '_generated', 'api.d.ts'),
      `import type { FunctionReference } from "convex/server";
import type { GenericId as Id } from "convex/values";

export declare const api: {
  "todos": {
    "get": FunctionReference<"query", "public", { id: Id<"todos"> }, { title: string }>,
  },
};

export declare const internal: {};
export declare const components: {};
`
    );
    process.chdir(dir);

    const captureJson = async (argv: string[]) => {
      const out: string[] = [];
      const origInfo = console.info;
      console.info = (...args: unknown[]) => out.push(args.join(' '));
      try {
        const exitCode = await handleCodegenCommand(argv, {
          execa: execaStub as never,
        });
        return { exitCode, payload: JSON.parse(out.join('\n')) };
      } finally {
        console.info = origInfo;
      }
    };

    try {
      const writeRun = await captureJson(['codegen', '--offline', '--json']);
      expect(writeRun.exitCode).toBe(0);

      const checkRun = await captureJson(['codegen', '--check', '--json']);
      expect(checkRun.exitCode).toBe(0);
      expect(checkRun.payload.ok).toBe(true);
      expect(checkRun.payload.apiDts.ok).toBe(true);
      expect(checkRun.payload.apiDts.cannotCheck).toBe(false);
    } finally {
      process.chdir(oldCwd);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('--contracts cleanly skips tableIds.d.ts when dataModel.d.ts is dynamic', async () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();
    const execaStub = mock(async () => ({ exitCode: 0 }));

    setupOfflineProject(dir);
    writeFile(
      path.join(dir, 'convex.json'),
      JSON.stringify({
        functions: 'convex/functions',
      })
    );
    writeFile(
      path.join(dir, 'kitcn.json'),
      JSON.stringify({
        paths: { lib: 'convex/lib', shared: 'convex/shared' },
        codegen: { contracts: true },
      })
    );
    writeFile(
      path.join(dir, 'convex', 'functions', '_generated', 'dataModel.d.ts'),
      `import type { DataModelFromSchemaDefinition } from 'convex/server';
import type schema from '../schema';
export type DataModel = DataModelFromSchemaDefinition<typeof schema>;
`
    );
    writeFile(
      path.join(dir, 'convex', 'functions', 'todos.ts'),
      `import type { RegisteredQuery } from 'convex/server';

export const get = Object.assign(
  {},
  { _crpcMeta: { type: 'query', auth: 'optional' } }
) as unknown as RegisteredQuery<
  'public',
  { slug: string },
  Promise<{ title: string }>
>;
`
    );
    process.chdir(dir);

    const captureJson = async (argv: string[]) => {
      const out: string[] = [];
      const origInfo = console.info;
      console.info = (...args: unknown[]) => out.push(args.join(' '));
      try {
        const exitCode = await handleCodegenCommand(argv, {
          execa: execaStub as never,
        });
        return { exitCode, payload: JSON.parse(out.join('\n')) };
      } finally {
        console.info = origInfo;
      }
    };

    try {
      const writeRun = await captureJson(['codegen', '--offline', '--json']);
      expect(writeRun.exitCode).toBe(0);
      expect(writeRun.payload.ok).toBe(true);
      expect(writeRun.payload.tableIds).toBeNull();
      expect(writeRun.payload.contracts.ok).toBe(true);
      expect(
        fs.existsSync(path.join(dir, 'convex', 'shared', 'tableIds.d.ts'))
      ).toBe(false);

      const checkRun = await captureJson(['codegen', '--check', '--json']);
      expect(checkRun.exitCode).toBe(0);
      expect(checkRun.payload.ok).toBe(true);
      expect(checkRun.payload.tableIds).toBeNull();
      expect(checkRun.payload.contracts.ok).toBe(true);
    } finally {
      process.chdir(oldCwd);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('--json always emits valid JSON to stdout on every error path with zero stray stdout lines', async () => {
    const capture = async (fn: () => Promise<number>) => {
      const out: string[] = [];
      const origInfo = console.info;
      console.info = (...args: unknown[]) => out.push(args.join(' '));
      try {
        const exitCode = await fn();
        expect(out).toHaveLength(1);
        return { exitCode, payload: JSON.parse(out[0]!) };
      } finally {
        console.info = origInfo;
      }
    };

    // Flag validation error: --contracts with non-all scope.
    const scopeErr = await capture(() =>
      handleCodegenCommand([
        'codegen',
        '--scope',
        'orm',
        '--contracts',
        '--json',
      ])
    );
    expect(scopeErr.exitCode).toBe(1);
    expect(scopeErr.payload.ok).toBe(false);
    expect(scopeErr.payload.error).toContain(
      '--contracts and --table-ids require --scope all.'
    );

    // Flag validation error: passthrough flag under --check.
    const passthroughErr = await capture(() =>
      handleCodegenCommand(['codegen', '--check', '--prod', '--json'])
    );
    expect(passthroughErr.exitCode).toBe(1);
    expect(passthroughErr.payload.ok).toBe(false);
    expect(passthroughErr.payload.mode).toBe('check');
    expect(passthroughErr.payload.error).toContain('--prod');

    // parseArgs error routed through top-level CLI run().
    const parseErr = await capture(() =>
      runCli(['codegen', '--scope', 'invalid', '--json'])
    );
    expect(parseErr.exitCode).toBe(1);
    expect(parseErr.payload.ok).toBe(false);
    expect(parseErr.payload.error).toContain('Invalid --scope');

    // Offline-write failure with a non-Error rejected value.
    const nonErrorThrow = await capture(() =>
      handleCodegenCommand(['codegen', '--offline', '--json'], {
        generateMeta: (() =>
          Promise.reject({ code: 'CUSTOM_FAILURE' })) as never,
      })
    );
    expect(nonErrorThrow.exitCode).toBe(1);
    expect(nonErrorThrow.payload.ok).toBe(false);
    expect(nonErrorThrow.payload.offline).toBe(true);
    expect(nonErrorThrow.payload.error).toContain('CUSTOM_FAILURE');

    // Offline-write failure with an empty-message Error.
    const blankErr = Object.assign(new Error('placeholder'), { message: '' });
    const emptyMessageErr = await capture(() =>
      handleCodegenCommand(['codegen', '--offline', '--json'], {
        generateMeta: (() => Promise.reject(blankErr)) as never,
      })
    );
    expect(emptyMessageErr.exitCode).toBe(1);
    expect(emptyMessageErr.payload.ok).toBe(false);
    expect(emptyMessageErr.payload.error).toBe('Error');
  });
});
