import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { createTypeScriptProxy } from '../utils/typescript-runtime.js';
import { classifyCompilerResult } from './diagnostics.js';
import {
  compareCodeUnit,
  type GroupNode,
  LEAF_HELPER_DTS,
  LEAF_HELPER_TS,
  parseApiSurface,
  renderApiBarrelDts,
  renderDomainShardTs,
  renderHttpShardTs,
  renderModelsShardTs,
  resolveDomainShardStems,
} from './parse.js';
import {
  type ContractLeak,
  findContractLeaks,
  hasGeneratedContractHeader,
  loadLeakScanTsconfigRules,
  normalizeLf,
  rewriteEmittedShardDts,
} from './rewrite.js';
import { isStaticDataModelFile, TABLE_IDS_FILENAME } from './table-ids.js';

const require = createRequire(import.meta.url);
const typescript = createTypeScriptProxy();

export type ContractDriftReport = {
  readonly missing: readonly string[];
  readonly modified: readonly string[];
  readonly stale: readonly string[];
};

export type EmitContractsOptions = {
  readonly check?: boolean;
  readonly compilerBin?: string;
  readonly functionsDir?: string;
  readonly libDir?: string;
  readonly outDir?: string;
  readonly rewriteTableIds?: boolean;
  readonly root?: string;
  readonly sharedDir?: string;
};

export type EmitContractsResult = {
  readonly allowlistedBackendDiagnostics: number;
  readonly compiler: string;
  readonly domainsTargeted: number;
  readonly drift: ContractDriftReport;
  readonly emitMs: number;
  readonly error: string | null;
  readonly exitCode: 0 | 1 | 2;
  readonly leaks: readonly ContractLeak[];
  readonly mode: 'write' | 'check';
  readonly ok: boolean;
  readonly outDir: string;
  readonly pruned: readonly string[];
  readonly totalBytes: number;
  readonly totalFiles: number;
  readonly totalMs: number;
  readonly unchanged: number;
  readonly written: number;
};

const ENV_FILE_PREFIX = '.env.';
const JS_SCRIPT_EXT_RE = /\.[cm]?js$/i;
const NATIVE_WIN_EXT_RE = /\.(?:exe|cmd|bat|com)$/i;
const NODE_SHEBANG_RE = /^#!.*\b(?:node|bun)(?:\s|$)/i;
const LINE_BREAK_RE = /\r?\n/;
const TRAILING_WILDCARD_RE = /\/\*$/;
const MIRROR_SKIP_TOP_LEVEL_NAMES = new Set([
  '.concave',
  '.convex',
  '.env',
  '.git',
  '.next',
  '.tmp',
  '.turbo',
  'node_modules',
]);

/**
 * Returns true when `filePath` is a JavaScript compiler entrypoint (`.js`/`.mjs`/`.cjs`,
 * a symlink resolving to one, or an extensionless `#!/usr/bin/env node` / `bun`
 * shebang script such as `typescript/bin/tsc`) that must be spawned via
 * `process.execPath` for cross-platform (especially Windows) compatibility.
 */
export function isNodeScriptFile(filePath: string): boolean {
  if (JS_SCRIPT_EXT_RE.test(filePath)) {
    return true;
  }
  if (NATIVE_WIN_EXT_RE.test(filePath)) {
    return false;
  }
  try {
    const resolved = fs.realpathSync(filePath);
    if (JS_SCRIPT_EXT_RE.test(resolved)) {
      return true;
    }
    const fd = fs.openSync(resolved, 'r');
    try {
      const buf = Buffer.alloc(128);
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
      const header = buf.toString('utf8', 0, bytesRead);
      const firstLine = header.split(LINE_BREAK_RE, 1)[0] ?? '';
      return NODE_SHEBANG_RE.test(firstLine);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

/**
 * Resolves the subprocess command and argument list for invoking `compilerBin`.
 * Node/JS compiler scripts (including extensionless `typescript/bin/tsc`) run
 * under `process.execPath`, while native binaries (`tsgo`, `.exe`) run directly.
 */
export function resolveCompilerInvocation(
  compilerBin: string,
  args: readonly string[]
): { readonly args: string[]; readonly command: string } {
  if (isNodeScriptFile(compilerBin)) {
    return {
      command: process.execPath,
      args: [compilerBin, ...args],
    };
  }
  return {
    command: compilerBin,
    args: [...args],
  };
}

function sha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function toPosix(filePath: string): string {
  return filePath.replaceAll('\\', '/');
}

function ensureRelativePosix(value: string): string {
  const posix = toPosix(value);
  if (posix.startsWith('.') || posix.startsWith('/')) {
    return posix;
  }
  return `./${posix}`;
}

/**
 * TypeScript's module-specifier serializer ignores paths containing `/.git`,
 * `/node_modules/.`, or `/.#`. When codegen runs inside a git worktree stage
 * under an isolated linker, mirroring into a neutral directory keeps package
 * specifiers portable and avoids spurious TS2883 failures.
 */
export function hasTsIgnoredPathSegment(dirPath: string): boolean {
  const posix = toPosix(dirPath);
  return (
    posix.includes('/.git/') ||
    posix.endsWith('/.git') ||
    posix.includes('/node_modules/.') ||
    posix.includes('/.#')
  );
}

function isWithinDir(targetAbs: string, dirAbs: string): boolean {
  const rel = path.relative(dirAbs, targetAbs);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function findAncestorNodeModulesDirs(startDir: string): string[] {
  const dirs: string[] = [];
  const seen = new Set<string>();
  let current = path.resolve(startDir);
  for (;;) {
    const candidate = path.join(current, 'node_modules');
    if (fs.existsSync(candidate)) {
      try {
        if (fs.statSync(candidate).isDirectory()) {
          const canonical = fs.realpathSync(candidate);
          if (!seen.has(canonical)) {
            seen.add(canonical);
            dirs.push(canonical);
          }
        }
      } catch {
        // Ignore unreadable ancestor node_modules.
      }
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  // Furthest ancestor first, nearest (`<root>/node_modules`) last so nested
  // mirror levels preserve exact Node/TypeScript module resolution order.
  return dirs.reverse();
}

function removeMirrorDir(dirPath: string): void {
  const stack = [dirPath];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      continue;
    }
    try {
      fs.chmodSync(current, stat.mode | 0o700);
    } catch {
      // Best-effort permission restoration before recursive removal.
    }
    try {
      for (const entry of fs.readdirSync(current)) {
        stack.push(path.join(current, entry));
      }
    } catch {
      // Ignore unreadable directories during cleanup.
    }
  }
  try {
    fs.rmSync(dirPath, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup of disposable temp mirror.
  }
}

/**
 * Mirrors the project's Convex roots (excluding `.env*` secrets and `outDir`)
 * plus `package.json`, `tsconfig.json`, `convex.json`, and ancestor
 * `node_modules` symlinks into a disposable `os.tmpdir()` directory so contract
 * compilation never writes inside the user's repo, works in hoisted monorepos,
 * and avoids `/.git/` worktree path issues.
 */
function createCompilationMirror(params: {
  readonly functionsDir: string;
  readonly libDir: string;
  readonly outDir: string;
  readonly root: string;
  readonly sharedDir: string;
}): { readonly mirrorRoot: string; readonly tmpBase: string } {
  const tmpBase = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'kitcn-contracts-root-'))
  );
  try {
    const symlinkType = process.platform === 'win32' ? 'junction' : 'dir';
    const ancestorNodeModules = findAncestorNodeModulesDirs(params.root);
    let mirrorRoot = tmpBase;

    if (ancestorNodeModules.length > 0) {
      let levelDir = tmpBase;
      for (let i = 0; i < ancestorNodeModules.length; i += 1) {
        if (i > 0) {
          levelDir = path.join(levelDir, `p${String(i)}`);
          fs.mkdirSync(levelDir, { recursive: true });
        }
        fs.symlinkSync(
          ancestorNodeModules[i]!,
          path.join(levelDir, 'node_modules'),
          symlinkType
        );
      }
      mirrorRoot = levelDir;
    }

    const dirsToCopy = new Set<string>();
    let copyFlatRoot = false;
    for (const absDir of [
      params.functionsDir,
      params.libDir,
      params.sharedDir,
    ]) {
      if (!fs.existsSync(absDir)) {
        continue;
      }
      if (!isWithinDir(absDir, params.root)) {
        continue;
      }
      const rel = path.relative(params.root, absDir);
      if (rel === '' || rel === '.') {
        copyFlatRoot = true;
        continue;
      }
      const topSegment = rel.split(path.sep)[0];
      if (topSegment && topSegment !== '.' && topSegment !== '..') {
        dirsToCopy.add(topSegment);
      }
    }

    const copyFilter = (src: string) => {
      const name = path.basename(src);
      if (
        name === '.env' ||
        name.startsWith(ENV_FILE_PREFIX) ||
        name === 'node_modules' ||
        name === '.git'
      ) {
        return false;
      }
      if (path.resolve(src) === path.resolve(params.outDir)) {
        return false;
      }
      return true;
    };

    if (copyFlatRoot) {
      for (const entry of fs.readdirSync(params.root, {
        withFileTypes: true,
      })) {
        if (
          MIRROR_SKIP_TOP_LEVEL_NAMES.has(entry.name) ||
          entry.name.startsWith(ENV_FILE_PREFIX)
        ) {
          continue;
        }
        const srcEntry = path.join(params.root, entry.name);
        if (path.resolve(srcEntry) === path.resolve(params.outDir)) {
          continue;
        }
        fs.cpSync(srcEntry, path.join(mirrorRoot, entry.name), {
          recursive: true,
          filter: copyFilter,
        });
      }
    } else {
      for (const topSegment of dirsToCopy) {
        const srcDir = path.join(params.root, topSegment);
        const dstDir = path.join(mirrorRoot, topSegment);
        fs.cpSync(srcDir, dstDir, {
          recursive: true,
          filter: copyFilter,
        });
      }
    }

    for (const fileName of ['package.json', 'tsconfig.json', 'convex.json']) {
      const srcFile = path.join(params.root, fileName);
      const dstFile = path.join(mirrorRoot, fileName);
      if (fs.existsSync(srcFile) && !fs.existsSync(dstFile)) {
        fs.cpSync(srcFile, dstFile);
      }
    }

    return { tmpBase, mirrorRoot };
  } catch (error) {
    removeMirrorDir(tmpBase);
    throw error;
  }
}

function writeIfChanged(filePath: string, content: string): boolean {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  if (fs.existsSync(filePath)) {
    const prev = fs.readFileSync(filePath, 'utf8');
    if (sha256(prev) === sha256(content)) {
      return false;
    }
  }
  fs.writeFileSync(filePath, content, 'utf8');
  return true;
}

function readConvexJsonConfig(root: string): {
  functions: string;
  typescriptCompiler: string | null;
} {
  const convexJsonPath = path.join(root, 'convex.json');
  if (!fs.existsSync(convexJsonPath)) {
    return { functions: 'convex', typescriptCompiler: null };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(convexJsonPath, 'utf8')) as {
      functions?: unknown;
      typescriptCompiler?: unknown;
    };
    return {
      functions:
        typeof parsed.functions === 'string' && parsed.functions.length > 0
          ? parsed.functions
          : 'convex',
      typescriptCompiler:
        typeof parsed.typescriptCompiler === 'string'
          ? parsed.typescriptCompiler
          : null,
    };
  } catch {
    return { functions: 'convex', typescriptCompiler: null };
  }
}

function findAncestorNodeModulesBin(
  startDir: string,
  relCandidate: string
): string | null {
  let current = path.resolve(startDir);
  for (;;) {
    const candidate = path.join(current, 'node_modules', relCandidate);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

function resolveDeclarationCompiler(
  root: string,
  explicitBin?: string,
  configuredCompiler?: string | null
): { bin: string; label: string } {
  if (explicitBin) {
    const resolved = path.resolve(root, explicitBin);
    return { bin: resolved, label: path.basename(resolved) };
  }

  if (configuredCompiler === 'tsgo') {
    const tsgoBin =
      findAncestorNodeModulesBin(
        root,
        '@typescript/native-preview/bin/tsgo.js'
      ) ?? findAncestorNodeModulesBin(root, '.bin/tsgo');
    if (tsgoBin) {
      return { bin: tsgoBin, label: 'tsgo' };
    }
  }

  const projectTsc = findAncestorNodeModulesBin(root, 'typescript/bin/tsc');
  if (projectTsc) {
    return { bin: projectTsc, label: 'tsc' };
  }

  const ownTsc = require.resolve('typescript/bin/tsc');
  return { bin: ownTsc, label: 'tsc' };
}

function commonAncestorDir(dirs: readonly string[]): string {
  const resolved = dirs.map((d) => path.resolve(d));
  const first = resolved[0];
  if (!first) {
    return process.cwd();
  }
  let current = first;
  for (let i = 1; i < resolved.length; i += 1) {
    const target = resolved[i]!;
    while (!isWithinDir(target, current)) {
      const parent = path.dirname(current);
      if (parent === current) {
        return current;
      }
      current = parent;
    }
  }
  return current;
}

function loadProjectTsPaths(params: {
  readonly compileRoot: string;
  readonly functionsDir: string;
  readonly outDir: string;
  readonly root: string;
  readonly sharedDir: string;
}): {
  baseUrl: string | null;
  externalTargetDirs: string[];
  paths: Record<string, string[]>;
} {
  const merged: Record<string, string[]> = {};
  const externalTargetDirs: string[] = [];
  let resolvedBaseUrl: string | null = null;
  const tsconfigCandidates = [
    path.join(params.root, 'tsconfig.json'),
    path.join(params.functionsDir, 'tsconfig.json'),
  ];
  const rootHasIgnoredSegment = hasTsIgnoredPathSegment(params.root);

  const remapTargetToCompileRoot = (absTarget: string): string[] => {
    if (
      params.compileRoot !== params.root &&
      isWithinDir(absTarget, params.root)
    ) {
      const candidate = path.join(
        params.compileRoot,
        path.relative(params.root, absTarget)
      );
      const hasWildcard = TRAILING_WILDCARD_RE.test(candidate);
      const probe = candidate.replace(TRAILING_WILDCARD_RE, '');
      if (probe === params.compileRoot) {
        return rootHasIgnoredSegment ? [candidate] : [candidate, absTarget];
      }
      if (hasWildcard) {
        if (fs.existsSync(probe)) {
          return [candidate];
        }
      } else if (
        fs.existsSync(candidate) ||
        (path.dirname(candidate) !== params.compileRoot &&
          fs.existsSync(path.dirname(candidate)))
      ) {
        return [candidate];
      }
    }
    return [absTarget];
  };

  const seenConfigs = new Set<string>();
  for (const configPath of tsconfigCandidates) {
    const resolvedConfigPath = path.resolve(configPath);
    if (seenConfigs.has(resolvedConfigPath) || !fs.existsSync(configPath)) {
      continue;
    }
    seenConfigs.add(resolvedConfigPath);
    try {
      const readResult = typescript.readConfigFile(configPath, (p) =>
        fs.readFileSync(p, 'utf8')
      );
      if (readResult.error || !readResult.config) {
        continue;
      }
      const parsed = typescript.parseJsonConfigFileContent(
        readResult.config,
        typescript.sys,
        path.dirname(configPath)
      );
      if (
        resolvedBaseUrl === null &&
        typeof parsed.options.baseUrl === 'string' &&
        parsed.options.baseUrl.length > 0
      ) {
        const remappedBase = remapTargetToCompileRoot(
          path.resolve(parsed.options.baseUrl)
        )[0];
        if (remappedBase) {
          resolvedBaseUrl = remappedBase;
        }
      }
      const paths = parsed.options.paths;
      if (!paths) {
        continue;
      }
      const rawPathsBase = parsed.options.pathsBasePath;
      const pathsBase =
        typeof rawPathsBase === 'string'
          ? rawPathsBase
          : typeof parsed.options.baseUrl === 'string'
            ? parsed.options.baseUrl
            : path.dirname(configPath);
      for (const [alias, targets] of Object.entries(paths)) {
        // Avoid self-referencing contracts/api.d.ts while compiling contracts.
        if (
          alias === '@convex/api' &&
          targets.some((t) =>
            isWithinDir(path.resolve(pathsBase, t), params.outDir)
          )
        ) {
          continue;
        }
        const resolvedTargets = targets.flatMap((target) =>
          remapTargetToCompileRoot(path.resolve(pathsBase, target))
        );
        for (const target of resolvedTargets) {
          const cleanTarget = target.replace(TRAILING_WILDCARD_RE, '');
          if (!isWithinDir(cleanTarget, params.compileRoot)) {
            externalTargetDirs.push(
              fs.existsSync(cleanTarget) &&
                fs.statSync(cleanTarget).isDirectory()
                ? cleanTarget
                : path.dirname(cleanTarget)
            );
          }
        }
        merged[alias] = resolvedTargets;
      }
    } catch {
      // Ignore unreadable user tsconfig and continue without user paths.
    }
  }

  return { baseUrl: resolvedBaseUrl, paths: merged, externalTargetDirs };
}

function makeFailure(params: {
  readonly allowlistedBackendDiagnostics?: number;
  readonly compiler?: string;
  readonly domainsTargeted?: number;
  readonly drift?: ContractDriftReport;
  readonly emitMs?: number;
  readonly error: string;
  readonly exitCode: 1 | 2;
  readonly leaks?: readonly ContractLeak[];
  readonly mode: 'write' | 'check';
  readonly outDir: string;
  readonly t0: number;
}): EmitContractsResult {
  return {
    ok: false,
    exitCode: params.exitCode,
    mode: params.mode,
    compiler: params.compiler ?? 'tsc',
    domainsTargeted: params.domainsTargeted ?? 0,
    totalFiles: 0,
    written: 0,
    unchanged: 0,
    pruned: [],
    totalBytes: 0,
    leaks: params.leaks ?? [],
    allowlistedBackendDiagnostics: params.allowlistedBackendDiagnostics ?? 0,
    drift: params.drift ?? { missing: [], stale: [], modified: [] },
    emitMs: Math.round(params.emitMs ?? 0),
    totalMs: Math.round(performance.now() - params.t0),
    outDir: params.outDir,
    error: params.error,
  };
}

/**
 * Compares expected in-memory `.d.ts` contract files against committed files in
 * `outDir` without mutating `outDir`.
 */
export function compareContractDir(
  outDir: string,
  expectedFiles: ReadonlyMap<string, string>
): ContractDriftReport {
  const missing: string[] = [];
  const stale: string[] = [];
  const modified: string[] = [];

  if (!fs.existsSync(outDir)) {
    return {
      missing: [...expectedFiles.keys()].sort(compareCodeUnit),
      stale: [],
      modified: [],
    };
  }

  const diskDtsFiles = new Set<string>();
  for (const entry of fs.readdirSync(outDir, { withFileTypes: true })) {
    if (!entry.name.endsWith('.d.ts')) {
      continue;
    }
    if (entry.isFile()) {
      diskDtsFiles.add(entry.name);
    } else {
      modified.push(entry.name);
    }
  }

  for (const name of [...expectedFiles.keys()].sort(compareCodeUnit)) {
    const expected = expectedFiles.get(name) ?? '';
    if (!diskDtsFiles.has(name)) {
      if (!modified.includes(name)) {
        missing.push(name);
      }
      continue;
    }
    const actual = fs.readFileSync(path.join(outDir, name), 'utf8');
    if (actual !== expected) {
      modified.push(name);
    }
  }

  for (const name of [...diskDtsFiles].sort(compareCodeUnit)) {
    if (!expectedFiles.has(name)) {
      stale.push(name);
    }
  }

  missing.sort(compareCodeUnit);
  stale.sort(compareCodeUnit);
  modified.sort(compareCodeUnit);
  return { missing, stale, modified };
}

/**
 * Emits (or verifies under `check: true`) domain-sharded `.d.ts` API contracts
 * from `<sharedDir>/api.ts`.
 */
export function emitApiContracts(
  options: EmitContractsOptions = {}
): EmitContractsResult {
  const t0 = performance.now();
  const mode = options.check === true ? 'check' : 'write';
  const fatalExitCode: 1 | 2 = mode === 'check' ? 2 : 1;

  let root: string;
  try {
    root = fs.realpathSync(path.resolve(options.root ?? process.cwd()));
  } catch (error) {
    const msg = `unreadable root directory: ${error instanceof Error ? error.message : String(error)}`;
    return makeFailure({
      mode,
      exitCode: fatalExitCode,
      outDir: path.resolve(
        options.root ?? process.cwd(),
        options.outDir ?? 'convex/shared/contracts'
      ),
      t0,
      error: msg,
    });
  }

  const convexJson = readConvexJsonConfig(root);
  const functionsDir = path.resolve(
    root,
    options.functionsDir ?? convexJson.functions
  );
  const sharedDir = path.resolve(root, options.sharedDir ?? 'convex/shared');
  const libDir = path.resolve(root, options.libDir ?? 'convex/lib');
  const outDir = options.outDir
    ? path.resolve(root, options.outDir)
    : path.join(sharedDir, 'contracts');

  const apiPath = path.join(sharedDir, 'api.ts');
  if (!fs.existsSync(apiPath)) {
    const relApi = path.relative(root, apiPath).replaceAll(path.sep, '/');
    return makeFailure({
      mode,
      exitCode: fatalExitCode,
      outDir,
      t0,
      error: `missing ${relApi}`,
    });
  }

  let surface: ReturnType<typeof parseApiSurface>;
  try {
    surface = parseApiSurface(fs.readFileSync(apiPath, 'utf8'));
  } catch (error) {
    return makeFailure({
      mode,
      exitCode: fatalExitCode,
      outDir,
      t0,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  const targetDomains: GroupNode[] = [];
  for (const domain of surface.domains) {
    if (domain.children.length === 0) {
      continue;
    }
    targetDomains.push(domain);
  }

  let domainShardStems: Map<string, string>;
  try {
    domainShardStems = resolveDomainShardStems(targetDomains);
  } catch (error) {
    return makeFailure({
      mode,
      exitCode: fatalExitCode,
      outDir,
      t0,
      domainsTargeted: targetDomains.length,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  const compiler = resolveDeclarationCompiler(
    root,
    options.compilerBin,
    convexJson.typescriptCompiler
  );
  if (!fs.existsSync(compiler.bin)) {
    return makeFailure({
      mode,
      exitCode: fatalExitCode,
      compiler: compiler.label,
      outDir,
      t0,
      error: `missing TypeScript compiler at ${compiler.bin}`,
    });
  }

  const dataModelPath = path.join(functionsDir, '_generated', 'dataModel.d.ts');
  const hasStaticDataModel = isStaticDataModelFile(dataModelPath);
  const rewriteTableIds =
    options.rewriteTableIds ??
    (hasStaticDataModel ||
      fs.existsSync(path.join(sharedDir, TABLE_IDS_FILENAME)));
  const tableIdsSpecifier = rewriteTableIds
    ? ensureRelativePosix(
        path.relative(outDir, path.join(sharedDir, 'tableIds'))
      )
    : null;

  let mirror: { readonly mirrorRoot: string; readonly tmpBase: string };
  try {
    mirror = createCompilationMirror({
      root,
      functionsDir,
      sharedDir,
      libDir,
      outDir,
    });
  } catch (error) {
    return makeFailure({
      mode,
      exitCode: fatalExitCode,
      compiler: compiler.label,
      outDir,
      t0,
      domainsTargeted: targetDomains.length,
      error: `failed to prepare compilation mirror: ${error instanceof Error ? error.message : String(error)}`,
    });
  }

  const compileRoot = mirror.mirrorRoot;
  const mapIntoCompileRoot = (absPath: string): string =>
    isWithinDir(absPath, root)
      ? path.join(compileRoot, path.relative(root, absPath))
      : absPath;

  const compileFunctionsDir = mapIntoCompileRoot(functionsDir);
  const compileSharedDir = mapIntoCompileRoot(sharedDir);
  const compileLibDir = mapIntoCompileRoot(libDir);

  const stageDir = path.join(compileRoot, '__kitcn_stage__');
  const stageSrcDir = path.join(stageDir, 'src');
  const stageEmitDir = path.join(stageDir, 'emit');
  const stageTsconfig = path.join(stageDir, 'tsconfig.json');

  try {
    fs.mkdirSync(stageSrcDir, { recursive: true });
    fs.mkdirSync(stageEmitDir, { recursive: true });

    const resolveFromApi = (importTarget: string): string => {
      if (!importTarget.startsWith('.') && !path.isAbsolute(importTarget)) {
        return importTarget;
      }
      const absTarget = path.resolve(compileSharedDir, importTarget);
      return ensureRelativePosix(path.relative(stageSrcDir, absTarget));
    };

    const emitHttpShard = surface.httpImportTarget !== null;
    const emitModelsShard = surface.tablesImportTarget !== null;

    const needsCompilation =
      targetDomains.length > 0 || emitHttpShard || emitModelsShard;

    const expectedFiles = new Map<string, string>();
    expectedFiles.set('_leaf.d.ts', normalizeLf(LEAF_HELPER_DTS));

    let emitMs = 0;
    let allowlistedBackendDiagnostics = 0;

    if (needsCompilation) {
      const relFromStageToFunctions = toPosix(
        path.relative(stageSrcDir, compileFunctionsDir)
      );
      const relFromStageToLib = toPosix(
        path.relative(stageSrcDir, compileLibDir)
      );
      const relFromStageToShared = toPosix(
        path.relative(stageSrcDir, compileSharedDir)
      );
      const relFromOutToFunctions = toPosix(
        path.relative(outDir, functionsDir)
      );
      const relFromOutToLib = toPosix(path.relative(outDir, libDir));
      const relFromOutToShared = toPosix(path.relative(outDir, sharedDir));

      writeIfChanged(path.join(stageSrcDir, '_leaf.ts'), LEAF_HELPER_TS);
      const includeFiles = [path.join(stageSrcDir, '_leaf.ts')];

      for (const domain of targetDomains) {
        const stem = domainShardStems.get(domain.key) ?? domain.key;
        const shardPath = path.join(stageSrcDir, `${stem}.ts`);
        writeIfChanged(shardPath, renderDomainShardTs(domain, resolveFromApi));
        includeFiles.push(shardPath);
      }

      if (emitHttpShard && surface.httpImportTarget !== null) {
        const httpShardPath = path.join(stageSrcDir, 'http.ts');
        writeIfChanged(
          httpShardPath,
          renderHttpShardTs(resolveFromApi(surface.httpImportTarget))
        );
        includeFiles.push(httpShardPath);
      }

      if (emitModelsShard && surface.tablesImportTarget !== null) {
        const modelsShardPath = path.join(stageSrcDir, '_models.ts');
        writeIfChanged(
          modelsShardPath,
          renderModelsShardTs(resolveFromApi(surface.tablesImportTarget))
        );
        includeFiles.push(modelsShardPath);
      }

      const {
        baseUrl: projectBaseUrl,
        paths: projectPaths,
        externalTargetDirs,
      } = loadProjectTsPaths({
        root,
        compileRoot,
        functionsDir,
        sharedDir,
        outDir,
      });
      const effectiveRootDir =
        externalTargetDirs.length > 0
          ? commonAncestorDir([compileRoot, ...externalTargetDirs])
          : compileRoot;

      const hasNodeTypes =
        findAncestorNodeModulesBin(compileRoot, '@types/node/package.json') !==
        null;

      const tsconfigJson = {
        compilerOptions: {
          allowJs: true,
          jsx: 'react-jsx',
          strict: true,
          strictFunctionTypes: false,
          isolatedModules: true,
          esModuleInterop: true,
          skipLibCheck: true,
          lib: ['dom', 'dom.iterable', 'esnext'],
          ...(hasNodeTypes ? { types: ['node'] } : {}),
          module: 'esnext',
          target: 'es2022',
          moduleResolution: 'bundler',
          moduleDetection: 'force',
          resolveJsonModule: true,
          declaration: true,
          declarationDir: stageEmitDir,
          emitDeclarationOnly: true,
          declarationMap: false,
          noEmit: false,
          outDir: stageEmitDir,
          rootDir: effectiveRootDir,
          ...(projectBaseUrl !== null ? { baseUrl: projectBaseUrl } : {}),
          ...(Object.keys(projectPaths).length > 0
            ? { paths: projectPaths }
            : {}),
        },
        include: includeFiles,
      };
      writeIfChanged(
        stageTsconfig,
        `${JSON.stringify(tsconfigJson, null, 2)}\n`
      );

      const tEmitStart = performance.now();
      const invocation = resolveCompilerInvocation(compiler.bin, [
        '-p',
        stageTsconfig,
        '--pretty',
        'false',
      ]);
      const proc = spawnSync(invocation.command, invocation.args, {
        cwd: compileRoot,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      });
      emitMs = performance.now() - tEmitStart;
      const combinedOutput = [proc.stdout ?? '', proc.stderr ?? '']
        .filter((s) => s.length > 0)
        .join('\n');

      const routersDir = path.join(
        path.dirname(compileFunctionsDir),
        'routers'
      );
      const extraBackendDirs = [
        ...(fs.existsSync(routersDir) ? [routersDir] : []),
        ...externalTargetDirs,
      ];
      const verdict = classifyCompilerResult({
        compilerName: compiler.label,
        exitCode: proc.status,
        signal: proc.signal,
        spawnError: proc.error ? proc.error.message : null,
        output: combinedOutput,
        root: compileRoot,
        stageSrcDir,
        functionsDir: compileFunctionsDir,
        libDir: compileLibDir,
        extraBackendDirs,
      });
      allowlistedBackendDiagnostics = verdict.allowlistedBackendCount;

      if (!verdict.ok) {
        return makeFailure({
          mode,
          exitCode: fatalExitCode,
          compiler: compiler.label,
          outDir,
          t0,
          domainsTargeted: targetDomains.length,
          allowlistedBackendDiagnostics,
          emitMs,
          error: verdict.summary,
        });
      }

      const relStageSrc = toPosix(path.relative(effectiveRootDir, stageSrcDir));
      const emittedShardDir = path.join(stageEmitDir, relStageSrc);
      const missingShards: string[] = [];
      const rewriteCtx = {
        relFromStageToFunctions,
        relFromStageToLib,
        relFromStageToShared,
        relFromOutToFunctions,
        relFromOutToLib,
        relFromOutToShared,
        tableIdsSpecifier,
      };

      const shardFileNames = [
        ...targetDomains.map(
          (domain) => `${domainShardStems.get(domain.key) ?? domain.key}.d.ts`
        ),
        ...(emitHttpShard ? ['http.d.ts'] : []),
        ...(emitModelsShard ? ['_models.d.ts'] : []),
      ];

      for (const fileName of shardFileNames) {
        const emittedFile = path.join(emittedShardDir, fileName);
        if (!fs.existsSync(emittedFile)) {
          missingShards.push(fileName);
          continue;
        }
        const raw = fs.readFileSync(emittedFile, 'utf8');
        expectedFiles.set(fileName, rewriteEmittedShardDts(raw, rewriteCtx));
      }

      if (missingShards.length > 0) {
        return makeFailure({
          mode,
          exitCode: fatalExitCode,
          compiler: compiler.label,
          outDir,
          t0,
          domainsTargeted: targetDomains.length,
          allowlistedBackendDiagnostics,
          emitMs,
          error: `${compiler.label} did not emit expected shard(s): ${missingShards.sort(compareCodeUnit).join(', ')}`,
        });
      }
    }

    expectedFiles.set('api.d.ts', normalizeLf(renderApiBarrelDts(surface)));

    const { tsPaths, baseUrls } = loadLeakScanTsconfigRules({
      root,
      functionsDir,
    });
    const allLeaks: ContractLeak[] = [];
    const leakScanCtx = {
      outDir,
      sharedDir,
      functionsDir,
      libDir,
      tsPaths,
      baseUrls,
    };
    for (const fileName of [...expectedFiles.keys()].sort(compareCodeUnit)) {
      const content = expectedFiles.get(fileName) ?? '';
      try {
        allLeaks.push(...findContractLeaks(fileName, content, leakScanCtx));
      } catch (error) {
        return makeFailure({
          mode,
          exitCode: fatalExitCode,
          compiler: compiler.label,
          outDir,
          t0,
          domainsTargeted: targetDomains.length,
          allowlistedBackendDiagnostics,
          emitMs,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    if (allLeaks.length > 0) {
      const leakLines = allLeaks
        .map(
          (leak) =>
            `  ${leak.file}: ${JSON.stringify(leak.specifier)} (${leak.reason})`
        )
        .join('\n');
      return makeFailure({
        mode,
        exitCode: 1,
        compiler: compiler.label,
        outDir,
        t0,
        domainsTargeted: targetDomains.length,
        leaks: allLeaks,
        allowlistedBackendDiagnostics,
        emitMs,
        error: `emitted API contracts contain ${String(allLeaks.length)} disallowed backend/dataModel/elided reference(s):\n${leakLines}`,
      });
    }

    let totalBytes = 0;
    for (const content of expectedFiles.values()) {
      totalBytes += Buffer.byteLength(content, 'utf8');
    }

    // Fail closed before checking drift or mutating if ANY existing `.d.ts`
    // file in `outDir` (including expected filenames such as `api.d.ts` or
    // `<domain>.d.ts`, as well as stale files) lacks kitcn's generated contract
    // banner or is not a regular file.
    const staleToPrune: string[] = [];
    const unownedDtsFiles: string[] = [];
    if (fs.existsSync(outDir)) {
      for (const entry of fs.readdirSync(outDir, { withFileTypes: true })) {
        if (!entry.name.endsWith('.d.ts')) {
          continue;
        }
        if (!entry.isFile()) {
          unownedDtsFiles.push(entry.name);
          continue;
        }
        const existing = fs.readFileSync(path.join(outDir, entry.name), 'utf8');
        if (!hasGeneratedContractHeader(existing)) {
          unownedDtsFiles.push(entry.name);
          continue;
        }
        if (!expectedFiles.has(entry.name)) {
          staleToPrune.push(entry.name);
        }
      }
      staleToPrune.sort(compareCodeUnit);
      unownedDtsFiles.sort(compareCodeUnit);
    }

    if (unownedDtsFiles.length > 0) {
      return makeFailure({
        mode,
        exitCode: 1,
        compiler: compiler.label,
        outDir,
        t0,
        domainsTargeted: targetDomains.length,
        leaks: allLeaks,
        allowlistedBackendDiagnostics,
        emitMs,
        error: `refusing to ${mode === 'check' ? 'verify' : 'emit/prune'} in ${toPosix(path.relative(root, outDir)) || outDir}: found existing non-contract .d.ts file(s) missing the generated contract banner: ${unownedDtsFiles.join(', ')}`,
      });
    }

    if (mode === 'check') {
      const drift = compareContractDir(outDir, expectedFiles);
      const hasDrift =
        drift.missing.length > 0 ||
        drift.stale.length > 0 ||
        drift.modified.length > 0;
      if (hasDrift) {
        const lines: string[] = [];
        for (const f of drift.missing) {
          lines.push(`  missing: ${f}`);
        }
        for (const f of drift.modified) {
          lines.push(`  modified: ${f}`);
        }
        for (const f of drift.stale) {
          lines.push(`  stale: ${f}`);
        }
        return makeFailure({
          mode,
          exitCode: 1,
          compiler: compiler.label,
          outDir,
          t0,
          domainsTargeted: targetDomains.length,
          leaks: allLeaks,
          allowlistedBackendDiagnostics,
          emitMs,
          drift,
          error: `API contract drift detected in ${toPosix(path.relative(root, outDir)) || outDir}:\n${lines.join('\n')}\nRun \`kitcn codegen --contracts\``,
        });
      }
      return {
        ok: true,
        exitCode: 0,
        mode,
        compiler: compiler.label,
        domainsTargeted: targetDomains.length,
        totalFiles: expectedFiles.size,
        written: 0,
        unchanged: expectedFiles.size,
        pruned: [],
        totalBytes,
        leaks: allLeaks,
        allowlistedBackendDiagnostics,
        drift,
        emitMs: Math.round(emitMs),
        totalMs: Math.round(performance.now() - t0),
        outDir,
        error: null,
      };
    }

    fs.mkdirSync(outDir, { recursive: true });
    let written = 0;
    let unchanged = 0;
    for (const fileName of [...expectedFiles.keys()].sort(compareCodeUnit)) {
      const content = expectedFiles.get(fileName) ?? '';
      if (writeIfChanged(path.join(outDir, fileName), content)) {
        written += 1;
      } else {
        unchanged += 1;
      }
    }

    const pruned: string[] = [];
    for (const name of staleToPrune) {
      fs.rmSync(path.join(outDir, name), { force: true });
      pruned.push(name);
    }

    return {
      ok: true,
      exitCode: 0,
      mode,
      compiler: compiler.label,
      domainsTargeted: targetDomains.length,
      totalFiles: expectedFiles.size,
      written,
      unchanged,
      pruned,
      totalBytes,
      leaks: allLeaks,
      allowlistedBackendDiagnostics,
      drift: { missing: [], stale: [], modified: [] },
      emitMs: Math.round(emitMs),
      totalMs: Math.round(performance.now() - t0),
      outDir,
      error: null,
    };
  } finally {
    removeMirrorDir(mirror.tmpBase);
  }
}
