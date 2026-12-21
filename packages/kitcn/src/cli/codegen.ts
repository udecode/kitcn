import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getSchemaRelations, getSchemaTriggers } from '../orm/schema';
import { OrmSchemaOptions } from '../orm/symbols';
import {
  hasPotentialCodegenExports,
  isValidConvexFile,
} from '../shared/meta-utils';
import {
  type CheckCodegenFileCache,
  type CodegenDrift,
  type CodegenFileCache,
  createCheckCodegenFileCache,
  createCodegenFileCache,
} from './utils/codegen-file-cache.js';
import { CRPC_BUILDER_STUB_SOURCE } from './utils/crpc-builder-stub.js';
import { logger } from './utils/logger.js';
import {
  createMissingModuleResolver,
  createProjectJiti,
  getProjectServerParserShimPath,
  projectGraphCache,
  registerMissingModuleFallback,
  withSharedProjectGraph,
} from './utils/project-jiti.js';
import {
  schemaDeclaresAggregateIndexes,
  validateOrmTables,
} from './utils/schema-tables.js';

/**
 * Generate api.ts with cRPC metadata and client-facing public API refs.
 * Uses runtime imports to extract _crpcMeta from cRPC functions.
 */

type FnMeta = Record<string, unknown>;
type ModuleMeta = Record<string, FnMeta>;
type Meta = Record<string, ModuleMeta>;

/** HTTP route info from _crpcHttpRoute */
type HttpRoute = { path: string; method: string };
type HttpRoutes = Record<string, HttpRoute>;

/** Valid JS identifier pattern for object keys */
const VALID_IDENTIFIER_RE = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/;
/** Valid JS identifier start pattern */
const IDENTIFIER_START_RE = /^[a-zA-Z_$]/;

/** Pattern to strip .ts extension */
const TS_EXTENSION_RE = /\.ts$/;
/** Pattern to detect default exports in auth contract files. */
const DEFAULT_EXPORT_RE = /\bexport\s+default\b/;
const MISSING_KITCN_IMPORT_RE =
  /Cannot find (?:module|package) ['"]kitcn(?:\/[^'"]+)?['"]/;
const LEGACY_PROCEDURE_LOOKUP_START_RE =
  /\bregisterProcedureNameLookup\s*\(\s*(\{)/;
const LEGACY_PROCEDURE_FILE_RE =
  /("(?:\\.|[^"\\])*")\s*:\s*\[([\s\S]*?)\]\s*,?/g;
const LEGACY_PROCEDURE_ENTRY_RE =
  /\{\s*column:\s*(\d+)\s*,\s*line:\s*(\d+)\s*,\s*name:\s*("(?:\\.|[^"\\])*")\s*\}/g;
const RUNTIME_CALLER_RESERVED_EXPORTS = new Set(['actions', 'schedule']);
const DEFAULT_TRIM_SEGMENTS = ['plugins', 'generated'] as const;

type ApiTreeNode = {
  children: Record<string, ApiTreeNode>;
  functions: Array<{
    fnName: string;
    fnType: 'query' | 'mutation' | 'action';
    moduleName: string;
    fnMeta: FnMeta;
  }>;
};

/** CRPC metadata attached to functions at runtime */
type CRPCMeta = {
  type: 'query' | 'mutation' | 'action';
  internal?: boolean;
  auth?: 'optional' | 'required';
  [key: string]: unknown;
};

type ProcedureMeta = {
  exportName: string;
  internal: boolean;
  type: 'query' | 'mutation' | 'action';
};

type RuntimeEntryKind = 'crpc' | 'dispatch';

type ProcedureRegistryEntry = ProcedureMeta & {
  moduleName: string;
  kind: RuntimeEntryKind;
};

type ProcedureNameEntry = {
  column: number;
  line: number;
  name: string;
};

type ProcedureNameLookup = Record<string, ProcedureNameEntry[]>;

type ProjectJiti = ReturnType<typeof createProjectJiti>;

export type CodegenScope = 'all' | 'auth' | 'orm';

const CODEGEN_SCOPES = new Set<CodegenScope>(['all', 'auth', 'orm']);

function normalizeCodegenScope(scope?: string): CodegenScope {
  const normalized = scope ?? 'all';
  if (CODEGEN_SCOPES.has(normalized as CodegenScope)) {
    return normalized as CodegenScope;
  }
  throw new Error(
    `Invalid codegen scope "${normalized}". Expected one of: all, auth, orm.`
  );
}

function shouldGenerateApi(scope: CodegenScope): boolean {
  return scope === 'all';
}

function shouldGenerateAuth(scope: CodegenScope): boolean {
  return scope !== 'orm';
}

function resolveGenerationMode(options?: { scope?: CodegenScope | string }): {
  generateApi: boolean;
  generateAuth: boolean;
  modeLabel: string;
} {
  const scope = normalizeCodegenScope(options?.scope);
  return {
    generateApi: shouldGenerateApi(scope),
    generateAuth: shouldGenerateAuth(scope),
    modeLabel: scope,
  };
}

const AUTH_RUNTIME_PROCEDURES: readonly Omit<
  ProcedureRegistryEntry,
  'moduleName' | 'kind'
>[] = [
  { exportName: 'count', internal: true, type: 'query' },
  { exportName: 'consumeOne', internal: true, type: 'mutation' },
  { exportName: 'create', internal: true, type: 'mutation' },
  { exportName: 'deleteMany', internal: true, type: 'mutation' },
  { exportName: 'deleteOne', internal: true, type: 'mutation' },
  { exportName: 'findMany', internal: true, type: 'query' },
  { exportName: 'findOne', internal: true, type: 'query' },
  { exportName: 'getLatestJwks', internal: true, type: 'action' },
  { exportName: 'incrementOne', internal: true, type: 'mutation' },
  { exportName: 'rotateKeys', internal: true, type: 'action' },
  { exportName: 'updateMany', internal: true, type: 'mutation' },
  { exportName: 'updateOne', internal: true, type: 'mutation' },
];

const AUTH_RUNTIME_EXPORTS = [
  'authEnabled',
  'authClient',
  'getAuth',
  'auth',
  ...AUTH_RUNTIME_PROCEDURES.map((entry) => entry.exportName),
];

const GENERATED_ORM_RUNTIME_PROCEDURES: readonly Omit<
  ProcedureRegistryEntry,
  'moduleName' | 'kind'
>[] = [
  { exportName: 'scheduledMutationBatch', internal: true, type: 'mutation' },
  { exportName: 'scheduledDelete', internal: true, type: 'mutation' },
  { exportName: 'migrationRun', internal: true, type: 'mutation' },
  { exportName: 'migrationRunChunk', internal: true, type: 'mutation' },
  { exportName: 'migrationStatus', internal: true, type: 'query' },
  { exportName: 'migrationCancel', internal: true, type: 'mutation' },
  { exportName: 'resetChunk', internal: true, type: 'mutation' },
  { exportName: 'reset', internal: true, type: 'action' },
];

const GENERATED_AGGREGATE_RUNTIME_PROCEDURES: readonly Omit<
  ProcedureRegistryEntry,
  'moduleName' | 'kind'
>[] = [
  { exportName: 'aggregateBackfill', internal: true, type: 'mutation' },
  { exportName: 'aggregateBackfillChunk', internal: true, type: 'mutation' },
  { exportName: 'aggregateBackfillStatus', internal: true, type: 'query' },
];

function listFilesRecursive(cwd: string, relDir = ''): string[] {
  const absDir = path.join(cwd, relDir);
  // Sorted by name: emitted api and procedure-lookup ordering derives from
  // this walk, and readdir order differs between filesystems. Names within a
  // directory are unique, so the comparison never ties.
  const entries = fs
    .readdirSync(absDir, { withFileTypes: true })
    .sort((a, b) => (a.name > b.name ? 1 : -1));

  const files: string[] = [];
  for (const entry of entries) {
    const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      files.push(...listFilesRecursive(cwd, relPath));
      continue;
    }
    if (entry.isFile()) {
      files.push(relPath);
    }
  }
  return files;
}

function ensureRelativeImportPath(value: string): string {
  if (value.startsWith('.') || value.startsWith('/')) {
    return value;
  }
  return `./${value}`;
}

function normalizeImportPath(value: string): string {
  return value.replace(/\\/g, '/');
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function getIndexLineColumn(
  source: string,
  index: number
): {
  column: number;
  line: number;
} {
  const before = source.slice(0, index);
  const lines = before.split('\n');

  return {
    column: (lines.at(-1)?.length ?? 0) + 1,
    line: lines.length,
  };
}

function findProcedureCallIndex(params: {
  exportName: string;
  source: string;
  type: 'query' | 'mutation' | 'action';
}): number | undefined {
  const exportPattern =
    params.exportName === 'default'
      ? /\bexport\s+default\b/g
      : new RegExp(
          `\\bexport\\s+const\\s+${escapeRegex(params.exportName)}\\s*=`,
          'g'
        );
  const exportMatch = exportPattern.exec(params.source);
  if (!exportMatch) {
    return;
  }

  const tail = params.source.slice(exportMatch.index);
  const callPattern = new RegExp(`\\.\\s*${params.type}\\s*\\(`, 'g');
  const callMatch = callPattern.exec(tail);

  if (!callMatch || callMatch.index < 0) {
    return;
  }

  return exportMatch.index + callMatch.index;
}

function buildProcedureNameLookupEntries(params: {
  file: string;
  fileCache: CodegenFileCache;
  filePath: string;
  moduleName: string;
  procedures: ProcedureMeta[];
}): ProcedureNameEntry[] {
  if (params.procedures.length === 0) {
    return [];
  }

  const source = params.fileCache.read(params.filePath);
  if (source === null) {
    return [];
  }

  return params.procedures.flatMap((procedure) => {
    const callIndex = findProcedureCallIndex({
      exportName: procedure.exportName,
      source,
      type: procedure.type,
    });

    if (callIndex === undefined) {
      return [];
    }

    const location = getIndexLineColumn(source, callIndex);

    return [
      {
        column: location.column,
        line: location.line,
        name: `${params.moduleName}:${procedure.exportName}`,
      },
    ];
  });
}

function emitProcedureNameLookupLiteral(lookup: ProcedureNameLookup): string {
  const entries = Object.entries(lookup);

  if (entries.length === 0) {
    return '{}';
  }

  const body = entries
    .map(([file, locations]) => {
      const items = locations
        .map(
          (location) =>
            `    { column: ${location.column}, line: ${location.line}, name: ${JSON.stringify(location.name)} },`
        )
        .join('\n');

      return `  ${JSON.stringify(file)}: [\n${items}\n  ],`;
    })
    .join('\n');

  return `{\n${body}\n}`;
}

function extractObjectLiteral(
  source: string,
  startIndex: number
): string | null {
  let depth = 0;
  let quote: '"' | "'" | null = null;
  let escaped = false;

  for (let index = startIndex; index < source.length; index += 1) {
    const character = source[index];
    if (quote) {
      if (escaped) {
        escaped = false;
      } else if (character === '\\') {
        escaped = true;
      } else if (character === quote) {
        quote = null;
      }
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
    } else if (character === '{') {
      depth += 1;
    } else if (character === '}') {
      depth -= 1;
      if (depth === 0) {
        return source.slice(startIndex, index + 1);
      }
    }
  }

  return null;
}

function readLegacyProcedureNameLookup(
  fileCache: CodegenFileCache,
  serverOutputFile: string
): ProcedureNameLookup | undefined {
  const source = fileCache.read(serverOutputFile);
  if (source === null) {
    return;
  }
  const startMatch = LEGACY_PROCEDURE_LOOKUP_START_RE.exec(source);
  if (!startMatch || startMatch.index === undefined) {
    return;
  }
  const objectStart = startMatch.index + startMatch[0].lastIndexOf('{');
  const literal = extractObjectLiteral(source, objectStart);
  if (!literal) {
    return;
  }
  if (literal.trim() === '{}') {
    return {};
  }

  const lookup: ProcedureNameLookup = {};
  for (const fileMatch of literal.matchAll(LEGACY_PROCEDURE_FILE_RE)) {
    const fileLiteral = fileMatch[1];
    const entriesLiteral = fileMatch[2];
    if (!fileLiteral || entriesLiteral === undefined) {
      return;
    }
    const file = JSON.parse(fileLiteral) as unknown;
    if (typeof file !== 'string') {
      return;
    }
    const entries: ProcedureNameEntry[] = [];
    for (const entryMatch of entriesLiteral.matchAll(
      LEGACY_PROCEDURE_ENTRY_RE
    )) {
      const nameLiteral = entryMatch[3];
      if (!nameLiteral) {
        return;
      }
      const name = JSON.parse(nameLiteral) as unknown;
      if (typeof name !== 'string') {
        return;
      }
      entries.push({
        column: Number(entryMatch[1]),
        line: Number(entryMatch[2]),
        name,
      });
    }
    if (entries.length === 0) {
      return;
    }
    lookup[file] = entries;
  }

  return Object.keys(lookup).length > 0 ? lookup : undefined;
}

function formatKey(key: string): string {
  return VALID_IDENTIFIER_RE.test(key) ? key : `'${key}'`;
}

function toPascalCaseToken(token: string): string {
  if (token.length === 0) {
    return '';
  }
  return `${token[0]?.toUpperCase() ?? ''}${token.slice(1)}`;
}

function getRuntimeNameHash(moduleName: string): string {
  return createHash('sha1').update(moduleName).digest('hex').slice(0, 6);
}

function normalizeTrimSegments(trimSegments?: readonly string[]): string[] {
  const source = [...DEFAULT_TRIM_SEGMENTS, ...(trimSegments ?? [])];
  return [...new Set(source.map((segment) => segment.trim()).filter(Boolean))];
}

function toRuntimeExportBase(
  moduleSegments: readonly string[],
  fallbackSegments?: readonly string[]
): string {
  const base = moduleSegments
    .filter((segment) => segment.length > 0)
    .flatMap((segment) =>
      segment
        .split(/[^a-zA-Z0-9]+/g)
        .filter(Boolean)
        .map((token) => toPascalCaseToken(token))
    )
    .join('');

  if (base.length === 0) {
    if (fallbackSegments && fallbackSegments.length > 0) {
      return toRuntimeExportBase(fallbackSegments);
    }
    return 'Module';
  }

  return IDENTIFIER_START_RE.test(base) ? base : `M${base}`;
}

function getModuleRuntimeExportBase(
  moduleName: string,
  trimSegments: readonly string[]
): {
  primaryBase: string;
  collisionBase: string;
} {
  const moduleSegments = moduleName.split('/').filter(Boolean);
  const trimSet = new Set(trimSegments);
  const keptSegments = moduleSegments.filter(
    (segment) => !trimSet.has(segment)
  );
  const removedSegments = moduleSegments.filter((segment) =>
    trimSet.has(segment)
  );
  const primaryBase = toRuntimeExportBase(keptSegments, moduleSegments);
  const removedBase = toRuntimeExportBase(removedSegments);
  return {
    primaryBase,
    collisionBase:
      removedSegments.length > 0 ? `${primaryBase}${removedBase}` : primaryBase,
  };
}

function resolveModuleRuntimeExportNames(
  moduleNames: readonly string[],
  trimSegments: readonly string[]
): Map<
  string,
  {
    callerExportName: string;
    handlerExportName: string;
  }
> {
  const resolvedNames = new Map<
    string,
    {
      callerExportName: string;
      handlerExportName: string;
    }
  >();
  const byPrimaryBase = new Map<
    string,
    Array<{
      moduleName: string;
      collisionBase: string;
    }>
  >();

  for (const moduleName of [...new Set(moduleNames)].sort((a, b) =>
    a.localeCompare(b)
  )) {
    if (moduleName === 'generated/server') {
      resolvedNames.set(moduleName, {
        callerExportName: 'createServerCaller',
        handlerExportName: 'createServerHandler',
      });
      continue;
    }
    const { primaryBase, collisionBase } = getModuleRuntimeExportBase(
      moduleName,
      trimSegments
    );
    const entries = byPrimaryBase.get(primaryBase);
    if (entries) {
      entries.push({ moduleName, collisionBase });
      continue;
    }
    byPrimaryBase.set(primaryBase, [{ moduleName, collisionBase }]);
  }

  for (const [primaryBase, entries] of byPrimaryBase) {
    if (entries.length === 1) {
      const entry = entries[0];
      if (!entry) {
        continue;
      }
      resolvedNames.set(entry.moduleName, {
        callerExportName: `create${primaryBase}Caller`,
        handlerExportName: `create${primaryBase}Handler`,
      });
      continue;
    }

    const usedBases = new Set<string>();
    for (const entry of entries) {
      let exportBase = entry.collisionBase;
      if (usedBases.has(exportBase)) {
        exportBase = `${exportBase}_${getRuntimeNameHash(entry.moduleName)}`;
      }
      usedBases.add(exportBase);
      resolvedNames.set(entry.moduleName, {
        callerExportName: `create${exportBase}Caller`,
        handlerExportName: `create${exportBase}Handler`,
      });
    }
  }

  return resolvedNames;
}

function getModuleRuntimeExportNames(moduleName: string): {
  callerExportName: string;
  handlerExportName: string;
} {
  const base = toRuntimeExportBase(moduleName.split('/').filter(Boolean));
  return {
    callerExportName: `create${base}Caller`,
    handlerExportName: `create${base}Handler`,
  };
}

function getModuleImportPath(
  outputFile: string,
  functionsDir: string,
  moduleName: string
): string {
  const moduleFile = path.join(functionsDir, moduleName);
  const relativePath = path.relative(path.dirname(outputFile), moduleFile);
  return ensureRelativeImportPath(normalizeImportPath(relativePath));
}

/**
 * Convex's own generated server module. `convex codegen` writes it, and kitcn
 * codegen runs before it on a first bootstrap, so it can legitimately be
 * missing.
 */
function getConvexGeneratedServerFile(
  functionsDir: string
): string | undefined {
  const base = path.join(functionsDir, '_generated', 'server');
  return ['.js', '.ts', '.mjs', '.cjs']
    .map((extension) => `${base}${extension}`)
    .find((candidate) => fs.existsSync(candidate));
}

function getRuntimeApiImportPath(
  outputFile: string,
  functionsDir: string
): string {
  const runtimeApiFile = path.join(functionsDir, '_generated', 'api.js');
  const relativePath = path.relative(path.dirname(outputFile), runtimeApiFile);
  return ensureRelativeImportPath(normalizeImportPath(relativePath));
}

function getRuntimeApiTypesImportPath(
  outputFile: string,
  functionsDir: string
): string {
  const runtimeApiFile = path.join(functionsDir, '_generated', 'api');
  const relativePath = path.relative(path.dirname(outputFile), runtimeApiFile);
  return ensureRelativeImportPath(normalizeImportPath(relativePath));
}

function moduleUsesOwnGeneratedRuntime(
  fileCache: CodegenFileCache,
  functionsDir: string,
  moduleName: string,
  useStaticApi: boolean
): boolean {
  if (!useStaticApi) {
    return false;
  }

  const moduleFilePath = path.join(functionsDir, `${moduleName}.ts`);
  const source = fileCache.read(moduleFilePath);
  if (source === null) {
    return false;
  }

  const runtimeImportPath = ensureRelativeImportPath(
    normalizeImportPath(
      path.relative(
        path.dirname(moduleFilePath),
        getGeneratedRuntimeOutputFile(functionsDir, moduleName).replace(
          TS_EXTENSION_RE,
          ''
        )
      )
    )
  );
  const escapedRuntimeImportPath = escapeRegex(runtimeImportPath);
  return [
    new RegExp(`from\\s+['"]${escapedRuntimeImportPath}(?:\\.[jt]s)?['"]`),
    new RegExp(
      `require\\(\\s*['"]${escapedRuntimeImportPath}(?:\\.[jt]s)?['"]\\s*\\)`
    ),
  ].some((pattern) => pattern.test(source));
}

function getBracketAccessPath(
  rootIdentifier: string,
  pathSegments: readonly string[]
): string {
  return pathSegments.reduce(
    (accessPath, segment) => `${accessPath}[${JSON.stringify(segment)}]`,
    rootIdentifier
  );
}

function getSchemaImportPath(outputFile: string, functionsDir: string): string {
  const schemaFile = path.join(functionsDir, 'schema');
  const relativePath = path.relative(path.dirname(outputFile), schemaFile);
  return ensureRelativeImportPath(normalizeImportPath(relativePath));
}

function getServerTypesImportPath(
  outputFile: string,
  functionsDir: string
): string {
  const serverTypesFile = path.join(functionsDir, '_generated', 'server');
  const relativePath = path.relative(path.dirname(outputFile), serverTypesFile);
  return ensureRelativeImportPath(normalizeImportPath(relativePath));
}

function getDataModelImportPath(
  outputFile: string,
  functionsDir: string
): string {
  const dataModelFile = path.join(functionsDir, '_generated', 'dataModel');
  const relativePath = path.relative(path.dirname(outputFile), dataModelFile);
  return ensureRelativeImportPath(normalizeImportPath(relativePath));
}

function getHttpImportPath(outputFile: string, functionsDir: string): string {
  const httpFile = path.join(functionsDir, 'http');
  const relativePath = path.relative(path.dirname(outputFile), httpFile);
  return ensureRelativeImportPath(normalizeImportPath(relativePath));
}

const GENERATED_DIR = 'generated';

function getGeneratedServerOutputFile(functionsDir: string): string {
  return path.join(functionsDir, GENERATED_DIR, 'server.ts');
}

function getGeneratedAggregateOutputFile(functionsDir: string): string {
  return path.join(functionsDir, GENERATED_DIR, 'aggregate.ts');
}

function getGeneratedOrmOutputFile(functionsDir: string): string {
  return path.join(functionsDir, GENERATED_DIR, 'orm.ts');
}

function getGeneratedCrpcOutputFile(functionsDir: string): string {
  return path.join(functionsDir, GENERATED_DIR, 'crpc.ts');
}

function getGeneratedAuthOutputFile(functionsDir: string): string {
  return path.join(functionsDir, GENERATED_DIR, 'auth.ts');
}

function getGeneratedMigrationsHelperOutputFile(functionsDir: string): string {
  return path.join(functionsDir, GENERATED_DIR, 'migrations.gen.ts');
}

/**
 * The only parse-derived input to `generated/server.ts`, split into its own
 * module so `server.ts` stays fully determined by pre-parse facts and can be
 * written before codegen evaluates the modules that import it.
 *
 * Two dots in the basename keep Convex's entry-point walker from deploying it
 * as a function module, matching `migrations.gen.ts`.
 */
function getGeneratedProcedureNamesOutputFile(functionsDir: string): string {
  return path.join(functionsDir, GENERATED_DIR, 'procedure-names.gen.ts');
}

function getLegacyGeneratedOutputFile(functionsDir: string): string {
  return path.join(functionsDir, 'generated.ts');
}

function getModuleNameFromOutputFile(
  outputFile: string,
  functionsDir: string
): string {
  const relativePath = normalizeImportPath(
    path.relative(functionsDir, outputFile)
  );
  return relativePath.replace(TS_EXTENSION_RE, '');
}

function getGeneratedServerImportPath(
  outputFile: string,
  functionsDir: string
): string {
  const generatedServerFile = getGeneratedServerOutputFile(functionsDir);
  const relativePath = path.relative(
    path.dirname(outputFile),
    generatedServerFile
  );
  const normalizedPath = normalizeImportPath(relativePath).replace(
    TS_EXTENSION_RE,
    ''
  );
  return ensureRelativeImportPath(normalizedPath);
}

function getGeneratedRuntimeOutputFile(
  functionsDir: string,
  moduleName: string
): string {
  const runtimeModuleName = moduleName.startsWith(`${GENERATED_DIR}/`)
    ? moduleName.slice(GENERATED_DIR.length + 1)
    : moduleName;
  return path.join(
    functionsDir,
    GENERATED_DIR,
    `${runtimeModuleName}.runtime.ts`
  );
}

function emitGeneratedServerPlaceholderFile(functionsDir: string): string {
  const functionsDirHint =
    normalizeImportPath(path.relative(process.cwd(), functionsDir)) || 'convex';
  return `// @ts-nocheck
// biome-ignore-all format: generated
/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-unused-vars */
// This file is auto-generated by kitcn
// Do not edit manually. Run \`kitcn codegen\` to regenerate.

import {
  registerProcedureNameLookup,
} from 'kitcn/server';
import type {
  ActionCtx as ServerActionCtx,
  MutationCtx as ServerMutationCtx,
  QueryCtx as ServerQueryCtx,
} from '../_generated/server';

export type QueryCtx = ServerQueryCtx;
export type MutationCtx = ServerMutationCtx;
export type ActionCtx = ServerActionCtx;
export type GenericCtx = QueryCtx | MutationCtx | ActionCtx;

${CRPC_BUILDER_STUB_SOURCE}

registerProcedureNameLookup({}, ${JSON.stringify(functionsDirHint)});

export function withOrm<Ctx>(ctx: Ctx): Ctx {
  return ctx;
}
`;
}

function emitGeneratedAuthPlaceholderFile(): string {
  return `// biome-ignore-all format: generated
/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-unused-vars */
// This file is auto-generated by kitcn
// Do not edit manually. Run \`kitcn codegen\` to regenerate.

export function defineAuth<TDefinition>(definition: TDefinition): TDefinition {
  return definition;
}

export const authEnabled = false;
export const authClient = {} as Record<string, unknown>;
export const getAuth = () => ({} as Record<string, unknown>);
export const auth = {} as Record<string, unknown>;
`;
}

/**
 * Pure data, zero imports: nothing here can throw while codegen evaluates the
 * project, and the value export survives tree-shaking even when the app sets
 * `"sideEffects": false` (a bare side-effect import would not).
 */
function emitGeneratedProcedureNamesFile(
  procedureNameLookup: ProcedureNameLookup
): string {
  return `// biome-ignore-all format: generated
// This file is auto-generated by kitcn
// Do not edit manually. Run \`kitcn codegen\` to regenerate.

export const procedureNames = ${emitProcedureNameLookupLiteral(procedureNameLookup)};
`;
}

function emitGeneratedMigrationsPlaceholderFile(): string {
  return `// biome-ignore-all format: generated
/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-unused-vars */
// This file is auto-generated by kitcn
// Do not edit manually. Run \`kitcn codegen\` to regenerate.

export { defineMigration } from 'kitcn/orm';
`;
}

type GeneratedSupportPlaceholderState = {
  createdFiles: string[];
  replacedFiles: Array<{ content: string; filePath: string }>;
};

function ensureGeneratedSupportPlaceholders(
  fileCache: CodegenFileCache,
  functionsDir: string,
  options?: {
    includeAuth?: boolean;
    procedureNameLookup?: ProcedureNameLookup;
    replaceServer?: boolean;
  }
): GeneratedSupportPlaceholderState {
  const createdPlaceholderFiles: string[] = [];
  const replacedFiles: GeneratedSupportPlaceholderState['replacedFiles'] = [];
  const serverOutputFile = getGeneratedServerOutputFile(functionsDir);
  const authOutputFile = getGeneratedAuthOutputFile(functionsDir);
  const migrationsHelperOutputFile =
    getGeneratedMigrationsHelperOutputFile(functionsDir);
  const procedureNamesOutputFile =
    getGeneratedProcedureNamesOutputFile(functionsDir);
  const generatedDir = path.dirname(serverOutputFile);
  fileCache.ensureDir(generatedDir);
  const includeAuth = options?.includeAuth ?? true;

  const existingServerContent = fileCache.read(serverOutputFile);
  if (existingServerContent === null) {
    fileCache.write(
      serverOutputFile,
      emitGeneratedServerPlaceholderFile(functionsDir)
    );
    createdPlaceholderFiles.push(serverOutputFile);
  } else if (
    options?.replaceServer &&
    fileCache.writeIfChanged(
      serverOutputFile,
      emitGeneratedServerPlaceholderFile(functionsDir)
    )
  ) {
    replacedFiles.push({
      content: existingServerContent,
      filePath: serverOutputFile,
    });
  }

  // `server.ts` imports this unconditionally, including in scoped runs that
  // never rebuild it, so it has to exist before anything imports `server.ts`.
  // Deliberately not reported as a rollback candidate: an aborted run must not
  // delete a file the `server.ts` it leaves behind still imports, and an empty
  // data module is harmless on its own.
  if (fileCache.read(procedureNamesOutputFile) === null) {
    fileCache.write(
      procedureNamesOutputFile,
      emitGeneratedProcedureNamesFile(options?.procedureNameLookup ?? {})
    );
  }

  if (includeAuth && fileCache.read(authOutputFile) === null) {
    fileCache.write(authOutputFile, emitGeneratedAuthPlaceholderFile());
    createdPlaceholderFiles.push(authOutputFile);
  }

  if (fileCache.read(migrationsHelperOutputFile) === null) {
    fileCache.write(
      migrationsHelperOutputFile,
      emitGeneratedMigrationsPlaceholderFile()
    );
    createdPlaceholderFiles.push(migrationsHelperOutputFile);
  }

  return { createdFiles: createdPlaceholderFiles, replacedFiles };
}

async function withCodegenParseSentinel<T>(
  callback: () => Promise<T>
): Promise<T> {
  const globals = globalThis as Record<string, unknown>;
  const hadSentinel = Object.hasOwn(globals, '__KITCN_CODEGEN__');
  const previousSentinel = globals.__KITCN_CODEGEN__;
  globals.__KITCN_CODEGEN__ = true;
  try {
    return await callback();
  } finally {
    if (hadSentinel) {
      globals.__KITCN_CODEGEN__ = previousSentinel;
    } else {
      // biome-ignore lint/performance/noDelete: globalThis property, not a plain object
      delete globals.__KITCN_CODEGEN__;
    }
  }
}

function emitGeneratedRuntimePlaceholderFile(exportNames: {
  callerExportName: string;
  handlerExportName: string;
}): string {
  const { callerExportName, handlerExportName } = exportNames;
  return `// biome-ignore-all format: generated
// This file is auto-generated by kitcn
// Do not edit manually. Run \`kitcn codegen\` to regenerate.

export function ${callerExportName}(_ctx: unknown) {
  throw new Error('[kitcn] Runtime caller is not generated yet. Run kitcn codegen.');
}

export function ${handlerExportName}(_ctx: unknown) {
  throw new Error('[kitcn] Runtime handler is not generated yet. Run kitcn codegen.');
}
`;
}

const RUNTIME_IMPORT_EXTENSION_RE = /\.[cm]?[jt]sx?$/;
const RUNTIME_SOURCE_EXTENSIONS = [
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.mjs',
  '.cjs',
];

function isCaseInsensitiveDir(dir: string): boolean {
  const name = path.basename(dir);
  const flipped = [...name]
    .map((char) =>
      char === char.toLowerCase() ? char.toUpperCase() : char.toLowerCase()
    )
    .join('');
  return (
    flipped !== name && fs.existsSync(path.join(path.dirname(dir), flipped))
  );
}

function toCanonicalPath(filePath: string): string {
  const missingSegments: string[] = [];
  let existing = filePath;
  while (!fs.existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) {
      return filePath;
    }
    missingSegments.unshift(path.basename(existing));
    existing = parent;
  }
  return path.join(fs.realpathSync(existing), ...missingSegments);
}

export function writeRuntimePlaceholder(
  placeholdersDir: string,
  content: string
): string {
  const placeholderFile = path.join(
    placeholdersDir,
    `${createHash('sha256').update(content).digest('hex').slice(0, 16)}.ts`
  );
  if (fs.existsSync(placeholderFile)) {
    return placeholderFile;
  }
  fs.mkdirSync(placeholdersDir, { recursive: true });
  const tempFile = `${placeholderFile}.${process.pid}-${randomUUID()}.tmp`;
  fs.writeFileSync(tempFile, content);
  try {
    fs.renameSync(tempFile, placeholderFile);
  } catch (error) {
    fs.rmSync(tempFile, { force: true });
    if (!fs.existsSync(placeholderFile)) {
      throw error;
    }
  }
  return placeholderFile;
}

const CONVEX_GENERATED_API_PLACEHOLDER_SOURCE = `const functionName = Symbol.for('functionName');
const toReferencePath = Symbol.for('toReferencePath');

function createApi(pathParts: string[] = []): Record<string, unknown> {
  return new Proxy(
    {},
    {
      get(_, prop) {
        if (typeof prop === 'string') {
          return createApi([...pathParts, prop]);
        }
        if (prop === functionName) {
          if (pathParts.length < 2) {
            const found = ['api', ...pathParts].join('.');
            throw new Error(
              \`API path is expected to be of the form \\\`api.moduleName.functionName\\\`. Found: \\\`\${found}\\\`\`
            );
          }
          const modulePath = pathParts.slice(0, -1).join('/');
          const exportName = pathParts[pathParts.length - 1];
          return exportName === 'default'
            ? modulePath
            : \`\${modulePath}:\${exportName}\`;
        }
        if (prop === Symbol.toStringTag) {
          return 'FunctionReference';
        }
        return undefined;
      },
    }
  );
}

function createComponents(pathParts: string[] = []): Record<string, unknown> {
  return new Proxy(
    {},
    {
      get(_, prop) {
        if (typeof prop === 'string') {
          return createComponents([...pathParts, prop]);
        }
        if (prop === toReferencePath) {
          if (pathParts.length < 1) {
            const found = ['components', ...pathParts].join('.');
            throw new Error(
              \`API path is expected to be of the form \\\`components.childComponent.functionName\\\`. Found: \\\`\${found}\\\`\`
            );
          }
          return \`_reference/childComponent/\${pathParts.join('/')}\`;
        }
        return undefined;
      },
    }
  );
}

export const api = createApi();
export const internal = createApi();
export const components = createComponents();
`;

/**
 * Missing runtimes and cold Convex `_generated/api` imports resolve to
 * content-addressed placeholders under `node_modules/.kitcn`, never inside the
 * functions dir, where a co-running `convex dev` would redeploy.
 */
function registerRuntimePlaceholders(
  functionsDir: string,
  moduleNames: string[],
  runtimeExportNames: ReadonlyMap<
    string,
    {
      callerExportName: string;
      handlerExportName: string;
    }
  >,
  options?: {
    check?: boolean;
  }
): () => void {
  const isCheck = options?.check === true;
  const placeholdersDir = isCheck
    ? fs.mkdtempSync(path.join(os.tmpdir(), 'kitcn-check-placeholders-'))
    : path.join(
        process.cwd(),
        'node_modules',
        '.kitcn',
        'runtime-placeholders'
      );
  const canonicalFunctionsDir = fs.realpathSync(functionsDir);
  const foldCase = isCaseInsensitiveDir(canonicalFunctionsDir)
    ? (filePath: string) => filePath.toLowerCase()
    : (filePath: string) => filePath;
  const convexGeneratedApiFile = foldCase(
    path.join(canonicalFunctionsDir, '_generated', 'api')
  );
  const supportPlaceholderByFile = isCheck
    ? new Map<string, () => string>([
        [
          foldCase(
            getGeneratedServerOutputFile(canonicalFunctionsDir).replace(
              TS_EXTENSION_RE,
              ''
            )
          ),
          () => emitGeneratedServerPlaceholderFile(functionsDir),
        ],
        [
          foldCase(
            getGeneratedAuthOutputFile(canonicalFunctionsDir).replace(
              TS_EXTENSION_RE,
              ''
            )
          ),
          () => emitGeneratedAuthPlaceholderFile(),
        ],
        [
          foldCase(
            getGeneratedMigrationsHelperOutputFile(
              canonicalFunctionsDir
            ).replace(TS_EXTENSION_RE, '')
          ),
          () => emitGeneratedMigrationsPlaceholderFile(),
        ],
        [
          foldCase(
            getGeneratedProcedureNamesOutputFile(canonicalFunctionsDir).replace(
              TS_EXTENSION_RE,
              ''
            )
          ),
          () => emitGeneratedProcedureNamesFile({}),
        ],
      ])
    : null;
  const moduleNameByRuntimeFile = new Map(
    moduleNames.map((moduleName) => [
      foldCase(
        getGeneratedRuntimeOutputFile(
          canonicalFunctionsDir,
          moduleName
        ).replace(TS_EXTENSION_RE, '')
      ),
      moduleName,
    ])
  );
  const resolveBareRequest = createMissingModuleResolver();

  const unregister = registerMissingModuleFallback((request, parentFile) => {
    const parent = parentFile ?? path.join(process.cwd(), 'index.ts');
    const target =
      request.startsWith('.') || path.isAbsolute(request)
        ? path.resolve(path.dirname(parent), request)
        : resolveBareRequest(request, parent);
    if (!target) {
      return;
    }
    const runtimeFile = toCanonicalPath(target).replace(
      RUNTIME_IMPORT_EXTENSION_RE,
      ''
    );
    if (
      RUNTIME_SOURCE_EXTENSIONS.some((extension) =>
        fs.existsSync(`${runtimeFile}${extension}`)
      )
    ) {
      return;
    }
    const foldedRuntimeFile = foldCase(runtimeFile);
    if (foldedRuntimeFile === convexGeneratedApiFile) {
      return writeRuntimePlaceholder(
        placeholdersDir,
        CONVEX_GENERATED_API_PLACEHOLDER_SOURCE
      );
    }
    const supportPlaceholder = supportPlaceholderByFile?.get(foldedRuntimeFile);
    if (supportPlaceholder) {
      return writeRuntimePlaceholder(placeholdersDir, supportPlaceholder());
    }
    const moduleName = moduleNameByRuntimeFile.get(foldedRuntimeFile);
    if (moduleName === undefined) {
      return;
    }
    return writeRuntimePlaceholder(
      placeholdersDir,
      emitGeneratedRuntimePlaceholderFile(
        runtimeExportNames.get(moduleName) ??
          getModuleRuntimeExportNames(moduleName)
      )
    );
  });

  return () => {
    unregister();
    if (isCheck) {
      fs.rmSync(placeholdersDir, { force: true, recursive: true });
    }
  };
}

function listGeneratedRuntimeFiles(functionsDir: string): string[] {
  const generatedDir = path.join(functionsDir, 'generated');
  if (!fs.existsSync(generatedDir)) {
    return [];
  }
  return listFilesRecursive(generatedDir)
    .filter((file) => file.endsWith('.runtime.ts'))
    .map((file) => path.join(generatedDir, file));
}

type SchemaMetadataForCodegen = {
  hasOrmSchema: boolean;
  hasAggregateIndexes: boolean;
  hasRelations: boolean;
  hasTriggers: boolean;
};

const EMPTY_SCHEMA_METADATA: SchemaMetadataForCodegen = {
  hasOrmSchema: false,
  hasAggregateIndexes: false,
  hasRelations: false,
  hasTriggers: false,
};

async function resolveSchemaMetadataForCodegen(
  functionsDir: string,
  debug: boolean,
  createJitiInstance: () => ProjectJiti = createProjectJiti
): Promise<SchemaMetadataForCodegen> {
  const schemaPath = path.join(functionsDir, 'schema.ts');
  if (!fs.existsSync(schemaPath)) {
    return EMPTY_SCHEMA_METADATA;
  }

  const jitiInstance = createJitiInstance();

  try {
    const schemaModule = await jitiInstance.import(schemaPath);
    const schemaValue =
      schemaModule && typeof schemaModule === 'object'
        ? ((schemaModule as Record<string, unknown>).default ?? schemaModule)
        : null;

    if (!schemaValue || typeof schemaValue !== 'object') {
      return EMPTY_SCHEMA_METADATA;
    }

    const hasOrmSchema = OrmSchemaOptions in schemaValue;
    validateOrmTables(schemaValue as Record<string, unknown>);
    const hasRelations = Boolean(getSchemaRelations(schemaValue));
    const hasTriggers = Boolean(getSchemaTriggers(schemaValue));

    return {
      hasOrmSchema,
      hasAggregateIndexes:
        hasOrmSchema &&
        resolveHasAggregateIndexes(
          schemaValue as Record<string, unknown>,
          schemaPath,
          debug
        ),
      hasRelations,
      hasTriggers,
    };
  } catch (error) {
    // Fail closed: this metadata decides whether `generated/server.ts` is
    // emitted as the ORM variant, and that file is written before the run is
    // known good. Swallowing the error here would silently downgrade a working
    // ORM project to the non-ORM shape and delete `generated/aggregate.ts`.
    throw new Error(
      `kitcn codegen could not load ${schemaPath}: ${(error as Error).message}`,
      { cause: error }
    );
  }
}

/**
 * Fails open: registering an unused capability only costs bundle size, while
 * omitting a needed one breaks `createOrm()` for every function in the app.
 */
function resolveHasAggregateIndexes(
  schemaValue: Record<string, unknown>,
  schemaPath: string,
  debug: boolean
): boolean {
  try {
    return schemaDeclaresAggregateIndexes(schemaValue);
  } catch (error) {
    if (debug) {
      logger.warn(
        `⚠️  Failed to inspect aggregate indexes in ${schemaPath}: ${(error as Error).message}`
      );
    }
    return true;
  }
}

function cleanupGeneratedPluginArtifacts(
  fileCache: CodegenFileCache,
  functionsDir: string
): void {
  fileCache.removeDirectory(path.join(functionsDir, GENERATED_DIR, 'plugins'));
}

type GeneratedAuthContract = {
  hasAuthFile: boolean;
  hasAuthDefaultExport: boolean;
};

/**
 * Every input here is known before codegen evaluates any project module, so
 * this file is written first and is authoritative: a stale copy on disk is
 * replaced before anything can import it. The parse-derived procedure-name
 * lookup lives in `procedure-names.gen.ts` to keep that true.
 */
function emitGeneratedServerFile(
  outputFile: string,
  functionsDir: string,
  hasOrmSchema: boolean,
  hasAggregateIndexes: boolean,
  hasMigrationsManifest: boolean
): string {
  const asSingleQuotedImport = (importPath: string) =>
    `'${importPath.replaceAll("'", "\\'")}'`;
  const serverTypesImportPath = getServerTypesImportPath(
    outputFile,
    functionsDir
  );
  const dataModelImportPath = getDataModelImportPath(outputFile, functionsDir);
  const schemaImportPath = getSchemaImportPath(outputFile, functionsDir);
  const migrationsManifestImportPath = getModuleImportPath(
    outputFile,
    functionsDir,
    'migrations/manifest'
  );
  const serverTypesImportLiteral = asSingleQuotedImport(serverTypesImportPath);
  const dataModelImportLiteral = asSingleQuotedImport(dataModelImportPath);
  const schemaImportLiteral = asSingleQuotedImport(schemaImportPath);
  const migrationsManifestImportLiteral = asSingleQuotedImport(
    migrationsManifestImportPath
  );
  const migrationsImportLine = hasMigrationsManifest
    ? `import { migrations } from ${migrationsManifestImportLiteral};\n`
    : '';
  const migrationsConfigLine = hasMigrationsManifest ? '  migrations,\n' : '';
  // Every procedure module imports this file for `initCRPC`/`withOrm`, and
  // Convex bundles the whole static import graph of each entry. Naming an
  // optional runtime here therefore puts it in every function of the app, so
  // only the subsystems this schema actually uses get registered.
  const capabilityImportLines = [
    hasAggregateIndexes
      ? "import { aggregateCapability } from 'kitcn/orm/aggregate-index';\n"
      : '',
    hasMigrationsManifest
      ? "import { migrationCapability } from 'kitcn/orm/migrations';\n"
      : '',
  ].join('');
  const capabilityEntries = [
    ...(hasAggregateIndexes ? ['aggregateCapability()'] : []),
    ...(hasMigrationsManifest ? ['migrationCapability()'] : []),
  ];
  const capabilitiesConfigLine =
    capabilityEntries.length > 0
      ? `  capabilities: [${capabilityEntries.join(', ')}],\n`
      : '';
  const functionsDirHint =
    normalizeImportPath(path.relative(process.cwd(), functionsDir)) || 'convex';
  const procedureNamesImportLiteral = asSingleQuotedImport(
    ensureRelativeImportPath(
      normalizeImportPath(
        path.relative(
          path.dirname(outputFile),
          getGeneratedProcedureNamesOutputFile(functionsDir)
        )
      ).replace(TS_EXTENSION_RE, '')
    )
  );

  if (!hasOrmSchema) {
    return `// biome-ignore-all format: generated
// This file is auto-generated by kitcn
// Do not edit manually. Run \`kitcn codegen\` to regenerate.

import {
  initCRPC as baseInitCRPC,
  registerProcedureNameLookup,
} from 'kitcn/server';
import type { DataModel } from ${dataModelImportLiteral};
import type {
  ActionCtx as ServerActionCtx,
  MutationCtx as ServerMutationCtx,
  QueryCtx as ServerQueryCtx,
} from ${serverTypesImportLiteral};
import { httpAction, internalMutation } from ${serverTypesImportLiteral};
import { procedureNames } from ${procedureNamesImportLiteral};

export type QueryCtx = ServerQueryCtx;
export type MutationCtx = ServerMutationCtx;
export type ActionCtx = ServerActionCtx;
export type GenericCtx = QueryCtx | MutationCtx | ActionCtx;
export type OrmCtx<Ctx = QueryCtx> = Ctx;

registerProcedureNameLookup(procedureNames, ${JSON.stringify(functionsDirHint)});

export function withOrm<Ctx extends ServerQueryCtx | ServerMutationCtx>(ctx: Ctx): OrmCtx<Ctx> {
  return ctx as OrmCtx<Ctx>;
}

export const initCRPC = baseInitCRPC.dataModel<DataModel>().context({
  query: (ctx) => ctx,
  mutation: (ctx) => ctx,
  action: (ctx) => ctx,
});
export { httpAction, internalMutation };
`;
  }

  const moduleNamespace = getModuleNameFromOutputFile(outputFile, functionsDir);
  const aggregateModuleNamespace = getModuleNameFromOutputFile(
    getGeneratedAggregateOutputFile(functionsDir),
    functionsDir
  );
  const ormFunctionsDeclaration = `const ormFunctions: OrmFunctions = {
  scheduledMutationBatch: createGeneratedFunctionReference<"mutation", "internal", unknown>(${JSON.stringify(
    `${moduleNamespace}:scheduledMutationBatch`
  )}),
  scheduledDelete: createGeneratedFunctionReference<"mutation", "internal", unknown>(${JSON.stringify(
    `${moduleNamespace}:scheduledDelete`
  )}),
  aggregateBackfillChunk: createGeneratedFunctionReference<"mutation", "internal", unknown>(${JSON.stringify(
    `${aggregateModuleNamespace}:aggregateBackfillChunk`
  )}),
  migrationRunChunk: createGeneratedFunctionReference<"mutation", "internal", unknown>(${JSON.stringify(
    `${moduleNamespace}:migrationRunChunk`
  )}),
  resetChunk: createGeneratedFunctionReference<"mutation", "internal", unknown>(${JSON.stringify(
    `${moduleNamespace}:resetChunk`
  )}),
};`;
  const ormSchemaDeclaration = 'const ormSchema = schema;';

  return `// biome-ignore-all format: generated
// This file is auto-generated by kitcn
// Do not edit manually. Run \`kitcn codegen\` to regenerate.

import {
  createOrm,
  type GenericOrmCtx,
  type OrmFunctions,
} from 'kitcn/orm';
${capabilityImportLines}import {
  createGeneratedFunctionReference,
  initCRPC as baseInitCRPC,
  registerProcedureNameLookup,
} from 'kitcn/server';
import type { DataModel } from ${dataModelImportLiteral};
import type {
  ActionCtx as ServerActionCtx,
  MutationCtx as ServerMutationCtx,
  QueryCtx as ServerQueryCtx,
} from ${serverTypesImportLiteral};
import { httpAction, internalMutation, internalQuery } from ${serverTypesImportLiteral};
import schema from ${schemaImportLiteral};
import { procedureNames } from ${procedureNamesImportLiteral};
${migrationsImportLine}

${ormFunctionsDeclaration}
${ormSchemaDeclaration}

registerProcedureNameLookup(procedureNames, ${JSON.stringify(functionsDirHint)});

export const orm = createOrm({
  schema: ormSchema,
  ormFunctions,
${capabilitiesConfigLine}${migrationsConfigLine}  internalMutation,
  internalQuery,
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

export const {
  scheduledMutationBatch,
  scheduledDelete,
  migrationRun,
  migrationRunChunk,
  migrationStatus,
  migrationCancel,
  resetChunk,
  reset,
} = orm.api();
`;
}

function emitGeneratedAggregateFile(
  outputFile: string,
  functionsDir: string
): string {
  const schemaImportLiteral = JSON.stringify(
    getSchemaImportPath(outputFile, functionsDir)
  );
  const serverTypesImportLiteral = JSON.stringify(
    getServerTypesImportPath(outputFile, functionsDir)
  );
  const moduleNamespace = getModuleNameFromOutputFile(outputFile, functionsDir);
  const serverModuleNamespace = getModuleNameFromOutputFile(
    getGeneratedServerOutputFile(functionsDir),
    functionsDir
  );

  return `// biome-ignore-all format: generated
// This file is auto-generated by kitcn
// Do not edit manually. Run \`kitcn codegen\` to regenerate.

import { createOrm, type OrmFunctions } from 'kitcn/orm';
import { aggregateCapability } from 'kitcn/orm/aggregate-index';
import { createGeneratedFunctionReference } from 'kitcn/server';
import { internalMutation, internalQuery } from ${serverTypesImportLiteral};
import schema from ${schemaImportLiteral};

const ormFunctions: OrmFunctions = {
  scheduledMutationBatch: createGeneratedFunctionReference<"mutation", "internal", unknown>(${JSON.stringify(
    `${serverModuleNamespace}:scheduledMutationBatch`
  )}),
  scheduledDelete: createGeneratedFunctionReference<"mutation", "internal", unknown>(${JSON.stringify(
    `${serverModuleNamespace}:scheduledDelete`
  )}),
  aggregateBackfillChunk: createGeneratedFunctionReference<"mutation", "internal", unknown>(${JSON.stringify(
    `${moduleNamespace}:aggregateBackfillChunk`
  )}),
};

const orm = createOrm({
  schema,
  ormFunctions,
  capabilities: [aggregateCapability()],
  internalMutation,
  internalQuery,
});

export const {
  aggregateBackfill,
  aggregateBackfillChunk,
  aggregateBackfillStatus,
} = orm.api();
`;
}

function emitGeneratedAuthFile(
  outputFile: string,
  functionsDir: string,
  hasOrmSchema: boolean,
  authContract: GeneratedAuthContract
): string {
  const asSingleQuotedImport = (importPath: string) =>
    `'${importPath.replaceAll("'", "\\'")}'`;
  const runtimeApiImportPath = getRuntimeApiImportPath(
    outputFile,
    functionsDir
  );
  const dataModelImportPath = getDataModelImportPath(outputFile, functionsDir);
  const schemaImportPath = getSchemaImportPath(outputFile, functionsDir);
  const serverImportPath = getGeneratedServerImportPath(
    outputFile,
    functionsDir
  );
  const moduleNamespace = getModuleNameFromOutputFile(outputFile, functionsDir);
  const authDefinitionImportPath = getModuleImportPath(
    outputFile,
    functionsDir,
    'auth'
  );
  const runtimeApiImportLiteral = asSingleQuotedImport(runtimeApiImportPath);
  const dataModelImportLiteral = asSingleQuotedImport(dataModelImportPath);
  const schemaImportLiteral = asSingleQuotedImport(schemaImportPath);
  const serverImportLiteral = asSingleQuotedImport(serverImportPath);
  const authDefinitionImportLiteral = asSingleQuotedImport(
    authDefinitionImportPath
  );
  const authDefinitionFilePath = normalizeImportPath(
    path.relative(process.cwd(), path.join(functionsDir, 'auth.ts'))
  );
  const hasAuthFile = authContract.hasAuthFile;
  const hasAuthDefaultExport = authContract.hasAuthDefaultExport;
  const authRuntimeModule = hasAuthDefaultExport
    ? 'kitcn/auth'
    : 'kitcn/auth/generated';
  const disabledAuthReasonKind = hasAuthFile
    ? hasAuthDefaultExport
      ? 'default_export_unavailable'
      : 'missing_default_export'
    : 'missing_auth_file';
  const authRuntimeImportSpecifiers = hasAuthDefaultExport
    ? [
        'type BetterAuthOptionsWithoutDatabase',
        'type AuthRuntime',
        'defineAuth as baseDefineAuth',
        'createAuthRuntime',
        'type GenericAuthDefinition',
        'getInvalidAuthDefinitionExportReason',
        'resolveGeneratedAuthDefinition',
      ]
    : [
        'type BetterAuthOptionsWithoutDatabase',
        'type AuthRuntime',
        'defineAuth as baseDefineAuth',
        'type GenericAuthDefinition',
        'getGeneratedAuthDisabledReason',
        'createDisabledAuthRuntime',
      ];
  const authRuntimeImports = `import {
  ${authRuntimeImportSpecifiers.join(',\n  ')},
} from '${authRuntimeModule}';`;
  const authDefinitionImport = hasAuthDefaultExport
    ? `import * as authDefinitionModule from ${authDefinitionImportLiteral};`
    : '';
  const runtimeApiImport = hasAuthDefaultExport
    ? `import { internal } from ${runtimeApiImportLiteral};`
    : '';
  const withOrmImport =
    hasOrmSchema && hasAuthDefaultExport
      ? `import { withOrm } from ${serverImportLiteral};`
      : '';
  const usesSchemaFallback = !hasOrmSchema && !hasAuthDefaultExport;
  const schemaTypeImports = usesSchemaFallback
    ? `import type { GenericSchema, SchemaDefinition } from 'convex/server';`
    : '';
  const generatedSchemaType = usesSchemaFallback
    ? 'GeneratedSchema'
    : 'typeof schema';
  const schemaImport = usesSchemaFallback
    ? ''
    : `import schema from ${schemaImportLiteral};`;

  return `// biome-ignore-all format: generated
// This file is auto-generated by kitcn
// Do not edit manually. Run \`kitcn codegen\` to regenerate.

${authRuntimeImports}
${runtimeApiImport}
import type { DataModel } from ${dataModelImportLiteral};
import type { GenericCtx, MutationCtx } from ${serverImportLiteral};
${schemaTypeImports}
${withOrmImport}
${schemaImport}
${authDefinitionImport}

${usesSchemaFallback ? 'type GeneratedSchema = SchemaDefinition<GenericSchema, true>;' : ''}

export function defineAuth<
  AuthOptions extends BetterAuthOptionsWithoutDatabase = BetterAuthOptionsWithoutDatabase,
>(
  definition: GenericAuthDefinition<GenericCtx, DataModel, ${generatedSchemaType}, AuthOptions>
) {
  return baseDefineAuth(definition);
}

${
  hasAuthDefaultExport
    ? `type AuthDefinitionFromFile = typeof authDefinitionModule.default;

const authDefinition = resolveGeneratedAuthDefinition<AuthDefinitionFromFile>(
  authDefinitionModule,
  getInvalidAuthDefinitionExportReason(${JSON.stringify(authDefinitionFilePath)})
);
`
    : ''
}
const authRuntime: ${
    hasAuthDefaultExport
      ? `AuthRuntime<
  DataModel,
  ${generatedSchemaType},
  MutationCtx,
  GenericCtx,
  ReturnType<AuthDefinitionFromFile>
> = createAuthRuntime<
  DataModel,
  ${generatedSchemaType},
  MutationCtx,
  GenericCtx,
  ReturnType<AuthDefinitionFromFile>
>({
  internal,
  moduleName: ${JSON.stringify(moduleNamespace)},
  schema,
  auth: authDefinition,${hasOrmSchema ? '\n  context: withOrm,' : ''}
})`
      : `AuthRuntime<
  DataModel,
  ${generatedSchemaType},
  MutationCtx,
  GenericCtx
> = createDisabledAuthRuntime<DataModel, ${generatedSchemaType}, MutationCtx, GenericCtx>({
  reason: getGeneratedAuthDisabledReason(
    ${JSON.stringify(disabledAuthReasonKind)},
    ${JSON.stringify(authDefinitionFilePath)}
  ),
})`
  };

export const {
${AUTH_RUNTIME_EXPORTS.map((name) => `  ${name},`).join('\n')}
} = authRuntime;
`;
}

function emitGeneratedMigrationsFile(
  outputFile: string,
  functionsDir: string,
  hasRelationsMetadata: boolean
): string {
  if (!hasRelationsMetadata) {
    return emitGeneratedMigrationsPlaceholderFile();
  }

  const asSingleQuotedImport = (importPath: string) =>
    `'${importPath.replaceAll("'", "\\'")}'`;
  const schemaImportPath = getSchemaImportPath(outputFile, functionsDir);
  const schemaImportLiteral = asSingleQuotedImport(schemaImportPath);
  const migrationSchemaImport = 'schema';
  const migrationSchemaType = 'typeof schema';

  return `// biome-ignore-all format: generated
// This file is auto-generated by kitcn
// Do not edit manually. Run \`kitcn codegen\` to regenerate.

import {
  defineMigration as baseDefineMigration,
  type MigrationDefinition,
} from 'kitcn/orm';
import ${migrationSchemaImport} from ${schemaImportLiteral};

export function defineMigration(
  migration: MigrationDefinition<${migrationSchemaType}>
): MigrationDefinition<${migrationSchemaType}> {
  return baseDefineMigration<${migrationSchemaType}>(migration);
}
`;
}

function renderRuntimeApiTypesImport(
  entries: ProcedureRegistryEntry[],
  importPath: string
): string {
  const specifiers: string[] = [];

  if (entries.some((entry) => !entry.internal)) {
    specifiers.push('api as generatedApi');
  }
  if (entries.some((entry) => entry.internal)) {
    specifiers.push('internal as generatedInternal');
  }

  if (specifiers.length === 0) {
    return '';
  }
  if (specifiers.length === 1) {
    return `import type { ${specifiers[0]} } from '${importPath}';\n`;
  }

  return `import type {\n${specifiers
    .map((specifier) => `  ${specifier},\n`)
    .join('')}} from '${importPath}';\n`;
}

function emitGeneratedModuleRuntimeFile(
  fileCache: CodegenFileCache,
  outputFile: string,
  functionsDir: string,
  moduleName: string,
  procedureEntries: ProcedureRegistryEntry[],
  runtimeExportNames?: ReadonlyMap<
    string,
    {
      callerExportName: string;
      handlerExportName: string;
    }
  >,
  useStaticApi = false
): string {
  const { callerExportName, handlerExportName } =
    runtimeExportNames?.get(moduleName) ??
    getModuleRuntimeExportNames(moduleName);
  const useGeneratedApiTypes = moduleUsesOwnGeneratedRuntime(
    fileCache,
    functionsDir,
    moduleName,
    useStaticApi
  );
  const runtimeApiTypesImportPath = useGeneratedApiTypes
    ? getRuntimeApiTypesImportPath(outputFile, functionsDir)
    : null;
  const generatedServerImportPath = getGeneratedServerImportPath(
    outputFile,
    functionsDir
  );
  const { callerEntries, handlerEntries } =
    partitionRuntimeEntriesForEmission(procedureEntries);
  // Handler entries are a subset of caller entries, so caller entries alone
  // decide which generated api roots the emitted registries reference.
  const runtimeApiTypesImport = runtimeApiTypesImportPath
    ? renderRuntimeApiTypesImport(callerEntries, runtimeApiTypesImportPath)
    : '';
  const callerRegistryLines = emitProcedureRegistryEntries(
    callerEntries,
    outputFile,
    functionsDir,
    moduleName,
    useGeneratedApiTypes
  );
  const callerRegistryBody =
    callerRegistryLines.length > 0
      ? `\n${callerRegistryLines.join('\n')}\n`
      : '\n';
  const hasHandlerRegistry = handlerEntries.length > 0;
  const handlerRegistryLines = hasHandlerRegistry
    ? emitProcedureRegistryEntries(
        handlerEntries,
        outputFile,
        functionsDir,
        moduleName,
        useGeneratedApiTypes
      )
    : [];
  const handlerRegistryBody =
    handlerRegistryLines.length > 0
      ? `\n${handlerRegistryLines.join('\n')}\n`
      : '\n';
  const allEntriesAreCrpc =
    callerEntries.length > 0 && callerEntries.length === handlerEntries.length;
  const handlerRegistryDeclaration = hasHandlerRegistry
    ? allEntriesAreCrpc
      ? '\n  const handlerRegistry = procedureRegistry;\n'
      : `\n  const handlerRegistry = {${handlerRegistryBody}} as const;\n`
    : '';
  const handlerTypeDeclarations = hasHandlerRegistry
    ? `
type ProcedureHandlerContext = QueryCtx | MutationCtx;
type GeneratedProcedureHandler<
  TCtx extends ProcedureHandlerContext = ProcedureHandlerContext,
> = GeneratedRegistryHandlerForContext<
  ProcedureHandlerRegistry,
  TCtx,
  QueryCtx,
  MutationCtx
>;
`
    : '';
  const generatedRuntimeTypeArgs = hasHandlerRegistry
    ? `
  QueryCtx,
  MutationCtx,
  ProcedureCallerRegistry,
  ActionCtx,
  ProcedureHandlerRegistry
`
    : `
  QueryCtx,
  MutationCtx,
  ProcedureCallerRegistry,
  ActionCtx
`;
  const handlerExport = hasHandlerRegistry
    ? `
export function ${handlerExportName}<TCtx extends ProcedureHandlerContext>(
  ctx: TCtx
): GeneratedProcedureHandler<TCtx> {
  return generatedRuntime.getHandlerFactory()(ctx) as GeneratedProcedureHandler<TCtx>;
}
`
    : '';

  return `// biome-ignore-all format: generated
/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-unused-vars */
// This file is auto-generated by kitcn
// Do not edit manually. Run \`kitcn codegen\` to regenerate.

import {
  createGeneratedFunctionReference,
  createGeneratedRegistryRuntime,
  typedProcedureResolver,
  type GeneratedRegistryCallerForContext,${
    hasHandlerRegistry ? '\n  type GeneratedRegistryHandlerForContext,' : ''
  }
} from 'kitcn/server';
${runtimeApiTypesImport}import type { ActionCtx, MutationCtx, QueryCtx } from '${generatedServerImportPath}';
import type { OrmTriggerContext } from 'kitcn/orm';

const procedureRegistry = {${callerRegistryBody}} as const;
${handlerRegistryDeclaration}
type ProcedureCallerRegistry = typeof procedureRegistry;
${
  hasHandlerRegistry
    ? `type ProcedureHandlerRegistry = typeof handlerRegistry;
`
    : ''
}

const generatedRuntime = createGeneratedRegistryRuntime<${generatedRuntimeTypeArgs}>({
  procedureRegistry,${hasHandlerRegistry ? '\n  handlerRegistry,' : ''}
});

type MutationCallerContext = MutationCtx | OrmTriggerContext<any, MutationCtx>;
type ProcedureCallerContext = QueryCtx | MutationCallerContext | ActionCtx;
type GeneratedProcedureCaller<
  TCtx extends ProcedureCallerContext = ProcedureCallerContext,
> = GeneratedRegistryCallerForContext<
  ProcedureCallerRegistry,
  TCtx,
  QueryCtx,
  MutationCallerContext,
  ActionCtx
>;
${handlerTypeDeclarations}

export function ${callerExportName}<TCtx extends ProcedureCallerContext>(
  ctx: TCtx
): GeneratedProcedureCaller<TCtx> {
  return generatedRuntime.getCallerFactory()(
    ctx as any
  ) as GeneratedProcedureCaller<TCtx>;
}
${handlerExport}
`;
}

function hasNamedExport(
  fileCache: CodegenFileCache,
  filePath: string,
  exportName: string
): boolean {
  const source = fileCache.read(filePath);
  if (source === null) {
    return false;
  }

  const directPattern = new RegExp(
    `\\bexport\\s+(?:const|let|var|function|class|type|interface)\\s+${exportName}\\b`
  );
  if (directPattern.test(source)) {
    return true;
  }

  const namedExportsPattern = /\bexport\s*{([^}]*)}/g;
  for (const match of source.matchAll(namedExportsPattern)) {
    const exportList = match[1] ?? '';
    const listPattern = new RegExp(`\\b${exportName}\\b`);
    if (listPattern.test(exportList)) {
      return true;
    }
  }

  return false;
}

function hasDefaultExport(
  fileCache: CodegenFileCache,
  filePath: string
): boolean {
  const source = fileCache.read(filePath);
  return source !== null && DEFAULT_EXPORT_RE.test(source);
}

function createApiTree(meta: Meta): ApiTreeNode {
  const root: ApiTreeNode = { children: {}, functions: [] };

  for (const [moduleName, fns] of Object.entries(meta)) {
    const pathSegments = moduleName.split('/').filter(Boolean);
    let node = root;

    for (const segment of pathSegments) {
      node.children[segment] ??= { children: {}, functions: [] };
      node = node.children[segment]!;
    }

    for (const fnName of Object.keys(fns).sort()) {
      const fnMeta = fns[fnName] ?? {};
      const type = fnMeta.type;
      const fnType =
        type === 'query' || type === 'mutation' || type === 'action'
          ? type
          : 'query';
      node.functions.push({
        fnName,
        fnType,
        moduleName,
        fnMeta: {
          ...fnMeta,
          type: fnType,
        },
      });
    }
  }

  return root;
}

function formatMetaValue(value: unknown): string | null {
  if (typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'boolean' || typeof value === 'number') {
    return String(value);
  }
  return null;
}

function emitFnMetaLiteral(fnMeta: FnMeta): string {
  const metaProps: string[] = [];
  for (const [key, value] of Object.entries(fnMeta).sort(([a], [b]) =>
    a.localeCompare(b)
  )) {
    if (value === undefined) continue;
    const formatted = formatMetaValue(value);
    if (formatted !== null) {
      metaProps.push(`${key}: ${formatted}`);
    }
  }

  return `{ ${metaProps.join(', ')} }`;
}

function emitHttpRoutes(
  dedupedRoutes: Record<string, HttpRoute>,
  indentLevel: number
): string[] {
  const indent = '  '.repeat(indentLevel);
  const lines: string[] = [];
  for (const [routeKey, route] of Object.entries(dedupedRoutes).sort(
    ([a], [b]) => a.localeCompare(b)
  )) {
    lines.push(
      `${indent}${formatKey(routeKey)}: { path: ${JSON.stringify(route.path)}, method: ${JSON.stringify(route.method)} },`
    );
  }
  return lines;
}

function emitApiObject(
  tree: ApiTreeNode,
  pathSegments: string[],
  outputFile: string,
  functionsDir: string,
  indentLevel: number,
  dedupedRoutes: Record<string, HttpRoute>,
  hasHttpRouterExport: boolean
): string[] {
  const indent = '  '.repeat(indentLevel);
  const lines: string[] = [];

  const childKeys = Object.keys(tree.children).sort((a, b) =>
    a.localeCompare(b)
  );
  const functionEntries = [...tree.functions].sort((a, b) =>
    a.fnName.localeCompare(b.fnName)
  );

  const childSet = new Set(childKeys);
  for (const entry of functionEntries) {
    if (childSet.has(entry.fnName)) {
      throw new Error(
        `Codegen conflict at ${pathSegments.join('/')}: export "${entry.fnName}" conflicts with directory of same name.`
      );
    }
  }

  const mergedKeys = [
    ...childKeys,
    ...functionEntries.map((entry) => entry.fnName),
  ].sort((a, b) => a.localeCompare(b));

  for (const key of mergedKeys) {
    if (childSet.has(key)) {
      const childNode = tree.children[key]!;
      lines.push(`${indent}${formatKey(key)}: {`);
      lines.push(
        ...emitApiObject(
          childNode,
          [...pathSegments, key],
          outputFile,
          functionsDir,
          indentLevel + 1,
          dedupedRoutes,
          hasHttpRouterExport
        )
      );
      lines.push(`${indent}},`);
      continue;
    }

    const fnEntry = functionEntries.find((entry) => entry.fnName === key);
    if (!fnEntry) continue;

    const moduleImportPath = getModuleImportPath(
      outputFile,
      functionsDir,
      fnEntry.moduleName
    );
    const fnMetaLiteral = emitFnMetaLiteral(fnEntry.fnMeta);
    const functionRef = `createGeneratedFunctionReference<${JSON.stringify(
      fnEntry.fnType
    )}, "public", typeof import(${JSON.stringify(moduleImportPath)}).${key}>(${JSON.stringify(
      getGeneratedFunctionName(fnEntry.moduleName, key)
    )})`;

    lines.push(
      `${indent}${formatKey(key)}: createApiLeaf<${JSON.stringify(fnEntry.fnType)}, typeof import(${JSON.stringify(moduleImportPath)}).${key}>(${functionRef}, ${fnMetaLiteral}),`
    );
  }

  if (pathSegments.length === 0) {
    if (hasHttpRouterExport) {
      lines.push(`${indent}http: undefined as unknown as typeof httpRouter,`);
    }
    lines.push(`${indent}_http: {`);
    lines.push(...emitHttpRoutes(dedupedRoutes, indentLevel + 1));
    lines.push(`${indent}},`);
  }

  return lines;
}

function emitProcedureRegistryEntries(
  entries: ProcedureRegistryEntry[],
  outputFile: string,
  functionsDir: string,
  moduleName: string,
  useGeneratedApiTypes: boolean
): string[] {
  return entries
    .map((entry) => {
      const pathKey =
        entry.moduleName === moduleName
          ? entry.exportName
          : [...entry.moduleName.split('/'), entry.exportName].join('.');
      const moduleImportPath = getModuleImportPath(
        outputFile,
        functionsDir,
        entry.moduleName
      );
      const functionRefTypeAccess = useGeneratedApiTypes
        ? getBracketAccessPath(
            entry.internal ? 'generatedInternal' : 'generatedApi',
            entry.exportName === 'default'
              ? entry.moduleName.split('/')
              : [...entry.moduleName.split('/'), entry.exportName]
          )
        : `import(${JSON.stringify(moduleImportPath)}).${entry.exportName}`;
      const functionRefAccess = `createGeneratedFunctionReference<${JSON.stringify(
        entry.type
      )}, ${JSON.stringify(entry.internal ? 'internal' : 'public')}, typeof ${functionRefTypeAccess}>(${JSON.stringify(
        getGeneratedFunctionName(entry.moduleName, entry.exportName)
      )})`;
      const resolver = `(require(${JSON.stringify(moduleImportPath)}) as Record<string, unknown>)[${JSON.stringify(entry.exportName)}]`;
      return `  ${JSON.stringify(pathKey)}: [${JSON.stringify(entry.type)}, typedProcedureResolver(${functionRefAccess}, () => ${resolver})],`;
    })
    .sort((a, b) => a.localeCompare(b));
}

function getGeneratedFunctionName(
  moduleName: string,
  exportName: string
): string {
  return exportName === 'default' ? moduleName : `${moduleName}:${exportName}`;
}

function buildAuthRuntimeProcedureEntries(
  moduleName: string
): ProcedureRegistryEntry[] {
  return AUTH_RUNTIME_PROCEDURES.map((entry) => ({
    ...entry,
    moduleName,
    kind: 'crpc',
  }));
}

function buildGeneratedOrmRuntimeProcedureEntries(
  moduleName: string
): ProcedureRegistryEntry[] {
  return GENERATED_ORM_RUNTIME_PROCEDURES.map((entry) => ({
    ...entry,
    moduleName,
    kind: 'dispatch',
  }));
}

function buildGeneratedAggregateRuntimeProcedureEntries(
  moduleName: string
): ProcedureRegistryEntry[] {
  return GENERATED_AGGREGATE_RUNTIME_PROCEDURES.map((entry) => ({
    ...entry,
    moduleName,
    kind: 'dispatch',
  }));
}

function partitionRuntimeEntriesForEmission(
  entries: ProcedureRegistryEntry[]
): {
  callerEntries: ProcedureRegistryEntry[];
  handlerEntries: ProcedureRegistryEntry[];
} {
  return {
    callerEntries: entries,
    handlerEntries: entries.filter((entry) => entry.kind === 'crpc'),
  };
}

function dedupeProcedureEntries(
  entries: ProcedureRegistryEntry[]
): ProcedureRegistryEntry[] {
  const seen = new Set<string>();
  const deduped: ProcedureRegistryEntry[] = [];

  for (const entry of entries) {
    const key = `${entry.moduleName}.${entry.exportName}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    deduped.push(entry);
  }

  return deduped;
}

function shouldSuppressHttpParseWarning(error: unknown): boolean {
  return MISSING_KITCN_IMPORT_RE.test(String(error));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function resolveConvexConfig(sharedDir?: string): {
  functionsDir: string;
  outputFile: string;
  useStaticApi: boolean;
} {
  const convexConfigPath = path.join(process.cwd(), 'convex.json');
  const parsed = fs.existsSync(convexConfigPath)
    ? JSON.parse(fs.readFileSync(convexConfigPath, 'utf-8'))
    : {};
  const convexConfig = isRecord(parsed) ? parsed : {};
  // convex.json "functions" is the path to functions dir, default is "convex"
  const functionsDir =
    typeof convexConfig.functions === 'string' && convexConfig.functions
      ? convexConfig.functions
      : 'convex';
  const functionsDirPath = path.join(process.cwd(), functionsDir);

  // Default: convex/shared/api.ts, or custom sharedDir/api.ts
  const outputFile = path.join(
    process.cwd(),
    sharedDir || 'convex/shared',
    'api.ts'
  );
  const codegen = convexConfig.codegen;
  const useStaticApi = isRecord(codegen) && codegen.staticApi === true;

  return {
    functionsDir: functionsDirPath,
    outputFile,
    useStaticApi,
  };
}

export function getConvexConfig(sharedDir?: string): {
  functionsDir: string;
  outputFile: string;
} {
  const { functionsDir, outputFile } = resolveConvexConfig(sharedDir);
  return { functionsDir, outputFile };
}

/** HTTP route definition from _crpcHttpRoute */
type CRPCHttpRoute = {
  path: string;
  method: string;
};

/**
 * Check if a value is a CRPCHttpRouter (has _def.router === true)
 */
function isCRPCHttpRouter(value: unknown): value is {
  _def: {
    router: true;
    procedures: Record<string, { _crpcHttpRoute?: CRPCHttpRoute }>;
  };
} {
  return (
    typeof value === 'object' &&
    value !== null &&
    '_def' in value &&
    (value as any)._def?.router === true
  );
}

/**
 * Import a module using jiti and extract cRPC metadata from exports.
 */
async function parseModuleRuntime(
  fileCache: CodegenFileCache,
  filePath: string,
  jitiInstance: ProjectJiti,
  serverShimSpecifier: string
): Promise<{
  meta: ModuleMeta | null;
  httpRoutes: HttpRoutes;
  procedures: ProcedureMeta[];
}> {
  const source = fileCache.read(filePath);
  if (source === null) {
    throw new Error(`kitcn codegen could not read ${filePath}`);
  }
  // Bun can resolve a bare `kitcn/server` back through its own install cache,
  // so the specifier is rewritten to the project parser shim before the module
  // is evaluated. See docs/solutions/integration-issues/
  // bunx-kitcn-self-resolution-must-not-break-scaffold-codegen-20260407.md.
  const rewrittenSource = source.replaceAll(
    /from\s+(['"])kitcn\/server\1/g,
    `from ${JSON.stringify(serverShimSpecifier)}`
  );
  const result: ModuleMeta = {};
  const httpRoutes: HttpRoutes = {};
  const procedures: ProcedureMeta[] = [];
  const isHttp = filePath.endsWith('http.ts');

  // Use jiti to evaluate TypeScript files. A rewritten module is evaluated in
  // memory rather than through a sibling temp file: anchoring it to `filePath`
  // keeps its relative imports and stack traces pointing at the real module,
  // and codegen never writes to — or deletes from — the Convex directory.
  const module =
    rewrittenSource === source
      ? await jitiInstance.import(filePath)
      : await jitiInstance.evalModule(rewrittenSource, {
          async: true,
          ext: '.ts',
          filename: filePath,
          cache: projectGraphCache(),
        });

  if (!module || typeof module !== 'object') {
    if (isHttp) {
      logger.error('  http.ts: module is empty or not an object');
    }
    return { meta: null, httpRoutes: {}, procedures: [] };
  }

  // Check each export for _crpcMeta, _crpcHttpRoute, or router
  for (const [name, value] of Object.entries(module)) {
    // Skip private exports
    if (name.startsWith('_')) continue;

    // Check if this is a cRPC function with metadata. Validate concrete string
    // values so recursive Proxy exports (like Convex `internal.*` or
    // `components.*`) are ignored instead of treated as procedures.
    const meta = (value as any)?._crpcMeta as CRPCMeta | undefined;
    const procedureType =
      meta?.type === 'query' ||
      meta?.type === 'mutation' ||
      meta?.type === 'action'
        ? meta.type
        : undefined;

    if (procedureType) {
      const isInternal = meta?.internal === true;
      procedures.push({
        exportName: name,
        internal: isInternal,
        type: procedureType,
      });

      // Skip internal functions
      if (isInternal) continue;

      // Extract relevant metadata
      const fnMeta: FnMeta = { type: procedureType };

      if (meta?.auth) {
        fnMeta.auth = meta.auth;
      }

      // Copy any additional meta properties (role, ratelimit, dev, etc.)
      for (const [key, val] of Object.entries(meta ?? {})) {
        if (key !== 'type' && key !== 'internal' && val !== undefined) {
          fnMeta[key] = val;
        }
      }

      result[name] = fnMeta;
    }

    // Check if this is an HTTP procedure with route metadata
    const httpRoute = (value as any)?._crpcHttpRoute as
      | CRPCHttpRoute
      | undefined;
    if (
      typeof httpRoute?.path === 'string' &&
      typeof httpRoute?.method === 'string'
    ) {
      httpRoutes[name] = {
        path: httpRoute.path,
        method: httpRoute.method,
      };
    }

    // Check if this is a CRPCHttpRouter with _def.procedures
    if (isCRPCHttpRouter(value)) {
      // Extract routes from router's flat procedures map
      for (const [procPath, procedure] of Object.entries(
        value._def.procedures
      )) {
        const route = procedure._crpcHttpRoute;
        if (
          typeof route?.path === 'string' &&
          typeof route?.method === 'string'
        ) {
          httpRoutes[procPath] = {
            path: route.path,
            method: route.method,
          };
        }
      }
    }
  }

  return {
    meta: Object.keys(result).length > 0 ? result : null,
    httpRoutes,
    procedures,
  };
}

export type GenerateMetaOptions = {
  check?: boolean;
  debug?: boolean;
  silent?: boolean;
  scope?: CodegenScope | string;
  trimSegments?: string[];
};

export type GenerateMetaResult = {
  check: boolean;
  drift: CodegenDrift;
  functionsDir: string;
  functionCount: number;
  moduleCount: number;
  modules: string[];
  outputFile: string;
  procedureModules: string[];
  scope: CodegenScope;
};

export async function generateMeta(
  sharedDir?: string,
  options?: GenerateMetaOptions
): Promise<void> {
  await generateMetaDetailed(sharedDir, options);
}

export async function generateMetaDetailed(
  sharedDir?: string,
  options?: GenerateMetaOptions
): Promise<GenerateMetaResult> {
  const checkShimDir =
    options?.check === true
      ? fs.mkdtempSync(path.join(os.tmpdir(), 'kitcn-check-shim-'))
      : undefined;
  try {
    return await generateMetaDetailedImpl(sharedDir, options, checkShimDir);
  } finally {
    if (checkShimDir) {
      fs.rmSync(checkShimDir, { recursive: true, force: true });
    }
  }
}

async function generateMetaDetailedImpl(
  sharedDir?: string,
  options?: GenerateMetaOptions,
  checkShimDir?: string
): Promise<GenerateMetaResult> {
  const startTime = Date.now();
  const check = options?.check === true;
  const { functionsDir, outputFile, useStaticApi } =
    resolveConvexConfig(sharedDir);
  const serverOutputFile = getGeneratedServerOutputFile(functionsDir);
  const aggregateOutputFile = getGeneratedAggregateOutputFile(functionsDir);
  const ormOutputFile = getGeneratedOrmOutputFile(functionsDir);
  const crpcOutputFile = getGeneratedCrpcOutputFile(functionsDir);
  const authOutputFile = getGeneratedAuthOutputFile(functionsDir);
  const migrationsHelperOutputFile =
    getGeneratedMigrationsHelperOutputFile(functionsDir);
  const procedureNamesOutputFile =
    getGeneratedProcedureNamesOutputFile(functionsDir);
  const legacyGeneratedMigrationsOutputFile = path.join(
    functionsDir,
    GENERATED_DIR,
    'migrations.ts'
  );
  const legacyGeneratedMigrationsRuntimeOutputFile = path.join(
    functionsDir,
    GENERATED_DIR,
    'migrations.runtime.ts'
  );
  const legacyGeneratedMigrationsUnderscoreOutputFile = path.join(
    functionsDir,
    GENERATED_DIR,
    '_migrations.ts'
  );
  const generatedAuthModuleName = getModuleNameFromOutputFile(
    authOutputFile,
    functionsDir
  );
  const debug = options?.debug ?? false;
  const silent = options?.silent ?? false;
  const scope = normalizeCodegenScope(options?.scope);
  const { generateApi, generateAuth, modeLabel } =
    resolveGenerationMode(options);
  const normalizedTrimSegments = normalizeTrimSegments(options?.trimSegments);

  if (debug && !silent) {
    if (generateApi) {
      logger.info('Scanning Convex functions for cRPC metadata...\n');
    } else {
      logger.info(`Running kitcn codegen (mode=${modeLabel})...\n`);
    }
  }

  const meta: Meta = {};
  const allHttpRoutes: HttpRoutes = {};
  const procedureEntries: ProcedureRegistryEntry[] = [];
  const procedureNameLookup: ProcedureNameLookup = {};
  const fatalParseFailures: Array<{ file: string; error: unknown }> = [];
  let supportPlaceholderState: GeneratedSupportPlaceholderState = {
    createdFiles: [],
    replacedFiles: [],
  };
  const runtimeFilesPreservedFromParseFailures = new Set<string>();
  let totalFunctions = 0;
  // One cache per run, never per process: a watch cycle re-runs codegen exactly
  // because the filesystem changed, so each run must start from disk.
  const checkCache: CheckCodegenFileCache | null = check
    ? createCheckCodegenFileCache()
    : null;
  const fileCache: CodegenFileCache = checkCache ?? createCodegenFileCache();
  const authFilePath = path.join(functionsDir, 'auth.ts');
  const hasAuthFile = fileCache.read(authFilePath) !== null;
  const hasAuthDefaultExport = hasDefaultExport(fileCache, authFilePath);
  const authContract = { hasAuthFile, hasAuthDefaultExport };
  // One jiti instance per run: the alias map, the tsconfig parse and the parse
  // shim I/O are rebuilt on every construction. In `--check` mode, place the
  // server parser shim inside a disposable os.tmpdir() directory so the user's
  // repository (including `node_modules/.kitcn`) is never mutated.
  const projectJitiOptions = checkShimDir
    ? { shimDir: checkShimDir }
    : undefined;
  let sharedJitiInstance: ProjectJiti | undefined;
  const getSharedJitiInstance = () =>
    (sharedJitiInstance ??= createProjectJiti(
      process.cwd(),
      projectJitiOptions
    ));

  // One walk per run. Everything codegen writes between here and the parse loop
  // lands in `generated/`, which `isValidConvexFile` rejects, so re-walking
  // could only ever return the same modules — and taking one snapshot is what
  // guarantees the runtime placeholders and the parse candidates agree.
  const convexModuleFiles = listFilesRecursive(functionsDir).filter(
    (file) => file.endsWith('.ts') && isValidConvexFile(file)
  );
  const schemaRuntimeModules = convexModuleFiles.map((file) =>
    file.replace(TS_EXTENSION_RE, '')
  );
  const releaseSchemaRuntimePlaceholders = registerRuntimePlaceholders(
    functionsDir,
    schemaRuntimeModules,
    resolveModuleRuntimeExportNames(
      schemaRuntimeModules,
      normalizedTrimSegments
    ),
    { check }
  );
  const schemaMetadata = await (async () => {
    try {
      return await withCodegenParseSentinel(() =>
        resolveSchemaMetadataForCodegen(
          functionsDir,
          debug,
          getSharedJitiInstance
        )
      );
    } finally {
      releaseSchemaRuntimePlaceholders();
    }
  })();
  const hasOrmSchemaMetadata = schemaMetadata.hasOrmSchema;
  const hasRelationsMetadata = schemaMetadata.hasRelations;
  const hasRelationsExport = hasNamedExport(
    fileCache,
    path.join(functionsDir, 'schema.ts'),
    'relations'
  );
  const hasSchemaTriggersExport = hasNamedExport(
    fileCache,
    path.join(functionsDir, 'schema.ts'),
    'triggers'
  );
  const hasDedicatedTriggersExport = hasNamedExport(
    fileCache,
    path.join(functionsDir, 'triggers.ts'),
    'triggers'
  );
  const hasMigrationsManifest = fs.existsSync(
    path.join(functionsDir, 'migrations', 'manifest.ts')
  );
  if (hasRelationsExport) {
    throw new Error(
      'Codegen error: do not export `relations` from schema.ts. Chain relations on the default schema export with `defineSchema(...).relations(...)`.'
    );
  }
  if (hasSchemaTriggersExport || hasDedicatedTriggersExport) {
    throw new Error(
      'Codegen error: do not export `triggers` from schema.ts or triggers.ts. Chain triggers on the default schema export with `defineSchema(...).relations(...).triggers(...)`.'
    );
  }
  const hasOrmSchema = hasOrmSchemaMetadata;

  const convexGeneratedServerFile = getConvexGeneratedServerFile(functionsDir);
  const procedureNameLookupBeforeUpgrade =
    fileCache.read(procedureNamesOutputFile) === null
      ? readLegacyProcedureNameLookup(fileCache, serverOutputFile)
      : undefined;
  supportPlaceholderState = ensureGeneratedSupportPlaceholders(
    fileCache,
    functionsDir,
    {
      includeAuth: generateAuth,
      procedureNameLookup: procedureNameLookupBeforeUpgrade,
      replaceServer: convexGeneratedServerFile === undefined,
    }
  );

  const emitServerFile = () =>
    fileCache.writeIfChanged(
      serverOutputFile,
      emitGeneratedServerFile(
        serverOutputFile,
        functionsDir,
        hasOrmSchema,
        schemaMetadata.hasAggregateIndexes,
        hasMigrationsManifest
      )
    );

  // `generated/server.ts` is codegen's own output, and every procedure module
  // imports it, so the parse loop below evaluates it. Emitting it first is what
  // makes a stale copy — one written by an older kitcn, against a since-changed
  // schema, or edited by hand — recoverable instead of fatal: whatever is on
  // disk is replaced before anything can import it.
  //
  // It value-imports Convex's own `_generated` module, which `convex codegen`
  // has not written yet on a first run, so the bootstrap placeholder keeps
  // owning that window.
  if (convexGeneratedServerFile) {
    emitServerFile();
  }

  if (generateApi) {
    // Signal to createEnv that we are in the CLI's Node.js parse context.
    // Use globalThis instead of process.env so Convex's auth-config env-var
    // scanner never sees this as a required dashboard variable.
    (globalThis as Record<string, unknown>).__KITCN_CODEGEN__ = true;

    let releaseRuntimePlaceholders = () => {};
    try {
      const jitiInstance = getSharedJitiInstance();
      // Resolved once instead of once per parsed module.
      const serverShimSpecifier = normalizeImportPath(
        getProjectServerParserShimPath(process.cwd(), projectJitiOptions)
      );

      // A module deleted between the walk and here reads as empty rather than
      // aborting the run: watch mode re-runs on that deletion anyway.
      const parseCandidateFiles = convexModuleFiles.filter((file) =>
        hasPotentialCodegenExports(
          fileCache.read(path.join(functionsDir, file)) ?? '',
          file
        )
      );
      const existingRuntimeFilesBeforeParse = new Set(
        listGeneratedRuntimeFiles(functionsDir)
      );
      const runtimePlaceholderModules = [
        ...new Set([
          ...schemaRuntimeModules,
          ...(hasOrmSchema ? ['generated/server'] : []),
          ...(hasOrmSchema ? ['generated/aggregate'] : []),
          ...(generateAuth ? [generatedAuthModuleName] : []),
        ]),
      ];
      const placeholderRuntimeExportNames = resolveModuleRuntimeExportNames(
        runtimePlaceholderModules,
        normalizedTrimSegments
      );
      releaseRuntimePlaceholders = registerRuntimePlaceholders(
        functionsDir,
        runtimePlaceholderModules,
        placeholderRuntimeExportNames,
        { check }
      );

      await withSharedProjectGraph(async () => {
        for (const file of parseCandidateFiles) {
          const filePath = path.join(functionsDir, file);
          // Use path (minus .ts) as namespace key: 'items/queries' for nested files
          const moduleName = file.replace(TS_EXTENSION_RE, '');

          try {
            const {
              meta: moduleMeta,
              httpRoutes,
              procedures,
            } = await parseModuleRuntime(
              fileCache,
              filePath,
              jitiInstance,
              serverShimSpecifier
            );

            if (moduleMeta) {
              meta[moduleName] = moduleMeta;
              const fnCount = Object.keys(moduleMeta).length;
              totalFunctions += fnCount;
              if (debug && !silent) {
                logger.info(`  ✓ ${moduleName}: ${fnCount} functions`);
              }
            }

            // Merge HTTP routes
            if (Object.keys(httpRoutes).length > 0 && debug && !silent) {
              logger.info(
                `  ✓ ${moduleName}: ${Object.keys(httpRoutes).length} HTTP routes`
              );
            }
            Object.assign(allHttpRoutes, httpRoutes);

            for (const procedure of procedures) {
              procedureEntries.push({
                moduleName,
                exportName: procedure.exportName,
                internal: procedure.internal,
                type: procedure.type,
                kind: 'crpc',
              });
            }

            const procedureNameEntries = buildProcedureNameLookupEntries({
              file,
              fileCache,
              filePath,
              moduleName,
              procedures,
            });
            if (procedureNameEntries.length > 0) {
              procedureNameLookup[file] = procedureNameEntries;
            }
          } catch (error) {
            const runtimeFile = getGeneratedRuntimeOutputFile(
              functionsDir,
              moduleName
            );
            if (existingRuntimeFilesBeforeParse.has(runtimeFile)) {
              runtimeFilesPreservedFromParseFailures.add(runtimeFile);
            }
            const shouldLogParseFailure =
              debug ||
              (file === 'http.ts' && !shouldSuppressHttpParseWarning(error));
            const shouldTreatParseFailureAsFatal = !(
              file === 'http.ts' && shouldSuppressHttpParseWarning(error)
            );
            if (shouldLogParseFailure) {
              logger.error(`  ⚠ Failed to parse ${file}:`, error);
            }
            if (shouldTreatParseFailureAsFatal) {
              fatalParseFailures.push({ file, error });
            }
          }
        }
      });
    } finally {
      releaseRuntimePlaceholders();
      // biome-ignore lint/performance/noDelete: globalThis property, not a plain object — delete is correct here
      delete (globalThis as Record<string, unknown>).__KITCN_CODEGEN__;
    }
  }

  if (fatalParseFailures.length > 0) {
    for (const createdSupportPlaceholder of supportPlaceholderState.createdFiles) {
      fileCache.remove(createdSupportPlaceholder);
    }
    for (const replacedSupportFile of supportPlaceholderState.replacedFiles) {
      fileCache.write(
        replacedSupportFile.filePath,
        replacedSupportFile.content
      );
    }

    const failureSummary = fatalParseFailures
      .map(
        ({ file, error }) =>
          `- ${file}: ${error instanceof Error ? error.message : String(error)}`
      )
      .join('\n');
    throw new Error(
      `kitcn codegen aborted because module parsing failed:\n${failureSummary}`
    );
  }

  cleanupGeneratedPluginArtifacts(fileCache, functionsDir);

  if (generateApi) {
    // Dedupe HTTP routes: prefer nested paths (todos.get) over flat (get)
    // by keeping only routes where no other route has same path with longer key
    const routesByPath = new Map<string, { key: string; route: HttpRoute }[]>();
    for (const [key, route] of Object.entries(allHttpRoutes)) {
      const pathKey = `${route.path}:${route.method}`;
      const existing = routesByPath.get(pathKey) || [];
      existing.push({ key, route });
      routesByPath.set(pathKey, existing);
    }

    // Keep only the longest key for each path (nested paths are longer)
    const dedupedRoutes: Record<string, HttpRoute> = {};
    for (const entries of routesByPath.values()) {
      const best = entries.reduce((a, b) =>
        a.key.length >= b.key.length ? a : b
      );
      dedupedRoutes[best.key] = best.route;
    }

    const schemaImportPath = getSchemaImportPath(outputFile, functionsDir);
    const httpImportPath = getHttpImportPath(outputFile, functionsDir);
    const schemaFilePath = path.join(functionsDir, 'schema.ts');
    const hasTablesExport = hasNamedExport(fileCache, schemaFilePath, 'tables');
    const needsInferSelectModelImport = hasTablesExport;
    const needsInferInsertModelImport = hasTablesExport;
    const hasHttpRouterExport = hasNamedExport(
      fileCache,
      path.join(functionsDir, 'http.ts'),
      'httpRouter'
    );

    const apiTree = createApiTree(meta);
    const hasRootHttpNamespace =
      Object.hasOwn(apiTree.children, 'http') ||
      apiTree.functions.some((entry) => entry.fnName === 'http');
    if (hasRootHttpNamespace) {
      throw new Error(
        'Codegen conflict: root "http" namespace is reserved for generated HTTP router types. Rename your Convex module/function.'
      );
    }
    const apiObjectLines = emitApiObject(
      apiTree,
      [],
      outputFile,
      functionsDir,
      1,
      dedupedRoutes,
      hasHttpRouterExport
    );
    const apiObjectBody =
      apiObjectLines.length > 0 ? `\n${apiObjectLines.join('\n')}\n` : '\n';

    const serverTypeImports =
      'import type { inferApiInputs, inferApiOutputs } from "kitcn/server";';

    const ormTypeImports = [
      needsInferInsertModelImport ? 'InferInsertModel' : null,
      needsInferSelectModelImport ? 'InferSelectModel' : null,
    ].filter((item): item is string => !!item);

    const optionalImports = [
      ormTypeImports.length > 0
        ? `import type { ${ormTypeImports.join(', ')} } from "kitcn/orm";`
        : null,
      hasHttpRouterExport
        ? `import type { httpRouter } from ${JSON.stringify(httpImportPath)};`
        : null,
      hasTablesExport
        ? `import type { tables } from ${JSON.stringify(schemaImportPath)};`
        : null,
    ]
      .filter((line): line is string => !!line)
      .join('\n');

    const apiTypeLine = 'export type Api = typeof api;';

    const optionalTypeExports = [
      hasTablesExport
        ? `
export type TableName = keyof typeof tables;
export type Select<T extends TableName> = InferSelectModel<(typeof tables)[T]>;
export type Insert<T extends TableName> = InferInsertModel<(typeof tables)[T]>;`
        : null,
    ]
      .filter((entry): entry is string => !!entry)
      .join('\n');

    const output = `// biome-ignore-all format: generated
// This file is auto-generated by kitcn
// Do not edit manually. Run \`kitcn codegen\` to regenerate.

import { createApiLeaf, createGeneratedFunctionReference } from "kitcn/server";
${serverTypeImports}
${optionalImports ? `\n${optionalImports}` : ''}

export const api = {${apiObjectBody}} as const;

${apiTypeLine}
export type ApiInputs = inferApiInputs<Api>;
export type ApiOutputs = inferApiOutputs<Api>;
${optionalTypeExports}
`;

    const outputDirname = path.dirname(outputFile);
    fileCache.ensureDir(outputDirname);
    fileCache.writeIfChanged(outputFile, output);
  } else {
    fileCache.remove(outputFile);
  }

  const generatedOutputDirname = path.dirname(serverOutputFile);
  fileCache.ensureDir(generatedOutputDirname);

  // A no-op when the pre-parse emit above already ran; this is what replaces
  // the bootstrap placeholder once Convex's `_generated` module exists.
  emitServerFile();
  // Scoped runs never populate the lookup, so rewriting it here would silently
  // blank every procedure name the last full run recorded.
  if (generateApi) {
    fileCache.writeIfChanged(
      procedureNamesOutputFile,
      emitGeneratedProcedureNamesFile(procedureNameLookup)
    );
  }
  if (hasOrmSchema) {
    fileCache.writeIfChanged(
      aggregateOutputFile,
      emitGeneratedAggregateFile(aggregateOutputFile, functionsDir)
    );
  } else {
    fileCache.remove(aggregateOutputFile);
  }
  fileCache.remove(ormOutputFile);
  fileCache.remove(crpcOutputFile);

  const migrationsOutput = emitGeneratedMigrationsFile(
    migrationsHelperOutputFile,
    functionsDir,
    hasRelationsMetadata
  );
  fileCache.writeIfChanged(migrationsHelperOutputFile, migrationsOutput);
  fileCache.remove(legacyGeneratedMigrationsOutputFile);
  fileCache.remove(legacyGeneratedMigrationsRuntimeOutputFile);
  fileCache.remove(legacyGeneratedMigrationsUnderscoreOutputFile);

  if (generateAuth) {
    const authOutput = emitGeneratedAuthFile(
      authOutputFile,
      functionsDir,
      hasOrmSchema,
      authContract
    );
    fileCache.writeIfChanged(authOutputFile, authOutput);
  } else {
    fileCache.remove(authOutputFile);
  }

  fileCache.remove(getLegacyGeneratedOutputFile(functionsDir));

  const mergedProcedureEntries = dedupeProcedureEntries([
    ...(hasOrmSchema
      ? buildGeneratedOrmRuntimeProcedureEntries('generated/server')
      : []),
    ...(hasOrmSchema
      ? buildGeneratedAggregateRuntimeProcedureEntries('generated/aggregate')
      : []),
    ...(generateApi ? procedureEntries : []),
    ...(generateAuth && hasAuthDefaultExport
      ? buildAuthRuntimeProcedureEntries(generatedAuthModuleName)
      : []),
  ]);

  const runtimeProcedureEntriesByModule = new Map<
    string,
    ProcedureRegistryEntry[]
  >();

  for (const entry of mergedProcedureEntries) {
    if (RUNTIME_CALLER_RESERVED_EXPORTS.has(entry.exportName)) {
      throw new Error(
        `Codegen conflict: "${entry.moduleName}.${entry.exportName}" uses reserved runtime caller namespace "${entry.exportName}". Rename the procedure export.`
      );
    }
    const existingEntries = runtimeProcedureEntriesByModule.get(
      entry.moduleName
    );
    if (existingEntries) {
      existingEntries.push(entry);
      continue;
    }
    runtimeProcedureEntriesByModule.set(entry.moduleName, [entry]);
  }

  const runtimeOutputFiles: string[] = [];
  const runtimeExportNames = resolveModuleRuntimeExportNames(
    [...runtimeProcedureEntriesByModule.keys()],
    normalizedTrimSegments
  );
  for (const [moduleName, moduleEntries] of [
    ...runtimeProcedureEntriesByModule,
  ].sort(([moduleA], [moduleB]) => moduleA.localeCompare(moduleB))) {
    const runtimeOutputFile = getGeneratedRuntimeOutputFile(
      functionsDir,
      moduleName
    );
    const runtimeOutput = emitGeneratedModuleRuntimeFile(
      fileCache,
      runtimeOutputFile,
      functionsDir,
      moduleName,
      moduleEntries,
      runtimeExportNames,
      useStaticApi
    );
    fileCache.ensureDir(path.dirname(runtimeOutputFile));
    fileCache.writeIfChanged(runtimeOutputFile, runtimeOutput);
    runtimeOutputFiles.push(runtimeOutputFile);
  }
  const runtimeOutputFileSet = new Set(runtimeOutputFiles);
  const existingRuntimeFiles = listGeneratedRuntimeFiles(functionsDir);
  for (const existingRuntimeFile of existingRuntimeFiles) {
    if (
      runtimeOutputFileSet.has(existingRuntimeFile) ||
      runtimeFilesPreservedFromParseFailures.has(existingRuntimeFile)
    ) {
      continue;
    }
    fileCache.remove(existingRuntimeFile);
  }

  const elapsed = ((Date.now() - startTime) / 1000).toFixed(2);
  const time = new Date().toLocaleTimeString('en-US', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });

  if (!silent) {
    if (debug) {
      if (generateApi) {
        logger.success(`\nGenerated ${outputFile}`);
      } else {
        logger.info(`\nRemoved ${outputFile}`);
      }
      logger.success(`Generated ${serverOutputFile}`);
      if (hasOrmSchema) {
        logger.success(`Generated ${aggregateOutputFile}`);
      } else {
        logger.info(`Removed ${aggregateOutputFile}`);
      }
      logger.success(`Generated ${migrationsHelperOutputFile}`);
      if (generateAuth) {
        logger.success(`Generated ${authOutputFile}`);
      } else {
        logger.info(`Removed ${authOutputFile}`);
      }
      for (const runtimeOutputFile of runtimeOutputFiles) {
        logger.success(`Generated ${runtimeOutputFile}`);
      }
      if (generateApi) {
        logger.info(
          `   ${Object.keys(meta).length} modules, ${totalFunctions} functions`
        );
      } else {
        logger.info('   cRPC scan skipped for scoped generation');
      }
    } else {
      logger.success(`${time} Convex api ready! (${elapsed}s)`);
    }
  }

  const modules = Object.keys(meta).sort((a, b) => a.localeCompare(b));
  const procedureModules = [...runtimeProcedureEntriesByModule.keys()].sort(
    (a, b) => a.localeCompare(b)
  );
  const drift: CodegenDrift = checkCache
    ? checkCache.getDrift(process.cwd())
    : { missing: [], modified: [], stale: [] };

  return {
    check,
    drift,
    functionsDir,
    functionCount: totalFunctions,
    moduleCount: modules.length,
    modules,
    outputFile,
    procedureModules,
    scope,
  };
}
