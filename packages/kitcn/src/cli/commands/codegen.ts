import path from 'node:path';
import {
  parseArgs,
  type RunDeps,
  resolveCodegenTrimSegments,
  resolveConfiguredBackend,
  resolveRunDeps,
  runConfiguredCodegen,
  runConfiguredCodegenDetailed,
  withLocalCodegenEnv,
} from '../backend-core.js';
import {
  type CodegenScope,
  type GenerateMetaResult,
  generateMetaDetailed,
  getConvexConfig,
} from '../codegen.js';
import {
  type EmitContractsResult,
  emitApiContracts,
} from '../contracts/emit.js';
import {
  emitTableIds,
  isStaticDataModelFile,
  type TableIdsEmitResult,
} from '../contracts/table-ids.js';
import {
  type ApiDtsModulesResult,
  type OfflineBundleResult,
  verifyConvexApiDtsModules,
  verifyConvexBundleOffline,
} from '../offline-verify.js';
import { logger } from '../utils/logger.js';

const HELP_FLAGS = new Set(['--help', '-h']);

export const CODEGEN_HELP_TEXT = `Usage: kitcn codegen [options]

Options:
  --api <dir>       Output directory (default from config)
  --scope <mode>    Generation scope: all | auth | orm
  --config <path>   Config path override
  --env-file <path> Select an existing Convex deployment
  --contracts       Emit or verify domain-sharded .d.ts API contracts
  --table-ids       Emit or verify lightweight tableIds.d.ts
  --offline         Run locally without invoking the Convex/Concave backend
  --check           Verify generated outputs without mutating files
  --json            Machine-readable JSON output
  --silent          Suppress non-error output
  --debug           Show detailed output`;

export type CodegenCommandArgs = {
  readonly check: boolean;
  readonly contracts: boolean;
  readonly json: boolean;
  readonly offline: boolean;
  readonly passthroughArgs: string[];
  readonly silent: boolean;
  readonly tableIds: boolean;
};

export function parseCodegenCommandArgs(args: string[]): CodegenCommandArgs {
  let check = false;
  let contracts = false;
  let json = false;
  let offline = false;
  let silent = false;
  let tableIds = false;
  const passthroughArgs: string[] = [];

  for (const arg of args) {
    if (arg === '--check') {
      check = true;
      continue;
    }
    if (arg === '--contracts') {
      contracts = true;
      continue;
    }
    if (arg === '--table-ids') {
      tableIds = true;
      continue;
    }
    if (arg === '--offline') {
      offline = true;
      continue;
    }
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--silent') {
      silent = true;
      continue;
    }
    passthroughArgs.push(arg);
  }

  return {
    check,
    contracts,
    json,
    offline,
    passthroughArgs,
    silent,
    tableIds,
  };
}

type CodegenCheckReport = {
  readonly apiDts: ApiDtsModulesResult | null;
  readonly backend: string;
  readonly bundle: OfflineBundleResult | null;
  readonly contracts: EmitContractsResult | null;
  readonly exitCode: 0 | 1 | 2;
  readonly meta: {
    readonly cannotCheck: boolean;
    readonly drift: {
      readonly missing: readonly string[];
      readonly modified: readonly string[];
      readonly stale: readonly string[];
    };
    readonly error: string | null;
    readonly functionCount: number;
    readonly moduleCount: number;
    readonly ok: boolean;
  };
  readonly mode: 'check';
  readonly offline: boolean;
  readonly ok: boolean;
  readonly scope: CodegenScope;
  readonly sharedDir: string;
  readonly tableIds: TableIdsEmitResult | null;
};

function formatCodegenErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message.length > 0
      ? error.message
      : error.name || 'Unknown error';
  }
  if (typeof error === 'string') {
    return error.length > 0 ? error : 'Unknown error';
  }
  try {
    const serialized = JSON.stringify(error);
    if (serialized && serialized !== '{}') {
      return serialized;
    }
  } catch {
    // Fall back to String(error).
  }
  return String(error) || 'Unknown error';
}

export function emitCodegenJsonError(
  argv: readonly string[],
  error: unknown,
  overrides?: {
    readonly backend?: string;
    readonly exitCode?: 1 | 2;
    readonly mode?: 'check' | 'write';
    readonly offline?: boolean;
    readonly scope?: CodegenScope;
    readonly sharedDir?: string;
  }
): 1 | 2 {
  const mode =
    overrides?.mode ?? (argv.includes('--check') ? 'check' : 'write');
  const offline =
    overrides?.offline ?? (mode === 'check' || argv.includes('--offline'));
  const exitCode: 1 | 2 = overrides?.exitCode ?? 1;
  console.info(
    JSON.stringify({
      ok: false,
      exitCode,
      mode,
      offline,
      ...(overrides?.backend !== undefined
        ? { backend: overrides.backend }
        : {}),
      ...(overrides?.scope !== undefined ? { scope: overrides.scope } : {}),
      ...(overrides?.sharedDir !== undefined
        ? { sharedDir: overrides.sharedDir }
        : {}),
      error: formatCodegenErrorMessage(error),
    })
  );
  return exitCode;
}

function formatCheckHumanOutput(report: CodegenCheckReport): string[] {
  const lines: string[] = [];

  if (!report.meta.ok) {
    if (report.meta.error) {
      lines.push(`meta: ${report.meta.error}`);
    } else {
      for (const file of report.meta.drift.missing) {
        lines.push(`meta missing: ${file}`);
      }
      for (const file of report.meta.drift.modified) {
        lines.push(`meta modified: ${file}`);
      }
      for (const file of report.meta.drift.stale) {
        lines.push(`meta stale: ${file}`);
      }
    }
  }

  if (report.apiDts && !report.apiDts.ok) {
    if (report.apiDts.error) {
      lines.push(`_generated/api.d.ts: ${report.apiDts.error}`);
    }
    for (const mod of report.apiDts.missing) {
      lines.push(`_generated/api.d.ts missing module: ${mod}`);
    }
    for (const mod of report.apiDts.stale) {
      lines.push(`_generated/api.d.ts stale module: ${mod}`);
    }
    for (const problem of report.apiDts.importProblems) {
      lines.push(`_generated/api.d.ts import: ${problem}`);
    }
  }

  if (report.bundle && !report.bundle.ok) {
    if (report.bundle.error) {
      lines.push(`bundle: ${report.bundle.error}`);
    }
    for (const err of report.bundle.errors) {
      const loc =
        err.file !== null
          ? `${err.file}${err.line !== null ? `:${String(err.line)}` : ''}`
          : err.bundle;
      lines.push(`bundle [${err.kind}] ${loc}: ${err.message}`);
    }
  }

  if (report.tableIds && !report.tableIds.ok) {
    lines.push(`tableIds: ${report.tableIds.error ?? report.tableIds.status}`);
  }

  if (report.contracts && !report.contracts.ok) {
    lines.push(`contracts: ${report.contracts.error ?? 'drift detected'}`);
  }

  return lines;
}

async function runCodegenCheck(params: {
  readonly backend: 'convex' | 'concave';
  readonly contracts: boolean;
  readonly debug: boolean;
  readonly json: boolean;
  readonly libDir: string;
  readonly offline: boolean;
  readonly scope: CodegenScope;
  readonly sharedDir: string;
  readonly silent: boolean;
  readonly tableIds: boolean;
  readonly trimSegments: string[];
}): Promise<number> {
  const root = process.cwd();
  const { functionsDir } = getConvexConfig(params.sharedDir);
  const dataModelPath = path.join(functionsDir, '_generated', 'dataModel.d.ts');
  const hasStaticDataModel = isStaticDataModelFile(dataModelPath);

  const metaOutcome = await withLocalCodegenEnv(
    params.sharedDir,
    params.backend,
    async (): Promise<
      | { detail: GenerateMetaResult; error: null }
      | { detail: null; error: string }
    > => {
      try {
        const detail = await generateMetaDetailed(params.sharedDir, {
          check: true,
          debug: params.debug,
          scope: params.scope,
          silent: true,
          trimSegments: params.trimSegments,
        });
        return { detail, error: null };
      } catch (error) {
        return {
          detail: null,
          error: formatCodegenErrorMessage(error),
        };
      }
    }
  );
  const metaDetail = metaOutcome.detail;
  const metaError = metaOutcome.error;

  const metaDrift = metaDetail?.drift ?? {
    missing: [],
    modified: [],
    stale: [],
  };
  const metaHasDrift =
    metaDrift.missing.length > 0 ||
    metaDrift.modified.length > 0 ||
    metaDrift.stale.length > 0;
  const metaCannotCheck = metaError !== null;
  const metaOk = !metaCannotCheck && !metaHasDrift;

  let apiDts: ApiDtsModulesResult | null = null;
  let bundle: OfflineBundleResult | null = null;
  let tableIdsResult: TableIdsEmitResult | null = null;
  let contractsResult: EmitContractsResult | null = null;

  if (params.scope === 'all') {
    bundle = await verifyConvexBundleOffline({
      root,
      dir: functionsDir,
    });
    apiDts = verifyConvexApiDtsModules({
      root,
      functionsDir,
      requiredModules: metaDetail?.procedureModules,
    });

    if (params.tableIds || (params.contracts && hasStaticDataModel)) {
      tableIdsResult = emitTableIds({
        root,
        functionsDir,
        sharedDir: params.sharedDir,
        check: true,
      });
    }

    if (params.contracts) {
      contractsResult = emitApiContracts({
        root,
        functionsDir,
        sharedDir: params.sharedDir,
        libDir: params.libDir,
        check: true,
        rewriteTableIds: params.tableIds || hasStaticDataModel,
      });
    }
  }

  const bundleFailedDefinitively = Boolean(
    bundle && !bundle.ok && !bundle.cannotCheck
  );
  const cannotCheck =
    metaCannotCheck ||
    Boolean(apiDts?.cannotCheck) ||
    Boolean(bundle?.cannotCheck) ||
    tableIdsResult?.exitCode === 2 ||
    contractsResult?.exitCode === 2;
  const hasDriftOrViolation =
    metaHasDrift ||
    Boolean(apiDts && !apiDts.ok && !apiDts.cannotCheck) ||
    bundleFailedDefinitively ||
    tableIdsResult?.exitCode === 1 ||
    contractsResult?.exitCode === 1;

  const exitCode: 0 | 1 | 2 =
    cannotCheck && !bundleFailedDefinitively ? 2 : hasDriftOrViolation ? 1 : 0;

  const report: CodegenCheckReport = {
    ok: exitCode === 0,
    exitCode,
    mode: 'check',
    offline: true,
    backend: params.backend,
    scope: params.scope,
    sharedDir: params.sharedDir,
    meta: {
      ok: metaOk,
      cannotCheck: metaCannotCheck,
      drift: metaDrift,
      moduleCount: metaDetail?.moduleCount ?? 0,
      functionCount: metaDetail?.functionCount ?? 0,
      error: metaError,
    },
    apiDts,
    bundle,
    tableIds: tableIdsResult,
    contracts: contractsResult,
  };

  if (params.json) {
    console.info(JSON.stringify(report));
  } else if (!params.silent) {
    if (report.bundle && report.bundle.warnings.length > 0) {
      for (const warning of report.bundle.warnings) {
        const loc =
          warning.file !== null
            ? `${warning.file}${warning.line !== null ? `:${String(warning.line)}` : ''}`
            : warning.bundle;
        logger.warn(`bundle warning ${loc}: ${warning.message}`);
      }
    }
    if (report.ok) {
      const parts = [
        `${String(report.meta.moduleCount)} modules`,
        `${String(report.meta.functionCount)} functions`,
      ];
      if (report.bundle) {
        parts.push(
          `${String(report.bundle.isolateEntries + report.bundle.nodeEntries)} bundled entries`
        );
      }
      if (report.tableIds) {
        parts.push(`${String(report.tableIds.tableCount)} table IDs`);
      }
      if (report.contracts) {
        parts.push(`${String(report.contracts.totalFiles)} contract files`);
      }
      logger.success(`Codegen check passed (${parts.join(', ')}).`);
    } else {
      for (const line of formatCheckHumanOutput(report)) {
        logger.error(line);
      }
    }
  }

  return exitCode;
}

async function runCodegenOfflineWrite(params: {
  readonly backend: 'convex' | 'concave';
  readonly contracts: boolean;
  readonly customGenerateMeta?: RunDeps['generateMeta'];
  readonly debug: boolean;
  readonly json: boolean;
  readonly libDir: string;
  readonly scope: CodegenScope;
  readonly sharedDir: string;
  readonly silent: boolean;
  readonly tableIds: boolean;
  readonly trimSegments: string[];
}): Promise<number> {
  const root = process.cwd();
  const { functionsDir } = getConvexConfig(params.sharedDir);
  const silentMeta = params.silent || params.json;

  const metaResult = await withLocalCodegenEnv(
    params.sharedDir,
    params.backend,
    async (): Promise<GenerateMetaResult | null> => {
      if (params.customGenerateMeta) {
        await params.customGenerateMeta(params.sharedDir, {
          debug: params.debug,
          ...(silentMeta ? { silent: true } : {}),
          scope: params.scope,
          trimSegments: params.trimSegments,
        });
        return null;
      }
      return generateMetaDetailed(params.sharedDir, {
        debug: params.debug,
        scope: params.scope,
        silent: silentMeta,
        trimSegments: params.trimSegments,
      });
    }
  );

  const dataModelPath = path.join(functionsDir, '_generated', 'dataModel.d.ts');
  const hasStaticDataModel = isStaticDataModelFile(dataModelPath);
  let tableIdsResult: TableIdsEmitResult | null = null;
  let contractsResult: EmitContractsResult | null = null;

  if (params.scope === 'all') {
    if (params.tableIds || (params.contracts && hasStaticDataModel)) {
      tableIdsResult = emitTableIds({
        root,
        functionsDir,
        sharedDir: params.sharedDir,
      });
      if (!tableIdsResult.ok) {
        if (params.json) {
          console.info(
            JSON.stringify({
              ok: false,
              exitCode: tableIdsResult.exitCode,
              mode: 'write',
              offline: true,
              backend: params.backend,
              scope: params.scope,
              sharedDir: params.sharedDir,
              tableIds: tableIdsResult,
              contracts: null,
              error: tableIdsResult.error,
            })
          );
        } else {
          logger.error(tableIdsResult.error ?? 'Failed to emit tableIds.d.ts');
        }
        return tableIdsResult.exitCode;
      }
    }

    if (params.contracts) {
      contractsResult = emitApiContracts({
        root,
        functionsDir,
        sharedDir: params.sharedDir,
        libDir: params.libDir,
        rewriteTableIds: params.tableIds || hasStaticDataModel,
      });
      if (!contractsResult.ok) {
        if (params.json) {
          console.info(
            JSON.stringify({
              ok: false,
              exitCode: contractsResult.exitCode,
              mode: 'write',
              offline: true,
              backend: params.backend,
              scope: params.scope,
              sharedDir: params.sharedDir,
              tableIds: tableIdsResult,
              contracts: contractsResult,
              error: contractsResult.error,
            })
          );
        } else {
          logger.error(contractsResult.error ?? 'Failed to emit API contracts');
        }
        return contractsResult.exitCode;
      }
    }
  }

  if (params.json) {
    console.info(
      JSON.stringify({
        ok: true,
        exitCode: 0,
        mode: 'write',
        offline: true,
        backend: params.backend,
        scope: params.scope,
        sharedDir: params.sharedDir,
        meta: metaResult
          ? {
              moduleCount: metaResult.moduleCount,
              functionCount: metaResult.functionCount,
            }
          : null,
        tableIds: tableIdsResult,
        contracts: contractsResult,
        error: null,
      })
    );
  } else if (!params.silent) {
    if (tableIdsResult && params.debug) {
      logger.success(
        `Generated ${tableIdsResult.outPath} (${String(tableIdsResult.tableCount)} tables)`
      );
    }
    if (contractsResult) {
      logger.success(
        `API contracts ready (${String(contractsResult.totalFiles)} files, ${String(contractsResult.written)} written, ${String(contractsResult.pruned.length)} pruned)`
      );
    }
  }

  return 0;
}

export const handleCodegenCommand = async (
  argv: string[],
  deps: Partial<RunDeps> = {}
) => {
  if (argv.some((arg) => HELP_FLAGS.has(arg))) {
    logger.write(CODEGEN_HELP_TEXT);
    return 0;
  }

  const jsonRequested = argv.includes('--json');
  let resolvedBackend: string | undefined;
  let resolvedScope: CodegenScope | undefined;
  let resolvedSharedDir: string | undefined;

  try {
    const parsed = parseArgs(argv);
    const codegenArgs = parseCodegenCommandArgs(parsed.restArgs);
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
    const effectiveScope: CodegenScope = scope ?? 'all';
    const debug = parsed.debug || config.codegen.debug;
    const backend = resolveConfiguredBackend({
      backendArg: parsed.backend,
      config,
    });
    resolvedBackend = backend;
    resolvedScope = effectiveScope;
    resolvedSharedDir = sharedDir;

    const contracts =
      codegenArgs.contracts || config.codegen.contracts === true;
    const tableIds = codegenArgs.tableIds || config.codegen.tableIds === true;

    if (
      (codegenArgs.contracts || codegenArgs.tableIds) &&
      effectiveScope !== 'all'
    ) {
      throw new Error('--contracts and --table-ids require --scope all.');
    }

    if (
      (codegenArgs.check || codegenArgs.offline) &&
      codegenArgs.passthroughArgs.length > 0
    ) {
      throw new Error(
        `Unsupported flag(s) for offline/check codegen: ${codegenArgs.passthroughArgs.join(', ')}.`
      );
    }

    const trimSegments = resolveCodegenTrimSegments(config);

    if (codegenArgs.check) {
      return await runCodegenCheck({
        backend,
        contracts,
        debug,
        json: codegenArgs.json,
        libDir: config.paths.lib,
        offline: true,
        scope: effectiveScope,
        sharedDir,
        silent: codegenArgs.silent,
        tableIds,
        trimSegments,
      });
    }

    if (codegenArgs.offline) {
      return await runCodegenOfflineWrite({
        backend,
        contracts,
        customGenerateMeta: deps.generateMeta,
        debug,
        json: codegenArgs.json,
        libDir: config.paths.lib,
        scope: effectiveScope,
        sharedDir,
        silent: codegenArgs.silent,
        tableIds,
        trimSegments,
      });
    }

    const configured = scope
      ? {
          ...config,
          codegen: {
            ...config.codegen,
            scope,
          },
        }
      : config;

    if (codegenArgs.json) {
      const detailed = await runConfiguredCodegenDetailed({
        config: configured,
        sharedDir,
        debug,
        silent: true,
        contracts,
        tableIds,
        generateMetaFn,
        execaFn,
        syncEnvFn,
        realConvexPath,
        realConcavePath,
        additionalConvexArgs: codegenArgs.passthroughArgs,
        backend,
      });
      console.info(
        JSON.stringify({
          ok: detailed.exitCode === 0,
          exitCode: detailed.exitCode,
          mode: 'write',
          offline: false,
          backend,
          scope: effectiveScope,
          sharedDir,
          tableIds: detailed.tableIds ?? null,
          contracts: detailed.contracts ?? null,
          error:
            detailed.exitCode === 0 ? null : detailed.stderr.trim() || null,
        })
      );
      return detailed.exitCode;
    }

    return await runConfiguredCodegen({
      config: configured,
      sharedDir,
      debug,
      silent: codegenArgs.silent,
      contracts,
      tableIds,
      generateMetaFn,
      execaFn,
      syncEnvFn,
      realConvexPath,
      realConcavePath,
      additionalConvexArgs: codegenArgs.passthroughArgs,
      backend,
    });
  } catch (error) {
    if (jsonRequested) {
      return emitCodegenJsonError(argv, error, {
        backend: resolvedBackend,
        scope: resolvedScope,
        sharedDir: resolvedSharedDir,
      });
    }
    throw error;
  }
};
