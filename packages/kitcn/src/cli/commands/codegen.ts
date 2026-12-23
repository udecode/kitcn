import {
  parseArgs,
  type RunDeps,
  resolveConfiguredBackend,
  resolveRunDeps,
  runCodegenCli,
} from '../backend-core.js';
import { logger } from '../utils/logger.js';

const HELP_FLAGS = new Set(['--help', '-h']);

export const CODEGEN_HELP_TEXT = `Usage: kitcn codegen [options]

Options:
  --api <dir>       Output directory (default from config)
  --scope <mode>    Generation scope: all | auth | orm
  --check           Check kitcn outputs without writing or running the backend
  --json            Print a single JSON file report
  --config <path>   Config path override
  --env-file <path> Select an existing Convex deployment
  --debug           Show detailed output`;

export const handleCodegenCommand = async (
  argv: string[],
  deps: Partial<RunDeps> = {}
) => {
  const parsed = parseArgs(argv);
  if (
    HELP_FLAGS.has(argv[0] ?? '') ||
    HELP_FLAGS.has(parsed.restArgs[0] ?? '')
  ) {
    logger.write(CODEGEN_HELP_TEXT);
    return 0;
  }

  const {
    execa: execaFn,
    generateMeta: generateMetaFn,
    loadCliConfig: loadCliConfigFn,
    syncEnv: syncEnvFn,
    realConvex: realConvexPath,
    realConcave: realConcavePath,
  } = resolveRunDeps(deps);
  const config = loadCliConfigFn(parsed.configPath);
  const sharedDir = parsed.sharedDir ?? config.paths.shared;
  const scope = parsed.scope ?? config.codegen.scope;
  const debug = parsed.debug || config.codegen.debug;
  const backend = resolveConfiguredBackend({
    backendArg: parsed.backend,
    config,
  });

  if (scope) {
    return runCodegenCli({
      config: {
        ...config,
        codegen: {
          ...config.codegen,
          scope,
        },
      },
      sharedDir,
      debug,
      generateMetaFn,
      execaFn,
      syncEnvFn,
      realConvexPath,
      realConcavePath,
      additionalConvexArgs: parsed.convexArgs,
      backend,
    });
  }

  return runCodegenCli({
    config,
    sharedDir,
    debug,
    generateMetaFn,
    execaFn,
    syncEnvFn,
    realConvexPath,
    realConcavePath,
    additionalConvexArgs: parsed.convexArgs,
    backend,
  });
};
