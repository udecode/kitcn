import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  getWatchRoots,
  runWatcherCodegen,
  shouldIgnoreWatchPath,
  startWatcher,
} from './watcher';

const CLI_TS_RE = /\/cli\.ts$/;

describe('cli/watcher', () => {
  test('getWatchRoots includes the shared roots codegen reads from', () => {
    const projectDir = process.cwd();
    const functionsDir = path.join(projectDir, 'convex', 'functions');
    expect(getWatchRoots(functionsDir)).toEqual([
      functionsDir,
      path.join(projectDir, 'convex', 'routers'),
      path.join(projectDir, 'convex', 'lib'),
      path.join(projectDir, 'convex', 'shared'),
    ]);
  });

  test('getWatchRoots stays inside the functions dir when it is the convex root', () => {
    const functionsDir = path.join(process.cwd(), 'convex');
    expect(getWatchRoots(functionsDir)).toEqual([functionsDir]);
  });

  test('getWatchRoots keeps the shared roots for a convex root that is not named convex', () => {
    // convex.json `functions` accepts any path, so the Convex root comes from
    // the functions dir itself, never from its parent's name.
    const projectDir = process.cwd();
    const functionsDir = path.join(projectDir, 'backend', 'functions');
    expect(getWatchRoots(functionsDir)).toEqual([
      functionsDir,
      path.join(projectDir, 'backend', 'routers'),
      path.join(projectDir, 'backend', 'lib'),
      path.join(projectDir, 'backend', 'shared'),
    ]);
  });

  test('getWatchRoots keeps sibling roots when the functions dir has a custom name', () => {
    const projectDir = process.cwd();
    const functionsDir = path.join(projectDir, 'backend', 'api');
    expect(getWatchRoots(functionsDir)).toEqual([
      functionsDir,
      path.join(projectDir, 'backend', 'routers'),
      path.join(projectDir, 'backend', 'lib'),
      path.join(projectDir, 'backend', 'shared'),
    ]);
  });

  test('getWatchRoots never watches project-root siblings', () => {
    // `functions: "backend"` has no Convex root above it, so /repo/routers and
    // friends are unrelated project directories.
    const functionsDir = path.join(process.cwd(), 'backend');
    expect(getWatchRoots(functionsDir)).toEqual([functionsDir]);
  });

  test('shouldIgnoreWatchPath excludes kitcn outputs', () => {
    const functionsDir = '/repo/convex';
    const outputFile = '/repo/out/api.ts';

    expect(
      shouldIgnoreWatchPath(
        '/repo/convex/generated/auth.ts',
        functionsDir,
        outputFile
      )
    ).toBe(true);
    expect(
      shouldIgnoreWatchPath(
        '/repo/convex/_generated/api.d.ts',
        functionsDir,
        outputFile
      )
    ).toBe(true);
    expect(
      shouldIgnoreWatchPath(
        '/repo/convex/foo.runtime.ts',
        functionsDir,
        outputFile
      )
    ).toBe(true);
    expect(
      shouldIgnoreWatchPath(
        '/repo/convex/generated.ts',
        functionsDir,
        outputFile
      )
    ).toBe(true);
    expect(
      shouldIgnoreWatchPath(
        '/repo/convex/functions/foo.ts.kitcn-parse.ts',
        functionsDir,
        outputFile
      )
    ).toBe(true);
    expect(shouldIgnoreWatchPath(outputFile, functionsDir, outputFile)).toBe(
      true
    );
    // By default (no contracts/tableIds enabled), neither contracts/*.d.ts nor
    // hand-written contracts/*.ts are ignored.
    expect(
      shouldIgnoreWatchPath('/repo/out/tableIds.d.ts', functionsDir, outputFile)
    ).toBe(false);
    expect(
      shouldIgnoreWatchPath(
        '/repo/out/contracts/api.d.ts',
        functionsDir,
        outputFile
      )
    ).toBe(false);
    expect(
      shouldIgnoreWatchPath(
        '/repo/out/contracts/foo.ts',
        functionsDir,
        outputFile
      )
    ).toBe(false);

    // When contracts / tableIds are enabled, ignore ONLY generated .d.ts files
    // and NEVER ignore the contracts directory or hand-written .ts/.tsx files.
    expect(
      shouldIgnoreWatchPath(
        '/repo/out/tableIds.d.ts',
        functionsDir,
        outputFile,
        { tableIds: true }
      )
    ).toBe(true);
    expect(
      shouldIgnoreWatchPath(
        '/repo/out/tableIds.d.ts',
        functionsDir,
        outputFile,
        { contracts: true }
      )
    ).toBe(true);
    expect(
      shouldIgnoreWatchPath(
        '/repo/out/contracts/api.d.ts',
        functionsDir,
        outputFile,
        { contracts: true }
      )
    ).toBe(true);
    expect(
      shouldIgnoreWatchPath('/repo/out/contracts', functionsDir, outputFile, {
        contracts: true,
      })
    ).toBe(false);
    expect(
      shouldIgnoreWatchPath(
        '/repo/out/contracts/foo.ts',
        functionsDir,
        outputFile,
        { contracts: true }
      )
    ).toBe(false);
    expect(
      shouldIgnoreWatchPath(
        '/repo/out/contracts/nested/bar.tsx',
        functionsDir,
        outputFile,
        { contracts: true }
      )
    ).toBe(false);
    expect(
      shouldIgnoreWatchPath(
        '/repo/convex/myFunctions.ts',
        functionsDir,
        outputFile
      )
    ).toBe(false);
  });

  test('watcher entry stays off the backend-core command graph', async () => {
    // `kitcn dev` keeps this child alive for the whole session. Importing
    // backend-core pulls execa, the analyzer and the prompt stack in with it.
    const source = await readFile(
      new URL('./watcher.ts', import.meta.url),
      'utf8'
    );

    expect(source).not.toContain("from './backend-core");
  });

  test('runWatcherCodegen uses full codegen flow for concave backend', async () => {
    const generateMetaStub = mock(async () => {});
    const execaStub = mock(async () => ({
      exitCode: 0,
      stderr: '',
      stdout: '',
    }));
    const loadCliConfigStub = mock(() => ({
      backend: 'concave' as const,
      codegen: {
        args: ['--typecheck'],
        debug: false,
        scope: 'all' as const,
        trimSegments: ['plugins'],
      },
    }));

    await runWatcherCodegen(
      {
        backendArg: 'concave',
        configPath: 'custom.json',
        debug: true,
        scope: 'orm',
        sharedDir: 'out',
        trimSegments: ['plugins', 'generated'],
      },
      {
        execa: execaStub as never,
        generateMeta: generateMetaStub as never,
        loadCliConfig: loadCliConfigStub as never,
        resolveConfiguredBackendFn: (() => 'concave') as never,
      }
    );

    expect(loadCliConfigStub).toHaveBeenCalledWith('custom.json');
    expect(generateMetaStub).not.toHaveBeenCalled();
    expect(execaStub).toHaveBeenCalledWith(
      'bun',
      [
        expect.stringMatching(CLI_TS_RE),
        'codegen',
        '--backend',
        'concave',
        '--scope',
        'orm',
        '--api',
        'out',
        '--config',
        'custom.json',
        '--debug',
      ],
      expect.objectContaining({
        cwd: process.cwd(),
        reject: false,
        stdio: 'pipe',
      })
    );
  });

  test('runWatcherCodegen keeps generateMeta-only flow for convex backend', async () => {
    const generateMetaStub = mock(async () => {});
    const execaStub = mock(async () => ({
      exitCode: 0,
      stderr: '',
      stdout: '',
    }));
    const loadCliConfigStub = mock(() => ({
      backend: 'convex' as const,
      codegen: {
        args: [],
        debug: false,
        scope: 'all' as const,
        trimSegments: ['plugins'],
      },
    }));

    await runWatcherCodegen(
      {
        backendArg: 'convex',
        debug: true,
        scope: 'orm',
        sharedDir: 'out',
        trimSegments: ['plugins', 'generated'],
      },
      {
        execa: execaStub as never,
        generateMeta: generateMetaStub as never,
        loadCliConfig: loadCliConfigStub as never,
        resolveConfiguredBackendFn: (() => 'convex') as never,
      }
    );

    expect(generateMetaStub).toHaveBeenCalledWith('out', {
      debug: true,
      scope: 'orm',
      silent: true,
      trimSegments: ['plugins', 'generated'],
    });
    expect(execaStub).not.toHaveBeenCalled();
  });

  test('runWatcherCodegen loads convex/.env for convex parse-time env', async () => {
    const dir = await mkdtemp(
      path.join(tmpdir(), 'kitcn-watcher-convex-local-env-')
    );
    const oldCwd = process.cwd();
    const originalSecret = process.env.MY_SECRET;

    await mkdir(path.join(dir, 'convex', 'functions'), {
      recursive: true,
    });
    await writeFile(
      path.join(dir, 'convex.json'),
      JSON.stringify({ functions: 'convex/functions' })
    );
    await writeFile(
      path.join(dir, 'convex', '.env'),
      'MY_SECRET=watcher-env\n'
    );

    const generateMetaStub = mock(async () => {
      expect(process.env.MY_SECRET).toBe('watcher-env');
    });
    const execaStub = mock(async () => ({
      exitCode: 0,
      stderr: '',
      stdout: '',
    }));
    const loadCliConfigStub = mock(() => ({
      backend: 'convex' as const,
      codegen: {
        args: [],
        debug: false,
        scope: 'all' as const,
      },
    }));

    process.chdir(dir);
    try {
      await runWatcherCodegen(
        {
          backendArg: 'convex',
          debug: false,
          scope: 'all',
        },
        {
          execa: execaStub as never,
          generateMeta: generateMetaStub as never,
          loadCliConfig: loadCliConfigStub as never,
          resolveConfiguredBackendFn: (() => 'convex') as never,
        }
      );

      expect(generateMetaStub).toHaveBeenCalled();
      expect(process.env.MY_SECRET).toBe(originalSecret);
      expect(execaStub).not.toHaveBeenCalled();
    } finally {
      process.chdir(oldCwd);
      if (originalSecret === undefined) {
        process.env.MY_SECRET = undefined;
      } else {
        process.env.MY_SECRET = originalSecret;
      }
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('startWatcher uses watcher codegen flow when backend env is concave', async () => {
    const previousBackend = process.env.KITCN_BACKEND;
    process.env.KITCN_BACKEND = 'concave';

    const generateMetaStub = mock(async () => {});
    const runWatcherCodegenStub = mock(async () => {});
    const handlers: Record<string, (...args: unknown[]) => void> = {};
    const watcher = {
      on(event: string, cb: (...args: unknown[]) => void) {
        handlers[event] = cb;
        return watcher;
      },
    };

    try {
      await startWatcher({
        debounceMs: 10,
        watch: () => watcher,
        generateMeta: generateMetaStub as never,
        getConvexConfig: (() => ({
          functionsDir: '/repo/convex',
          outputFile: '/repo/out/api.ts',
        })) as never,
        runWatcherCodegen: runWatcherCodegenStub as never,
      });

      handlers.change?.();
      await new Promise((resolve) => setTimeout(resolve, 25));

      expect(runWatcherCodegenStub).toHaveBeenCalledWith({
        backendArg: 'concave',
        configPath: undefined,
        debug: false,
        scope: 'all',
        sharedDir: undefined,
        trimSegments: undefined,
      });
      expect(generateMetaStub).not.toHaveBeenCalled();
    } finally {
      process.env.KITCN_BACKEND = previousBackend;
    }
  });

  test('startWatcher debounces add/change/unlink events and calls generateMeta', async () => {
    const calls: unknown[][] = [];
    const generateMetaStub = async (...args: unknown[]) => {
      calls.push(args);
    };

    let watchedPatterns: string[] | null = null;
    let watchedOptions: {
      ignoreInitial: boolean;
      ignored: (watchedPath: string) => boolean;
    } | null = null;
    const handlers: Record<string, (...args: unknown[]) => void> = {};

    const watcher = {
      on(event: string, cb: (...args: unknown[]) => void) {
        handlers[event] = cb;
        return watcher;
      },
    };

    const watchStub = (
      patterns: string[],
      options: { ignoreInitial: boolean; ignored: string[] }
    ) => {
      watchedPatterns = patterns;
      watchedOptions = options;
      return watcher;
    };

    const getConvexConfigStub = (sharedDir?: string) => {
      expect(sharedDir).toBe('out');
      return { functionsDir: '/repo/convex', outputFile: '/repo/out/api.ts' };
    };

    await startWatcher({
      sharedDir: 'out',
      debug: true,
      scope: 'orm',
      trimSegments: ['plugins'],
      debounceMs: 10,
      watch: watchStub,
      generateMeta: generateMetaStub as typeof generateMetaStub,
      getConvexConfig: getConvexConfigStub as typeof getConvexConfigStub,
    });

    if (!watchedOptions || !watchedPatterns) {
      throw new Error('Expected watcher to be configured');
    }

    expect(watchedOptions.ignoreInitial).toBe(true);
    expect(watchedPatterns).toEqual(getWatchRoots('/repo/convex'));
    expect(watchedOptions.ignored('/repo/convex/generated/auth.ts')).toBe(true);
    expect(watchedOptions.ignored('/repo/convex/myFunctions.ts')).toBe(false);
    expect(typeof handlers.add).toBe('function');
    expect(typeof handlers.change).toBe('function');
    expect(typeof handlers.unlink).toBe('function');

    handlers.add();
    handlers.change();
    handlers.unlink();
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(calls).toEqual([
      [
        'out',
        {
          debug: true,
          silent: true,
          scope: 'orm',
          trimSegments: ['plugins'],
        },
      ],
    ]);
  });

  test('startWatcher queues a rerun when changes land during codegen', async () => {
    const calls: unknown[][] = [];
    const pendingRuns: Array<() => void> = [];
    const generateMetaStub = (...args: unknown[]) => {
      calls.push(args);
      return new Promise<void>((resolve) => {
        pendingRuns.push(resolve);
      });
    };

    const handlers: Record<string, (...args: unknown[]) => void> = {};
    const watcher = {
      on(event: string, cb: (...args: unknown[]) => void) {
        handlers[event] = cb;
        return watcher;
      },
    };

    await startWatcher({
      sharedDir: 'out',
      debounceMs: 10,
      watch: () => watcher,
      generateMeta: generateMetaStub as typeof generateMetaStub,
      getConvexConfig: (() => ({
        functionsDir: '/repo/convex',
        outputFile: '/repo/out/api.ts',
      })) as () => { functionsDir: string; outputFile: string },
    });

    handlers.add?.();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(calls).toHaveLength(1);

    handlers.change?.();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(calls).toHaveLength(1);

    const finishCurrentRun = pendingRuns.shift();
    if (!finishCurrentRun) {
      throw new Error('Expected generateMeta to start');
    }
    finishCurrentRun();
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(calls).toEqual([
      ['out', { debug: false, silent: true, scope: 'all' }],
      ['out', { debug: false, silent: true, scope: 'all' }],
    ]);
  });

  test('startWatcher logs a concise success line after change-triggered codegen', async () => {
    const infoMessages: string[] = [];
    const originalInfo = console.info;
    console.info = (...args: unknown[]) => {
      infoMessages.push(args.join(' '));
    };

    const generateMetaStub = async () => {};
    const handlers: Record<string, (...args: unknown[]) => void> = {};
    const watcher = {
      on(event: string, cb: (...args: unknown[]) => void) {
        handlers[event] = cb;
        return watcher;
      },
    };

    try {
      await startWatcher({
        sharedDir: 'out',
        debounceMs: 10,
        watch: () => watcher,
        generateMeta: generateMetaStub as typeof generateMetaStub,
        getConvexConfig: (() => ({
          functionsDir: '/repo/convex',
          outputFile: '/repo/out/api.ts',
        })) as () => { functionsDir: string; outputFile: string },
      });

      handlers.change?.();
      await new Promise((resolve) => setTimeout(resolve, 25));

      expect(
        infoMessages.some((line) => line.includes('Convex api updated'))
      ).toBe(true);
    } finally {
      console.info = originalInfo;
    }
  });

  test('startWatcher uses KITCN_CODEGEN_* fallbacks when options are missing', async () => {
    const prevOutputDir = process.env.KITCN_API_OUTPUT_DIR;
    const prevDebug = process.env.KITCN_DEBUG;
    const prevCodegenScope = process.env.KITCN_CODEGEN_SCOPE;
    const prevTrimSegments = process.env.KITCN_CODEGEN_TRIM_SEGMENTS;

    process.env.KITCN_API_OUTPUT_DIR = 'env-out';
    process.env.KITCN_DEBUG = '1';
    process.env.KITCN_CODEGEN_SCOPE = 'orm';
    process.env.KITCN_CODEGEN_TRIM_SEGMENTS = 'plugins,generated,plugins';

    const calls: unknown[][] = [];
    const generateMetaStub = async (...args: unknown[]) => {
      calls.push(args);
    };
    const handlers: Record<string, (...args: unknown[]) => void> = {};
    const watcher = {
      on(event: string, cb: (...args: unknown[]) => void) {
        handlers[event] = cb;
        return watcher;
      },
    };

    try {
      await startWatcher({
        debounceMs: 10,
        watch: () => watcher,
        generateMeta: generateMetaStub as typeof generateMetaStub,
        getConvexConfig: (() => ({
          functionsDir: '/repo/convex',
          outputFile: '/repo/out/api.ts',
        })) as () => { functionsDir: string; outputFile: string },
      });

      handlers.add?.();
      await new Promise((resolve) => setTimeout(resolve, 25));

      expect(calls).toEqual([
        [
          'env-out',
          {
            debug: true,
            silent: true,
            scope: 'orm',
            trimSegments: ['plugins', 'generated'],
          },
        ],
      ]);
    } finally {
      process.env.KITCN_API_OUTPUT_DIR = prevOutputDir;
      process.env.KITCN_DEBUG = prevDebug;
      process.env.KITCN_CODEGEN_SCOPE = prevCodegenScope;
      process.env.KITCN_CODEGEN_TRIM_SEGMENTS = prevTrimSegments;
    }
  });

  test('startWatcher reacts to a real file change with chokidar v5', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'kitcn-watcher-'));
    const functionsDir = path.join(tempDir, 'convex');
    const sharedDir = path.join(functionsDir, 'shared');
    const outputFile = path.join(sharedDir, 'api.ts');
    const sourceFile = path.join(functionsDir, 'myFunctions.ts');

    await mkdir(sharedDir, { recursive: true });
    await writeFile(outputFile, '// generated\n');
    await writeFile(sourceFile, 'export const value = 1;\n');

    const calls: unknown[][] = [];
    let resolveCall: (() => void) | null = null;
    const called = new Promise<void>((resolve) => {
      resolveCall = resolve;
    });

    const watcher = await startWatcher({
      debounceMs: 20,
      generateMeta: (async (...args: unknown[]) => {
        calls.push(args);
        resolveCall?.();
      }) as typeof import('./codegen').generateMeta,
      getConvexConfig: (() => ({
        functionsDir,
        outputFile,
      })) as () => { functionsDir: string; outputFile: string },
    });

    try {
      await Promise.race([
        new Promise<void>((resolve) => {
          watcher.on('ready', () => resolve());
        }),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('watcher was not ready')), 2000)
        ),
      ]);
      await new Promise((resolve) => setTimeout(resolve, 100));
      await writeFile(sourceFile, 'export const value = 2;\n');

      await Promise.race([
        called,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('watcher did not react')), 2000)
        ),
      ]);

      expect(calls).toEqual([
        [undefined, { debug: false, silent: true, scope: 'all' }],
      ]);
    } finally {
      await watcher.close?.();
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});
