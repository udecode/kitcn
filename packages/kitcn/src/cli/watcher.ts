import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { execa } from 'execa';
import { PARSE_SNAPSHOT_SUFFIX } from '../shared/meta-utils.js';
import { generateMeta, getConvexConfig } from './codegen.js';
import {
  type CliBackend,
  loadCliConfig,
  resolveConfiguredBackend,
} from './config.js';
import { withLocalCodegenEnv } from './local-env.js';
import { logger } from './utils/logger.js';

type WatcherLike = {
  on: (event: string, cb: (...args: unknown[]) => void) => WatcherLike;
  close?: () => Promise<void> | void;
};

type WatchOptions = {
  ignoreInitial: boolean;
  ignored: (watchedPath: string) => boolean;
};

type WatcherCodegenParams = {
  backendArg?: CliBackend;
  configPath?: string;
  debug: boolean;
  scope: 'all' | 'auth' | 'orm';
  sharedDir?: string;
  trimSegments?: string[];
};

type WatcherCodegenDeps = {
  execa?: typeof execa;
  generateMeta?: typeof generateMeta;
  loadCliConfig?: typeof loadCliConfig;
  resolveConfiguredBackendFn?: typeof resolveConfiguredBackend;
};

function getConvexRoot(functionsDir: string): string {
  const projectDir = path.resolve(process.cwd());
  const relativeFunctionsDir = path.relative(projectDir, functionsDir);
  const isNestedProjectPath =
    relativeFunctionsDir.includes(path.sep) &&
    relativeFunctionsDir !== '..' &&
    !relativeFunctionsDir.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relativeFunctionsDir);

  return isNestedProjectPath ? path.dirname(functionsDir) : functionsDir;
}

export function getWatchRoots(functionsDir: string): string[] {
  // Watch the real roots. chokidar v5 dropped glob support.
  //
  // Codegen jiti-imports every module under the functions dir, so an edit under
  // a directory those modules import from changes emitted meta just as much as
  // an edit to a function file. Convex modules import their builders from
  // `lib/`, their contracts from `shared/` and their routes from `routers/`,
  // all siblings of the functions dir inside the Convex root.
  //
  // Deriving them from the Convex root rather than the functions dir's parent
  // name keeps them correct for any configured `convex.json` functions path.
  // When the functions dir *is* the Convex root the siblings live inside it, so
  // the containment filter collapses them back to a single root instead of
  // watching unrelated project-root directories.
  //
  // Roots that do not exist yet are kept on purpose: chokidar v5 picks them up
  // when they are created.
  const functions = path.resolve(functionsDir);
  const convexRoot = getConvexRoot(functions);
  const roots = [
    functions,
    path.join(convexRoot, 'routers'),
    path.join(convexRoot, 'lib'),
    path.join(convexRoot, 'shared'),
  ];

  return roots.filter(
    (root, index) =>
      roots.indexOf(root) === index &&
      !roots.some((other) => root.startsWith(`${other}${path.sep}`))
  );
}

function parseWatcherBackendEnv(
  value: string | undefined
): CliBackend | undefined {
  if (value === 'convex' || value === 'concave') {
    return value;
  }
  return undefined;
}

function resolveWatcherCliCommand(
  currentFilename = fileURLToPath(import.meta.url)
) {
  const currentDir = path.dirname(currentFilename);
  const isTs = currentFilename.endsWith('.ts');

  return {
    cliPath: isTs
      ? path.join(currentDir, 'cli.ts')
      : path.join(currentDir, 'cli.mjs'),
    runtime: isTs ? 'bun' : 'node',
  };
}

function parseTrimSegmentsEnv(value: string | undefined): string[] | undefined {
  if (!value) {
    return undefined;
  }

  const parseFromArray = (segments: string[]) => {
    const normalized = [
      ...new Set(
        segments.map((segment) => segment.trim()).filter((segment) => segment)
      ),
    ];
    return normalized.length > 0 ? normalized : undefined;
  };

  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }

  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (
        Array.isArray(parsed) &&
        parsed.every((segment) => typeof segment === 'string')
      ) {
        return parseFromArray(parsed);
      }
    } catch {
      // Fall through to CSV parsing.
    }
  }

  return parseFromArray(trimmed.split(','));
}

export type WatchIgnoreOptions = {
  contracts?: boolean;
  tableIds?: boolean;
};

export function shouldIgnoreWatchPath(
  watchedPath: string,
  functionsDir: string,
  outputFile: string,
  options?: WatchIgnoreOptions
): boolean {
  const normalizedPath = path.resolve(watchedPath);
  const normalizedFunctionsDir = path.resolve(functionsDir);
  const normalizedOutputFile = path.resolve(outputFile);
  const sharedDir = path.dirname(normalizedOutputFile);
  const tableIdsFile = path.join(sharedDir, 'tableIds.d.ts');
  const contractsDir = path.join(sharedDir, 'contracts');
  const convexGeneratedDir = path.join(normalizedFunctionsDir, '_generated');
  const generatedDir = path.join(normalizedFunctionsDir, 'generated');
  const generatedFile = path.join(normalizedFunctionsDir, 'generated.ts');

  if (normalizedPath === normalizedOutputFile) {
    return true;
  }

  const ignoreContracts = options?.contracts === true;
  const ignoreTableIds = options?.tableIds === true || ignoreContracts;

  if (ignoreTableIds && normalizedPath === tableIdsFile) {
    return true;
  }

  // Never ignore `contractsDir` itself or hand-written `.ts`/`.tsx` modules
  // stored under `<shared>/contracts/`; only ignore generated `.d.ts` contract
  // outputs when contracts generation is enabled.
  if (
    ignoreContracts &&
    normalizedPath.startsWith(`${contractsDir}${path.sep}`) &&
    normalizedPath.endsWith('.d.ts')
  ) {
    return true;
  }

  if (normalizedPath === generatedFile) {
    return true;
  }

  if (
    normalizedPath === convexGeneratedDir ||
    normalizedPath.startsWith(`${convexGeneratedDir}${path.sep}`)
  ) {
    return true;
  }

  if (
    normalizedPath === generatedDir ||
    normalizedPath.startsWith(`${generatedDir}${path.sep}`)
  ) {
    return true;
  }

  return (
    normalizedPath.endsWith('.runtime.ts') ||
    normalizedPath.endsWith(PARSE_SNAPSHOT_SUFFIX)
  );
}

export async function runWatcherCodegen(
  params: WatcherCodegenParams,
  deps: WatcherCodegenDeps = {}
) {
  const resolveConfiguredBackendFn =
    deps.resolveConfiguredBackendFn ?? resolveConfiguredBackend;
  const generateMetaFn = deps.generateMeta ?? generateMeta;
  const loadCliConfigFn = deps.loadCliConfig ?? loadCliConfig;
  const config = loadCliConfigFn(params.configPath);
  const backend = resolveConfiguredBackendFn({
    backendArg: params.backendArg,
    config,
  });

  if (backend !== 'concave') {
    await withLocalCodegenEnv(params.sharedDir, backend, async () => {
      await generateMetaFn(params.sharedDir, {
        debug: params.debug,
        silent: true,
        scope: params.scope,
        trimSegments: params.trimSegments,
      });
    });
    return;
  }

  const { cliPath, runtime } = resolveWatcherCliCommand();
  const args = [
    cliPath,
    'codegen',
    '--backend',
    'concave',
    '--scope',
    params.scope,
  ];
  if (params.sharedDir) {
    args.push('--api', params.sharedDir);
  }
  if (params.configPath) {
    args.push('--config', params.configPath);
  }
  if (params.debug) {
    args.push('--debug');
  }

  // Only the concave path shells out, so execa stays off the watcher's
  // startup graph.
  const execaFn = deps.execa ?? (await import('execa')).execa;
  const result = await execaFn(runtime, args, {
    cwd: process.cwd(),
    reject: false,
    stdio: 'pipe',
  });
  if (result.exitCode !== 0) {
    throw new Error(
      `Watcher codegen failed with exit code ${result.exitCode}.\n${`${result.stdout ?? ''}\n${result.stderr ?? ''}`.trim()}`
    );
  }
}

export async function startWatcher(opts?: {
  backend?: CliBackend;
  configPath?: string;
  contracts?: boolean;
  sharedDir?: string;
  tableIds?: boolean;
  debug?: boolean;
  scope?: 'all' | 'auth' | 'orm';
  trimSegments?: string[];
  debounceMs?: number;
  watch?: (patterns: string[], options: WatchOptions) => WatcherLike;
  generateMeta?: typeof generateMeta;
  getConvexConfig?: typeof getConvexConfig;
  runWatcherCodegen?: typeof runWatcherCodegen;
}): Promise<WatcherLike> {
  const backendArg =
    opts?.backend ?? parseWatcherBackendEnv(process.env.KITCN_BACKEND);
  const configPath = opts?.configPath ?? process.env.KITCN_CONFIG_PATH;
  const sharedDir =
    opts?.sharedDir ?? (process.env.KITCN_API_OUTPUT_DIR || undefined);
  const debug = opts?.debug ?? process.env.KITCN_DEBUG === '1';
  const scope =
    opts?.scope ??
    (process.env.KITCN_CODEGEN_SCOPE as 'all' | 'auth' | 'orm' | undefined) ??
    'all';
  const trimSegments =
    opts?.trimSegments ??
    parseTrimSegmentsEnv(process.env.KITCN_CODEGEN_TRIM_SEGMENTS);
  const debounceMs = opts?.debounceMs ?? 100;
  const resolveConfig = opts?.getConvexConfig ?? getConvexConfig;
  const runGenerateMeta = opts?.generateMeta ?? generateMeta;
  const runWatchCodegen = opts?.runWatcherCodegen ?? runWatcherCodegen;

  let ignoreContracts = opts?.contracts;
  let ignoreTableIds = opts?.tableIds;
  if (ignoreContracts === undefined || ignoreTableIds === undefined) {
    try {
      const cliConfig = loadCliConfig(configPath);
      ignoreContracts ??= cliConfig.codegen.contracts === true;
      ignoreTableIds ??= cliConfig.codegen.tableIds === true;
    } catch {
      ignoreContracts ??= false;
      ignoreTableIds ??= false;
    }
  }
  const ignoreOptions: WatchIgnoreOptions = {
    contracts: ignoreContracts,
    tableIds: ignoreTableIds,
  };

  const { functionsDir, outputFile } = resolveConfig(sharedDir);
  const watchRoots = getWatchRoots(functionsDir);

  const watch = opts?.watch ?? (await import('chokidar')).watch;

  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let generateMetaInFlight = false;
  let generateMetaQueued = false;

  const createGenerateOptions = (): {
    debug: boolean;
    silent: boolean;
    scope: 'all' | 'auth' | 'orm';
    trimSegments?: string[];
  } => {
    const generateOptions: {
      debug: boolean;
      silent: boolean;
      scope: 'all' | 'auth' | 'orm';
      trimSegments?: string[];
    } = {
      debug,
      silent: true,
      scope,
    };

    if (trimSegments && trimSegments.length > 0) {
      generateOptions.trimSegments = trimSegments;
    }

    return generateOptions;
  };

  const runGenerateMetaSafely = async () => {
    if (generateMetaInFlight) {
      generateMetaQueued = true;
      return;
    }

    generateMetaInFlight = true;
    try {
      if (backendArg || configPath) {
        await runWatchCodegen({
          backendArg,
          configPath,
          debug,
          scope,
          sharedDir,
          trimSegments,
        });
      } else {
        await runGenerateMeta(sharedDir, createGenerateOptions());
      }
      logger.success('Convex api updated');
    } catch (error) {
      logger.error('Watch codegen error:', error);
    } finally {
      generateMetaInFlight = false;
      if (generateMetaQueued) {
        generateMetaQueued = false;
        scheduleGenerateMeta();
      }
    }
  };

  const scheduleGenerateMeta = () => {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void runGenerateMetaSafely();
    }, debounceMs);
  };

  const watcher = watch(watchRoots, {
    ignoreInitial: true,
    ignored: (watchedPath: string) =>
      shouldIgnoreWatchPath(
        watchedPath,
        functionsDir,
        outputFile,
        ignoreOptions
      ),
  })
    .on('add', scheduleGenerateMeta)
    .on('change', scheduleGenerateMeta)
    .on('unlink', scheduleGenerateMeta)
    .on('error', (err: unknown) => logger.error('Watch error:', err));

  return watcher;
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  startWatcher().catch((error) => {
    logger.error('Watch error:', error);
    process.exitCode = 1;
  });
}
