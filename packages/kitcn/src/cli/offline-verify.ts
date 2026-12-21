import fs from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import type { BuildOptions, Message, Plugin } from 'esbuild';
import type ts from 'typescript';
import { loadEsbuild } from './utils/lazy-deps.js';
import { createTypeScriptProxy } from './utils/typescript-runtime.js';

const typescript = createTypeScriptProxy();

export const NODE_ONLY_GLOBALS: ReadonlySet<string> = new Set([
  'Buffer',
  'global',
  '__dirname',
  '__filename',
  'setImmediate',
  'clearImmediate',
]);

const GUARDABLE_NODE_GLOBALS: ReadonlySet<string> = new Set([
  ...NODE_ONLY_GLOBALS,
  'process',
]);

const NODE_BUILTINS = new Set([
  ...builtinModules,
  ...builtinModules.map((name) =>
    name.startsWith('node:') ? name.slice(5) : `node:${name}`
  ),
]);

const ENTRY_POINT_EXTENSIONS = [
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.jsx',
] as const;

const HAS_IMPORT_OR_EXPORT_RE = /^\s{0,100}(import|export)/m;
const ISOLATE_AST_PREFILTER_RE =
  /\b(?:await|Buffer|global|__dirname|__filename|setImmediate|clearImmediate|process)\b|\\u/;
const VALID_CONVEX_PATH_COMPONENT_RE = /^[A-Za-z0-9_.]+$/;
const ASYNC_HOOKS_RE = /^(node:)?async_hooks$/;
const BARE_IMPORT_RE = /Could not resolve "([^"]+)"/;
const STRIP_EXT_RE = /\.[^/.]+$/;
const FILE_EXT_FILTER_RE = /\.[cm]?[jt]sx?$/;
const SERVER_ONLY_FILTER_RE = /^server-only$/;
const WASM_FILTER_RE = /\.wasm$/;
const MATCH_ALL_RE = /.*/;
const JSX_COMPONENT_START_RE = /^[A-Z_$]/;
const TRAILING_SLASHES_RE = /\/+$/;
const API_IMPORT_TARGET_RE = /^\.\.\/(.+)\.(?:[cm]?js|[cm]?ts)$/;

const MUST_BE_ISOLATE_BASES = new Set([
  'http',
  'crons',
  'schema',
  'auth.config',
]);

export class OfflineVerifyCannotCheckError extends Error {}

export type OfflineBundleErrorKind =
  | 'bundle-error'
  | 'invalid-binding'
  | 'invalid-path'
  | 'runtime-boundary'
  | 'unresolved-import';

export type OfflineBundleError = {
  readonly bundle: string;
  readonly file: string | null;
  readonly kind: OfflineBundleErrorKind;
  readonly line: number | null;
  readonly message: string;
  readonly specifier?: string;
};

export type OfflineBundleWarning = {
  readonly bundle: string;
  readonly file: string | null;
  readonly line: number | null;
  readonly message: string;
};

export type OfflineBundleResult = {
  readonly cannotCheck: boolean;
  readonly dir: string | null;
  readonly durationMs: number;
  readonly error: string | null;
  readonly errors: readonly OfflineBundleError[];
  readonly exitCode: 0 | 1 | 2;
  readonly isolateEntries: number;
  readonly nodeEntries: number;
  readonly nodeModuleFiles: readonly string[];
  readonly ok: boolean;
  readonly specialEntries: readonly string[];
  readonly warnings: readonly OfflineBundleWarning[];
};

export type ApiDtsModulesResult = {
  readonly cannotCheck: boolean;
  readonly error: string | null;
  readonly importProblems: readonly string[];
  readonly missing: readonly string[];
  readonly ok: boolean;
  readonly stale: readonly string[];
};

const compareCodeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

const toPosix = (filePath: string) => filePath.replaceAll(path.sep, '/');

const relFrom = (root: string, absPath: string) =>
  toPosix(path.relative(root, absPath));

const stripExt = (relPath: string) => relPath.replace(STRIP_EXT_RE, '');

function getParseDiagnostics(
  sourceFile: ts.SourceFile
): readonly ts.Diagnostic[] {
  const internal = sourceFile as ts.SourceFile & {
    parseDiagnostics?: readonly ts.Diagnostic[];
  };
  return internal.parseDiagnostics ?? [];
}

function getScriptKind(filePath: string): ts.ScriptKind {
  if (filePath.endsWith('.tsx')) {
    return typescript.ScriptKind.TSX;
  }
  if (filePath.endsWith('.jsx')) {
    return typescript.ScriptKind.JSX;
  }
  if (
    filePath.endsWith('.js') ||
    filePath.endsWith('.mjs') ||
    filePath.endsWith('.cjs')
  ) {
    return typescript.ScriptKind.JS;
  }
  return typescript.ScriptKind.TS;
}

/**
 * Discovers Convex entry modules under `absDir` following Convex's bundler
 * rules (`entryPoints`). Throws `OfflineVerifyCannotCheckError` if `_deps/`
 * exists under the functions directory.
 */
export function discoverConvexEntryModules(absDir: string): string[] {
  const kept: string[] = [];

  const keeps = (abs: string, rel: string, base: string): boolean => {
    if (rel.startsWith('_deps/')) {
      throw new OfflineVerifyCannotCheckError(
        `${rel} is under _deps/, which Convex reserves`
      );
    }
    if (!ENTRY_POINT_EXTENSIONS.some((ext) => rel.endsWith(ext))) {
      return false;
    }
    if (rel.startsWith('_generated/')) {
      return false;
    }
    if (base.startsWith('.') || base.startsWith('#')) {
      return false;
    }
    if (base === 'schema.ts' || base === 'schema.js') {
      return false;
    }
    if ((base.match(/\./g) ?? []).length > 1) {
      return false;
    }
    if (rel.includes(' ')) {
      return false;
    }
    if (rel.endsWith('.ts') || rel.endsWith('.tsx')) {
      return HAS_IMPORT_OR_EXPORT_RE.test(fs.readFileSync(abs, 'utf8'));
    }
    return true;
  };

  const walk = (abs: string, rel: string) => {
    const entries = fs
      .readdirSync(abs, { withFileTypes: true })
      .sort((a, b) => compareCodeUnit(a.name, b.name));
    for (const entry of entries) {
      const childAbs = path.join(abs, entry.name);
      const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (
          fs.existsSync(path.join(childAbs, 'convex.config.ts')) ||
          fs.existsSync(path.join(childAbs, 'convex.config.js'))
        ) {
          continue;
        }
        walk(childAbs, childRel);
      } else if (entry.isFile() && keeps(childAbs, childRel, entry.name)) {
        kept.push(childRel);
      }
    }
  };

  walk(absDir, '');
  return kept.sort(compareCodeUnit);
}

/**
 * Validates that every Convex module path segment under `functionsDir` uses
 * only ASCII alphanumerics, underscores, or periods (matching Convex's bundler).
 */
export function validateConvexModulePaths(
  dirRel: string,
  modules: readonly string[]
): OfflineBundleError[] {
  const errors: OfflineBundleError[] = [];
  for (const rel of modules) {
    const segments = rel.split('/');
    for (const segment of segments) {
      if (!VALID_CONVEX_PATH_COMPONENT_RE.test(segment)) {
        errors.push({
          kind: 'invalid-path',
          bundle: 'path',
          file: `${dirRel}/${rel}`,
          line: null,
          message: `Convex module path segment "${segment}" in "${dirRel}/${rel}" contains invalid characters (only ASCII letters, digits, underscores, and periods are allowed)`,
        });
        break;
      }
    }
  }
  return errors;
}

/**
 * Inspects whether a module declares a top-level `"use node"` directive
 * prologue using the TypeScript AST.
 */
export function inspectUseNodeDirective(
  filePath: string,
  source: string
): {
  hasUseNode: boolean;
  parseErrors: Array<{ file: string; message: string }>;
} {
  if (!source.includes('use node')) {
    return { hasUseNode: false, parseErrors: [] };
  }
  const sourceFile = typescript.createSourceFile(
    filePath,
    source,
    typescript.ScriptTarget.Latest,
    true,
    getScriptKind(filePath)
  );
  const parseErrors = getParseDiagnostics(sourceFile).map((diag) => ({
    file: filePath,
    message: typescript.flattenDiagnosticMessageText(diag.messageText, '\n'),
  }));

  let hasUseNode = false;
  for (const stmt of sourceFile.statements) {
    if (
      !typescript.isExpressionStatement(stmt) ||
      !typescript.isStringLiteral(stmt.expression)
    ) {
      break;
    }
    if (stmt.expression.text === 'use node') {
      hasUseNode = true;
      break;
    }
  }
  return { hasUseNode, parseErrors };
}

type ScopeFrame = {
  readonly names: Set<string>;
  readonly parent: ScopeFrame | null;
};

const EMPTY_GUARDS: ReadonlySet<string> = new Set();

function unionGuards(
  a: ReadonlySet<string>,
  b: ReadonlySet<string>
): ReadonlySet<string> {
  if (b.size === 0) {
    return a;
  }
  if (a.size === 0) {
    return new Set(b);
  }
  const out = new Set(a);
  for (const item of b) {
    out.add(item);
  }
  return out;
}

function intersectGuards(
  a: ReadonlySet<string>,
  b: ReadonlySet<string>
): ReadonlySet<string> {
  if (a.size === 0 || b.size === 0) {
    return EMPTY_GUARDS;
  }
  const out = new Set<string>();
  for (const item of a) {
    if (b.has(item)) {
      out.add(item);
    }
  }
  return out;
}

function isShadowed(scope: ScopeFrame | null, name: string): boolean {
  for (let cur = scope; cur !== null; cur = cur.parent) {
    if (cur.names.has(name)) {
      return true;
    }
  }
  return false;
}

function unwrapTsExpr(node: ts.Expression): ts.Expression {
  let cur = node;
  while (
    typescript.isAsExpression(cur) ||
    typescript.isSatisfiesExpression(cur) ||
    typescript.isNonNullExpression(cur) ||
    typescript.isTypeAssertionExpression(cur) ||
    typescript.isParenthesizedExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

function getStringLiteralValue(node: ts.Expression): string | null {
  const expr = unwrapTsExpr(node);
  if (
    typescript.isStringLiteral(expr) ||
    typescript.isNoSubstitutionTemplateLiteral(expr)
  ) {
    return expr.text;
  }
  return null;
}

function isGlobalThisMember(
  node: ts.Expression
): node is ts.PropertyAccessExpression {
  return (
    typescript.isPropertyAccessExpression(node) &&
    typescript.isIdentifier(unwrapTsExpr(node.expression)) &&
    (unwrapTsExpr(node.expression) as ts.Identifier).text === 'globalThis' &&
    GUARDABLE_NODE_GLOBALS.has(node.name.text)
  );
}

function typeofTargetName(node: ts.Expression): string | null {
  const expr = unwrapTsExpr(node);
  if (!typescript.isTypeOfExpression(expr)) {
    return null;
  }
  const arg = unwrapTsExpr(expr.expression);
  if (typescript.isIdentifier(arg) && GUARDABLE_NODE_GLOBALS.has(arg.text)) {
    return arg.text;
  }
  if (isGlobalThisMember(arg)) {
    return arg.name.text;
  }
  return null;
}

function extractNodeGlobalGuards(rawNode: ts.Expression): {
  falsy: ReadonlySet<string>;
  truthy: ReadonlySet<string>;
} {
  const node = unwrapTsExpr(rawNode);
  if (
    typescript.isPrefixUnaryExpression(node) &&
    node.operator === typescript.SyntaxKind.ExclamationToken
  ) {
    const inner = extractNodeGlobalGuards(node.operand);
    return { truthy: inner.falsy, falsy: inner.truthy };
  }
  if (typescript.isBinaryExpression(node)) {
    const op = node.operatorToken.kind;
    if (op === typescript.SyntaxKind.AmpersandAmpersandToken) {
      const left = extractNodeGlobalGuards(node.left);
      const right = extractNodeGlobalGuards(node.right);
      return {
        truthy: unionGuards(left.truthy, right.truthy),
        falsy: intersectGuards(left.falsy, right.falsy),
      };
    }
    if (op === typescript.SyntaxKind.BarBarToken) {
      const left = extractNodeGlobalGuards(node.left);
      const right = extractNodeGlobalGuards(node.right);
      return {
        truthy: intersectGuards(left.truthy, right.truthy),
        falsy: unionGuards(left.falsy, right.falsy),
      };
    }
    if (
      op === typescript.SyntaxKind.ExclamationEqualsEqualsToken ||
      op === typescript.SyntaxKind.ExclamationEqualsToken ||
      op === typescript.SyntaxKind.EqualsEqualsEqualsToken ||
      op === typescript.SyntaxKind.EqualsEqualsToken
    ) {
      const targetLeft = typeofTargetName(node.left);
      const targetRight = typeofTargetName(node.right);
      const target = targetLeft ?? targetRight;
      const lit = targetLeft
        ? getStringLiteralValue(node.right)
        : targetRight
          ? getStringLiteralValue(node.left)
          : null;
      if (target && lit !== null) {
        const isEq =
          op === typescript.SyntaxKind.EqualsEqualsEqualsToken ||
          op === typescript.SyntaxKind.EqualsEqualsToken;
        if (lit === 'undefined') {
          return isEq
            ? { truthy: EMPTY_GUARDS, falsy: new Set([target]) }
            : { truthy: new Set([target]), falsy: EMPTY_GUARDS };
        }
        return isEq
          ? { truthy: new Set([target]), falsy: EMPTY_GUARDS }
          : { truthy: EMPTY_GUARDS, falsy: EMPTY_GUARDS };
      }
    } else if (op === typescript.SyntaxKind.InKeyword) {
      const prop = getStringLiteralValue(node.left);
      const obj = unwrapTsExpr(node.right);
      if (
        prop &&
        GUARDABLE_NODE_GLOBALS.has(prop) &&
        typescript.isIdentifier(obj) &&
        obj.text === 'globalThis'
      ) {
        return { truthy: new Set([prop]), falsy: EMPTY_GUARDS };
      }
    }
  }
  if (isGlobalThisMember(node)) {
    return { truthy: new Set([node.name.text]), falsy: EMPTY_GUARDS };
  }
  return { truthy: EMPTY_GUARDS, falsy: EMPTY_GUARDS };
}

function alwaysTerminates(stmt: ts.Statement | undefined): boolean {
  if (!stmt) {
    return false;
  }
  if (
    typescript.isReturnStatement(stmt) ||
    typescript.isThrowStatement(stmt) ||
    typescript.isBreakStatement(stmt) ||
    typescript.isContinueStatement(stmt)
  ) {
    return true;
  }
  if (typescript.isBlock(stmt)) {
    return stmt.statements.some((inner) => alwaysTerminates(inner));
  }
  if (typescript.isIfStatement(stmt)) {
    return (
      Boolean(stmt.elseStatement) &&
      alwaysTerminates(stmt.thenStatement) &&
      alwaysTerminates(stmt.elseStatement)
    );
  }
  return false;
}

function hasDeclareModifier(node: ts.Node): boolean {
  if (!typescript.canHaveModifiers(node)) {
    return false;
  }
  const modifiers = typescript.getModifiers(node);
  return (
    modifiers?.some(
      (modifier) => modifier.kind === typescript.SyntaxKind.DeclareKeyword
    ) ?? false
  );
}

function collectBindingNames(binding: ts.BindingName, out: Set<string>) {
  if (typescript.isIdentifier(binding)) {
    out.add(binding.text);
  } else if (typescript.isObjectBindingPattern(binding)) {
    for (const element of binding.elements) {
      collectBindingNames(element.name, out);
    }
  } else if (typescript.isArrayBindingPattern(binding)) {
    for (const element of binding.elements) {
      if (typescript.isBindingElement(element)) {
        collectBindingNames(element.name, out);
      }
    }
  }
}

function collectStatementScopeNames(
  statements: readonly ts.Statement[],
  out: Set<string>,
  isProgram: boolean
) {
  for (const stmt of statements) {
    if (hasDeclareModifier(stmt)) {
      continue;
    }
    if (isProgram && typescript.isImportDeclaration(stmt)) {
      const clause = stmt.importClause;
      if (!clause || clause.isTypeOnly) {
        continue;
      }
      if (clause.name) {
        out.add(clause.name.text);
      }
      if (clause.namedBindings) {
        if (typescript.isNamespaceImport(clause.namedBindings)) {
          out.add(clause.namedBindings.name.text);
        } else {
          for (const spec of clause.namedBindings.elements) {
            if (!spec.isTypeOnly) {
              out.add(spec.name.text);
            }
          }
        }
      }
    } else if (typescript.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        collectBindingNames(decl.name, out);
      }
    } else if (
      (typescript.isFunctionDeclaration(stmt) ||
        typescript.isClassDeclaration(stmt) ||
        typescript.isEnumDeclaration(stmt)) &&
      stmt.name
    ) {
      out.add(stmt.name.text);
    }
  }
}

function isNonReferenceIdentifier(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (!parent) {
    return false;
  }
  if (typescript.isPropertyAccessExpression(parent) && parent.name === node) {
    return true;
  }
  if (
    (typescript.isPropertyAssignment(parent) ||
      typescript.isMethodDeclaration(parent) ||
      typescript.isPropertyDeclaration(parent) ||
      typescript.isGetAccessorDeclaration(parent) ||
      typescript.isSetAccessorDeclaration(parent) ||
      typescript.isPropertySignature(parent) ||
      typescript.isMethodSignature(parent)) &&
    parent.name === node
  ) {
    return true;
  }
  if (
    typescript.isBindingElement(parent) &&
    (parent.name === node || parent.propertyName === node)
  ) {
    return true;
  }
  if (
    (typescript.isVariableDeclaration(parent) ||
      typescript.isParameter(parent) ||
      typescript.isFunctionDeclaration(parent) ||
      typescript.isFunctionExpression(parent) ||
      typescript.isClassDeclaration(parent) ||
      typescript.isClassExpression(parent) ||
      typescript.isEnumDeclaration(parent) ||
      typescript.isEnumMember(parent) ||
      typescript.isLabeledStatement(parent) ||
      typescript.isBreakOrContinueStatement(parent) ||
      typescript.isImportClause(parent) ||
      typescript.isNamespaceImport(parent) ||
      typescript.isImportSpecifier(parent) ||
      typescript.isExportSpecifier(parent)) &&
    (parent as { name?: ts.Node; propertyName?: ts.Node; label?: ts.Node })
      .name === node
  ) {
    return true;
  }
  if (
    typescript.isImportSpecifier(parent) ||
    typescript.isExportSpecifier(parent)
  ) {
    return parent.propertyName === node || parent.name === node;
  }
  if (
    typescript.isLabeledStatement(parent) ||
    typescript.isBreakOrContinueStatement(parent)
  ) {
    return parent.label === node;
  }
  if (typescript.isJsxAttribute(parent) && parent.name === node) {
    return true;
  }
  if (
    (typescript.isJsxOpeningElement(parent) ||
      typescript.isJsxSelfClosingElement(parent) ||
      typescript.isJsxClosingElement(parent)) &&
    parent.tagName === node &&
    !JSX_COMPONENT_START_RE.test(node.text)
  ) {
    return true;
  }
  return false;
}

function isProcessEnvAccess(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (!parent) {
    return false;
  }
  if (
    typescript.isPropertyAccessExpression(parent) &&
    parent.expression === node &&
    parent.name.text === 'env'
  ) {
    return true;
  }
  if (
    typescript.isElementAccessExpression(parent) &&
    parent.expression === node &&
    getStringLiteralValue(parent.argumentExpression) === 'env'
  ) {
    return true;
  }
  if (
    typescript.isVariableDeclaration(parent) &&
    parent.initializer === node &&
    typescript.isObjectBindingPattern(parent.name) &&
    parent.name.elements.length > 0 &&
    parent.name.elements.every((el) => {
      if (el.dotDotDotToken) {
        return false;
      }
      const prop = el.propertyName ?? el.name;
      return typescript.isIdentifier(prop) && prop.text === 'env';
    })
  ) {
    return true;
  }
  return false;
}

/**
 * Inspects a non-`"use node"` Convex V8 isolate module using the TypeScript AST:
 * - Top-level `await`, `for await`, and `await using` are hard `violations`
 *   (Convex rejects them during V8 isolate bundling/deployment).
 * - Unshadowed, unguarded Node-only globals (`Buffer`, `global`, `__dirname`,
 *   `__filename`, `setImmediate`, `clearImmediate`, and non-`env` `process`)
 *   are reported as non-blocking `warnings` so valid Convex projects that
 *   reference them conditionally or inside helper bodies still deploy and pass
 *   `--check`.
 */
export function inspectIsolateModuleAst(
  filePath: string,
  source: string
): {
  parseErrors: Array<{ file: string; message: string }>;
  violations: OfflineBundleError[];
  warnings: OfflineBundleWarning[];
} {
  if (!ISOLATE_AST_PREFILTER_RE.test(source)) {
    return { violations: [], warnings: [], parseErrors: [] };
  }

  const sourceFile = typescript.createSourceFile(
    filePath,
    source,
    typescript.ScriptTarget.Latest,
    true,
    getScriptKind(filePath)
  );
  const parseErrors = getParseDiagnostics(sourceFile).map((diag) => ({
    file: filePath,
    message: typescript.flattenDiagnosticMessageText(diag.messageText, '\n'),
  }));
  if (parseErrors.length > 0) {
    return { violations: [], warnings: [], parseErrors };
  }

  const violations: OfflineBundleError[] = [];
  const warnings: OfflineBundleWarning[] = [];
  const report = (node: ts.Node, message: string) => {
    const pos = sourceFile.getLineAndCharacterOfPosition(
      node.getStart(sourceFile)
    );
    violations.push({
      kind: 'runtime-boundary',
      bundle: 'isolate',
      file: filePath,
      line: pos.line + 1,
      message,
    });
  };
  const reportWarning = (node: ts.Node, message: string) => {
    const pos = sourceFile.getLineAndCharacterOfPosition(
      node.getStart(sourceFile)
    );
    warnings.push({
      bundle: 'isolate',
      file: filePath,
      line: pos.line + 1,
      message,
    });
  };

  const checkGlobalIdent = (
    node: ts.Identifier,
    scope: ScopeFrame | null,
    guards: ReadonlySet<string>
  ) => {
    if (!GUARDABLE_NODE_GLOBALS.has(node.text)) {
      return;
    }
    if (isNonReferenceIdentifier(node)) {
      return;
    }
    if (isShadowed(scope, node.text) || guards.has(node.text)) {
      return;
    }
    if (node.text === 'process') {
      if (isProcessEnvAccess(node)) {
        return;
      }
      reportWarning(
        node,
        'Node-only "process" access (outside process.env) may fail at runtime in the Convex V8 isolate (move to a "use node" action or guard with typeof process !== "undefined")'
      );
      return;
    }
    reportWarning(
      node,
      `Node-only global "${node.text}" is not available in the Convex V8 isolate runtime (move to a "use node" action or guard with typeof ${node.text} !== "undefined")`
    );
  };

  const visitStatements = (
    statements: readonly ts.Statement[],
    scope: ScopeFrame | null,
    guards: ReadonlySet<string>,
    fnDepth: number
  ) => {
    let currentGuards = guards;
    for (const stmt of statements) {
      visit(stmt, scope, currentGuards, fnDepth);
      if (typescript.isIfStatement(stmt)) {
        const extracted = extractNodeGlobalGuards(stmt.expression);
        if (alwaysTerminates(stmt.thenStatement) && extracted.falsy.size > 0) {
          currentGuards = unionGuards(currentGuards, extracted.falsy);
        } else if (
          stmt.elseStatement &&
          alwaysTerminates(stmt.elseStatement) &&
          extracted.truthy.size > 0
        ) {
          currentGuards = unionGuards(currentGuards, extracted.truthy);
        }
      }
    }
  };

  const visitFunctionLike = (
    node: ts.FunctionLikeDeclarationBase,
    scope: ScopeFrame | null,
    guards: ReadonlySet<string>,
    fnDepth: number
  ) => {
    if (hasDeclareModifier(node) || !node.body) {
      return;
    }
    const names = new Set<string>();
    if (
      (typescript.isFunctionExpression(node) ||
        typescript.isFunctionDeclaration(node)) &&
      node.name
    ) {
      names.add(node.name.text);
    }
    for (const param of node.parameters) {
      collectBindingNames(param.name, names);
    }
    const fnScope: ScopeFrame = { parent: scope, names };
    for (const param of node.parameters) {
      if (param.initializer) {
        visit(param.initializer, fnScope, guards, fnDepth + 1);
      }
    }
    if (typescript.isBlock(node.body)) {
      const blockNames = new Set<string>();
      collectStatementScopeNames(node.body.statements, blockNames, false);
      const bodyScope =
        blockNames.size > 0 ? { parent: fnScope, names: blockNames } : fnScope;
      visitStatements(node.body.statements, bodyScope, guards, fnDepth + 1);
    } else {
      visit(node.body, fnScope, guards, fnDepth + 1);
    }
  };

  const visit = (
    node: ts.Node,
    scope: ScopeFrame | null,
    guards: ReadonlySet<string>,
    fnDepth: number
  ) => {
    if (
      typescript.isTypeNode(node) ||
      typescript.isInterfaceDeclaration(node) ||
      typescript.isTypeAliasDeclaration(node) ||
      typescript.isImportDeclaration(node) ||
      typescript.isExportDeclaration(node) ||
      hasDeclareModifier(node)
    ) {
      return;
    }

    if (typescript.isIdentifier(node)) {
      checkGlobalIdent(node, scope, guards);
      return;
    }

    if (typescript.isAwaitExpression(node)) {
      if (fnDepth === 0) {
        report(
          node,
          'Top-level await is not supported in the Convex V8 isolate runtime'
        );
      }
      visit(node.expression, scope, guards, fnDepth);
      return;
    }

    if (typescript.isVariableDeclarationList(node)) {
      const isAwaitUsing =
        (node.flags & typescript.NodeFlags.AwaitUsing) ===
        typescript.NodeFlags.AwaitUsing;
      if (fnDepth === 0 && isAwaitUsing) {
        report(
          node,
          'Top-level "await using" is not supported in the Convex V8 isolate runtime'
        );
      }
      for (const decl of node.declarations) {
        if (decl.initializer) {
          visit(decl.initializer, scope, guards, fnDepth);
        }
      }
      return;
    }

    if (typescript.isForOfStatement(node)) {
      if (fnDepth === 0 && node.awaitModifier) {
        report(
          node,
          'Top-level "for await" is not supported in the Convex V8 isolate runtime'
        );
      }
      const names = new Set<string>();
      if (typescript.isVariableDeclarationList(node.initializer)) {
        for (const decl of node.initializer.declarations) {
          collectBindingNames(decl.name, names);
        }
      }
      const loopScope = names.size > 0 ? { parent: scope, names } : scope;
      visit(node.initializer, loopScope, guards, fnDepth);
      visit(node.expression, loopScope, guards, fnDepth);
      visit(node.statement, loopScope, guards, fnDepth);
      return;
    }

    if (typescript.isForInStatement(node)) {
      const names = new Set<string>();
      if (typescript.isVariableDeclarationList(node.initializer)) {
        for (const decl of node.initializer.declarations) {
          collectBindingNames(decl.name, names);
        }
      }
      const loopScope = names.size > 0 ? { parent: scope, names } : scope;
      visit(node.initializer, loopScope, guards, fnDepth);
      visit(node.expression, loopScope, guards, fnDepth);
      visit(node.statement, loopScope, guards, fnDepth);
      return;
    }

    if (typescript.isForStatement(node)) {
      const names = new Set<string>();
      if (
        node.initializer &&
        typescript.isVariableDeclarationList(node.initializer)
      ) {
        for (const decl of node.initializer.declarations) {
          collectBindingNames(decl.name, names);
        }
      }
      const loopScope = names.size > 0 ? { parent: scope, names } : scope;
      if (node.initializer) {
        visit(node.initializer, loopScope, guards, fnDepth);
      }
      if (node.condition) {
        visit(node.condition, loopScope, guards, fnDepth);
      }
      if (node.incrementor) {
        visit(node.incrementor, loopScope, guards, fnDepth);
      }
      visit(node.statement, loopScope, guards, fnDepth);
      return;
    }

    if (typescript.isBlock(node)) {
      const names = new Set<string>();
      collectStatementScopeNames(node.statements, names, false);
      const blockScope = names.size > 0 ? { parent: scope, names } : scope;
      visitStatements(node.statements, blockScope, guards, fnDepth);
      return;
    }

    if (typescript.isIfStatement(node)) {
      visit(node.expression, scope, guards, fnDepth);
      const extracted = extractNodeGlobalGuards(node.expression);
      visit(
        node.thenStatement,
        scope,
        unionGuards(guards, extracted.truthy),
        fnDepth
      );
      if (node.elseStatement) {
        visit(
          node.elseStatement,
          scope,
          unionGuards(guards, extracted.falsy),
          fnDepth
        );
      }
      return;
    }

    if (typescript.isConditionalExpression(node)) {
      visit(node.condition, scope, guards, fnDepth);
      const extracted = extractNodeGlobalGuards(node.condition);
      visit(
        node.whenTrue,
        scope,
        unionGuards(guards, extracted.truthy),
        fnDepth
      );
      visit(
        node.whenFalse,
        scope,
        unionGuards(guards, extracted.falsy),
        fnDepth
      );
      return;
    }

    if (typescript.isBinaryExpression(node)) {
      const op = node.operatorToken.kind;
      if (
        op === typescript.SyntaxKind.AmpersandAmpersandToken ||
        op === typescript.SyntaxKind.BarBarToken
      ) {
        visit(node.left, scope, guards, fnDepth);
        const extracted = extractNodeGlobalGuards(node.left);
        const rightGuards =
          op === typescript.SyntaxKind.AmpersandAmpersandToken
            ? unionGuards(guards, extracted.truthy)
            : unionGuards(guards, extracted.falsy);
        visit(node.right, scope, rightGuards, fnDepth);
        return;
      }
    }

    if (typescript.isTypeOfExpression(node)) {
      const inner = unwrapTsExpr(node.expression);
      if (typescript.isIdentifier(inner)) {
        return;
      }
      visit(node.expression, scope, guards, fnDepth);
      return;
    }

    if (
      typescript.isFunctionDeclaration(node) ||
      typescript.isFunctionExpression(node) ||
      typescript.isArrowFunction(node) ||
      typescript.isMethodDeclaration(node) ||
      typescript.isConstructorDeclaration(node) ||
      typescript.isGetAccessorDeclaration(node) ||
      typescript.isSetAccessorDeclaration(node)
    ) {
      visitFunctionLike(node, scope, guards, fnDepth);
      return;
    }

    if (typescript.isClassStaticBlockDeclaration(node)) {
      const names = new Set<string>();
      collectStatementScopeNames(node.body.statements, names, false);
      visitStatements(
        node.body.statements,
        names.size > 0 ? { parent: scope, names } : scope,
        guards,
        fnDepth + 1
      );
      return;
    }

    if (typescript.isCatchClause(node)) {
      const names = new Set<string>();
      if (node.variableDeclaration) {
        collectBindingNames(node.variableDeclaration.name, names);
      }
      const catchScope = names.size > 0 ? { parent: scope, names } : scope;
      visit(node.block, catchScope, guards, fnDepth);
      return;
    }

    typescript.forEachChild(node, (child) =>
      visit(child, scope, guards, fnDepth)
    );
  };

  const programNames = new Set<string>();
  collectStatementScopeNames(sourceFile.statements, programNames, true);
  const rootScope: ScopeFrame = { parent: null, names: programNames };
  visitStatements(sourceFile.statements, rootScope, EMPTY_GUARDS, 0);

  return { violations, warnings, parseErrors };
}

function readConvexBundleConfig(root: string): {
  externalPackages: string[];
  functions: string;
} {
  const configPath = path.join(root, 'convex.json');
  if (!fs.existsSync(configPath)) {
    return { functions: 'convex', externalPackages: [] };
  }
  let config: Record<string, unknown>;
  try {
    config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<
      string,
      unknown
    >;
  } catch (error) {
    throw new OfflineVerifyCannotCheckError(
      `invalid convex.json: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  const dir =
    typeof config.functions === 'string' && config.functions.length > 0
      ? config.functions.replace(TRAILING_SLASHES_RE, '')
      : 'convex';
  const nodeCfg = config.node as { externalPackages?: unknown } | undefined;
  const rawExternal = nodeCfg?.externalPackages;
  const externalPackages = Array.isArray(rawExternal)
    ? rawExternal.filter(
        (entry): entry is string =>
          typeof entry === 'string' && entry.length > 0
      )
    : [];
  return { functions: dir, externalPackages };
}

function packageNameOf(specifier: string): string {
  if (specifier.startsWith('@')) {
    const parts = specifier.split('/');
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
  }
  return specifier.split('/')[0] ?? specifier;
}

function shouldMarkExternal(
  pkgName: string,
  pkgVersion: unknown,
  allowList: readonly string[]
): boolean {
  if (pkgName === 'convex') {
    return false;
  }
  if (
    typeof pkgVersion !== 'string' ||
    pkgVersion.startsWith('file:') ||
    pkgVersion.startsWith('git+file://') ||
    pkgVersion.startsWith('http://') ||
    pkgVersion.startsWith('https://') ||
    pkgVersion.startsWith('git://') ||
    pkgVersion.startsWith('git+ssh://') ||
    pkgVersion.startsWith('git+http://') ||
    pkgVersion.startsWith('git+https://')
  ) {
    return false;
  }
  return allowList.includes(pkgName) || allowList.includes('*');
}

function findNearestPackageJson(startDir: string): string | null {
  let cur = path.resolve(startDir);
  for (;;) {
    const candidate = path.join(cur, 'package.json');
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
    const parent = path.dirname(cur);
    if (parent === cur) {
      return null;
    }
    cur = parent;
  }
}

function resolveNodeModuleDir(
  pkgName: string,
  resolveDir: string
): string | null {
  const dirName = pkgName.startsWith('@')
    ? path.join(...pkgName.split('/').slice(0, 2))
    : pkgName;
  let cur = path.resolve(resolveDir);
  for (;;) {
    const candidate = path.join(cur, 'node_modules', dirName);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
    const parent = path.dirname(cur);
    if (parent === cur) {
      return null;
    }
    cur = parent;
  }
}

function computeExternalPackages(
  root: string,
  allowList: readonly string[]
): Map<string, string> {
  const map = new Map<string, string>();
  if (allowList.length === 0) {
    return map;
  }
  const pkgPath = findNearestPackageJson(root);
  if (!pkgPath) {
    return map;
  }
  let pkg: Record<string, Record<string, unknown> | undefined>;
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as Record<
      string,
      Record<string, unknown> | undefined
    >;
  } catch (error) {
    throw new OfflineVerifyCannotCheckError(
      `invalid ${pkgPath}: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  const pkgRoot = path.dirname(pkgPath);
  for (const field of [
    'dependencies',
    'devDependencies',
    'peerDependencies',
    'optionalDependencies',
  ] as const) {
    for (const [name, version] of Object.entries(pkg[field] ?? {})) {
      if (map.has(name)) {
        continue;
      }
      if (!shouldMarkExternal(name, version, allowList)) {
        continue;
      }
      const dirName = name.startsWith('@')
        ? path.join(...name.split('/').slice(0, 2))
        : name;
      const absPkgDir = path.join(pkgRoot, 'node_modules', dirName);
      if (fs.existsSync(absPkgDir)) {
        map.set(name, absPkgDir);
      }
    }
  }
  return map;
}

function createServerOnlyPlugin(): Plugin {
  return {
    name: 'convex-server-only',
    setup(build) {
      build.onResolve({ filter: SERVER_ONLY_FILTER_RE }, (args) => ({
        path: args.path,
        namespace: 'server-only-stub',
      }));
      build.onLoad(
        { filter: MATCH_ALL_RE, namespace: 'server-only-stub' },
        () => ({
          contents: '',
          loader: 'js',
        })
      );
    },
  };
}

function createAsyncHooksShimPlugin(): Plugin {
  return {
    name: 'convex-async-hooks-shim',
    setup(build) {
      build.onResolve({ filter: ASYNC_HOOKS_RE }, (args) => ({
        path: args.path,
        namespace: 'async-hooks-shim',
      }));
      build.onLoad(
        { filter: MATCH_ALL_RE, namespace: 'async-hooks-shim' },
        () => ({
          contents:
            'export const AsyncLocalStorage = globalThis.AsyncLocalStorage;\n' +
            'export const AsyncResource = globalThis.AsyncResource;\n' +
            'export default { AsyncLocalStorage, AsyncResource };\n',
          loader: 'js',
        })
      );
    },
  };
}

function createWasmPlugin(): Plugin {
  return {
    name: 'convex-wasm',
    setup(build) {
      build.onResolve({ filter: WASM_FILTER_RE }, (args) => {
        if (args.namespace === 'wasm-stub') {
          return { path: args.path, namespace: 'wasm-binary' };
        }
        if (args.resolveDir === '') {
          return null;
        }
        return {
          path: path.isAbsolute(args.path)
            ? args.path
            : path.join(args.resolveDir, args.path),
          namespace: 'wasm-stub',
        };
      });
      build.onLoad(
        { filter: MATCH_ALL_RE, namespace: 'wasm-stub' },
        (args) => ({
          contents: `import wasm from ${JSON.stringify(args.path)};\nexport default new WebAssembly.Module(wasm);\n`,
          loader: 'js',
        })
      );
      build.onLoad(
        { filter: MATCH_ALL_RE, namespace: 'wasm-binary' },
        async (args) => ({
          contents: await fs.promises.readFile(args.path),
          loader: 'binary',
        })
      );
    },
  };
}

function createNodeExternalsPlugin(
  externalPackages: ReadonlyMap<string, string>
): Plugin {
  return {
    name: 'convex-node-externals',
    setup(build) {
      build.onResolve({ namespace: 'file', filter: MATCH_ALL_RE }, (args) => {
        if (args.path.startsWith('.') || path.isAbsolute(args.path)) {
          return null;
        }
        const pkgName = packageNameOf(args.path);
        const expectedDir = externalPackages.get(pkgName);
        if (!expectedDir) {
          return null;
        }
        const resolved = resolveNodeModuleDir(pkgName, args.resolveDir);
        if (resolved && resolved === expectedDir) {
          return { path: args.path, external: true };
        }
        return null;
      });
    },
  };
}

function isRepoIsolateDependency(
  canonicalAbs: string,
  canonicalRoot: string
): boolean {
  const rel = relFrom(canonicalRoot, canonicalAbs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return false;
  }
  return !rel.split('/').includes('node_modules');
}

function createIsolateUseNodeGuardPlugin(
  nodeAbsPaths: ReadonlySet<string>,
  root: string,
  onViolation: (err: OfflineBundleError) => void,
  loadedIsolateFiles: Set<string>
): Plugin {
  return {
    name: 'convex-isolate-use-node-guard',
    setup(build) {
      build.onLoad(
        { filter: FILE_EXT_FILTER_RE, namespace: 'file' },
        (args) => {
          let canonical = args.path;
          try {
            canonical = fs.realpathSync(args.path);
          } catch {
            // Keep original path if realpath fails.
          }
          if (nodeAbsPaths.has(canonical)) {
            const rel = relFrom(root, canonical);
            onViolation({
              kind: 'runtime-boundary',
              bundle: 'isolate',
              file: rel,
              line: 1,
              message: `V8 isolate module imports "use node" file ${rel}; split Node actions into "use node" files only`,
            });
            return {
              errors: [
                {
                  text: `Cannot import "use node" module "${rel}" into the Convex V8 isolate runtime`,
                },
              ],
            };
          }
          if (isRepoIsolateDependency(canonical, root)) {
            loadedIsolateFiles.add(canonical);
          }
          return null;
        }
      );
    },
  };
}

function classifyEsbuildMessage(
  msg: Message,
  bundleName: string,
  root: string
): OfflineBundleError {
  const file = msg.location?.file
    ? relFrom(root, path.resolve(root, msg.location.file))
    : null;
  const line = msg.location?.line ?? null;
  const text = msg.text ?? 'esbuild error';
  const noteText = (msg.notes ?? []).map((n) => n.text).join(' ');

  if (
    msg.id === 'import-is-undefined' ||
    text.includes('No matching export in ')
  ) {
    return {
      kind: 'invalid-binding',
      bundle: bundleName,
      file,
      line,
      message: text,
    };
  }
  const unresolvedMatch = BARE_IMPORT_RE.exec(text);
  if (unresolvedMatch) {
    const spec = unresolvedMatch[1] ?? '';
    const isNodeBuiltin =
      bundleName !== 'node' &&
      !ASYNC_HOOKS_RE.test(spec) &&
      (NODE_BUILTINS.has(spec) ||
        noteText.includes('Are you trying to bundle for node?'));
    return {
      kind: isNodeBuiltin ? 'runtime-boundary' : 'unresolved-import',
      bundle: bundleName,
      file,
      line,
      specifier: spec,
      message: isNodeBuiltin
        ? `${text} (Node.js builtin "${spec}" imported in Convex V8 isolate without "use node" directive)`
        : text,
    };
  }
  return {
    kind: 'bundle-error',
    bundle: bundleName,
    file,
    line,
    message: text,
  };
}

async function runSingleEsbuild(
  bundleName: string,
  buildOptions: BuildOptions,
  root: string
): Promise<{
  errors: OfflineBundleError[];
  ok: boolean;
  warnings: OfflineBundleWarning[];
}> {
  const esbuild = loadEsbuild();
  try {
    const res = await esbuild.build({
      ...buildOptions,
      absWorkingDir: root,
      bundle: true,
      format: 'esm',
      target: 'esnext',
      jsx: 'automatic',
      outdir: 'out',
      conditions: ['convex', 'module'],
      write: false,
      treeShaking: true,
      define: { 'process.env.NODE_ENV': '"production"' },
      logLevel: 'silent',
      logOverride: {
        'import-is-undefined': 'error',
      },
    });
    const errors = res.errors.map((err) =>
      classifyEsbuildMessage(err, bundleName, root)
    );
    const warnings = res.warnings.map((w) => ({
      bundle: bundleName,
      file: w.location?.file
        ? relFrom(root, path.resolve(root, w.location.file))
        : null,
      line: w.location?.line ?? null,
      message: w.text,
    }));
    return { ok: errors.length === 0, errors, warnings };
  } catch (error) {
    if (
      error &&
      typeof error === 'object' &&
      'errors' in error &&
      Array.isArray((error as { errors: unknown }).errors)
    ) {
      return {
        ok: false,
        errors: (error as { errors: Message[] }).errors.map((err) =>
          classifyEsbuildMessage(err, bundleName, root)
        ),
        warnings: [],
      };
    }
    throw error;
  }
}

function findSpecialEntry(absDir: string, stem: string) {
  const tsPath = path.join(absDir, `${stem}.ts`);
  const jsPath = path.join(absDir, `${stem}.js`);
  const hasTs = fs.existsSync(tsPath) && fs.statSync(tsPath).isFile();
  const hasJs = fs.existsSync(jsPath) && fs.statSync(jsPath).isFile();
  return { tsPath, jsPath, hasTs, hasJs };
}

/**
 * Verifies every Convex entry point under `<root>/<functionsDir>` bundles
 * cleanly offline with esbuild under Convex's V8 isolate vs Node.js rules,
 * without booting a Convex backend or mutating any files.
 */
export async function verifyConvexBundleOffline(options?: {
  readonly dir?: string;
  readonly modules?: readonly string[];
  readonly root?: string;
}): Promise<OfflineBundleResult> {
  const startedAt = performance.now();
  const root = path.resolve(options?.root ?? process.cwd());

  let dir: string | null = null;
  let externalPackages: Map<string, string>;
  let canonicalRoot: string;
  let absDir: string;
  let modules: readonly string[];

  try {
    const config = readConvexBundleConfig(root);
    dir = options?.dir ?? config.functions;
    absDir = path.resolve(root, dir);
    if (!fs.existsSync(absDir)) {
      throw new OfflineVerifyCannotCheckError(`${dir} does not exist`);
    }
    canonicalRoot = fs.realpathSync(root);
    dir = relFrom(canonicalRoot, fs.realpathSync(absDir)) || dir;
    modules = options?.modules ?? discoverConvexEntryModules(absDir);
    externalPackages = computeExternalPackages(
      canonicalRoot,
      config.externalPackages
    );
  } catch (error) {
    if (!(error instanceof OfflineVerifyCannotCheckError)) {
      throw error;
    }
    return {
      ok: false,
      exitCode: 2,
      cannotCheck: true,
      durationMs: Math.round(performance.now() - startedAt),
      dir,
      isolateEntries: 0,
      nodeEntries: 0,
      specialEntries: [],
      nodeModuleFiles: [],
      errors: [],
      warnings: [],
      error: error.message,
    };
  }

  const errors: OfflineBundleError[] = [];
  const isolate: string[] = [];
  const node: string[] = [];
  const nodeAbsPaths = new Set<string>();
  const nodeModuleFiles: string[] = [];
  const isolateSourceByCanonical = new Map<
    string,
    { repoRel: string; source: string }
  >();
  const loadedIsolateFiles = new Set<string>();

  errors.push(...validateConvexModulePaths(dir, modules));

  for (const rel of modules) {
    const abs = path.join(absDir, rel);
    const repoRel = `${dir}/${rel}`;
    const source = fs.readFileSync(abs, 'utf8');
    const { hasUseNode, parseErrors } = inspectUseNodeDirective(
      repoRel,
      source
    );
    for (const err of parseErrors) {
      errors.push({
        kind: 'bundle-error',
        bundle: 'parse',
        file: err.file,
        line: null,
        message: err.message,
      });
    }
    const baseKey = stripExt(rel);
    if (hasUseNode) {
      if (MUST_BE_ISOLATE_BASES.has(baseKey)) {
        errors.push({
          kind: 'runtime-boundary',
          bundle: 'isolate',
          file: repoRel,
          line: 1,
          message: `"use node" directive is not allowed for ${rel}`,
        });
        continue;
      }
      node.push(abs);
      nodeAbsPaths.add(fs.realpathSync(abs));
      nodeModuleFiles.push(repoRel);
      continue;
    }
    isolate.push(abs);
    const canonicalAbs = fs.realpathSync(abs);
    isolateSourceByCanonical.set(canonicalAbs, { repoRel, source });
    loadedIsolateFiles.add(canonicalAbs);
  }

  const specialEntries: string[] = [];
  let schemaPath: string | null = null;
  const schemaFound = findSpecialEntry(absDir, 'schema');
  if (schemaFound.hasTs || schemaFound.hasJs) {
    schemaPath = schemaFound.hasTs ? schemaFound.tsPath : schemaFound.jsPath;
    const canonicalSchema = fs.realpathSync(schemaPath);
    const repoRel = relFrom(canonicalRoot, canonicalSchema);
    const schemaSource = fs.readFileSync(schemaPath, 'utf8');
    const check = inspectUseNodeDirective(repoRel, schemaSource);
    if (check.hasUseNode) {
      errors.push({
        kind: 'runtime-boundary',
        bundle: 'schema',
        file: repoRel,
        line: 1,
        message: `"use node" directive is not allowed for ${path.basename(schemaPath)}`,
      });
      schemaPath = null;
    } else {
      specialEntries.push(repoRel);
      isolateSourceByCanonical.set(canonicalSchema, {
        repoRel,
        source: schemaSource,
      });
      loadedIsolateFiles.add(canonicalSchema);
    }
  }

  let authConfigPath: string | null = null;
  const authFound = findSpecialEntry(absDir, 'auth.config');
  if (authFound.hasTs && authFound.hasJs) {
    errors.push({
      kind: 'bundle-error',
      bundle: 'auth',
      file: `${dir}/auth.config.ts`,
      line: null,
      message: `Found both ${dir}/auth.config.ts and ${dir}/auth.config.js; choose one`,
    });
  } else if (authFound.hasTs || authFound.hasJs) {
    authConfigPath = authFound.hasTs ? authFound.tsPath : authFound.jsPath;
    const canonicalAuth = fs.realpathSync(authConfigPath);
    const repoRel = relFrom(canonicalRoot, canonicalAuth);
    const authSource = fs.readFileSync(authConfigPath, 'utf8');
    const check = inspectUseNodeDirective(repoRel, authSource);
    if (check.hasUseNode) {
      errors.push({
        kind: 'runtime-boundary',
        bundle: 'auth',
        file: repoRel,
        line: 1,
        message: `"use node" directive is not allowed for ${path.basename(authConfigPath)}`,
      });
      authConfigPath = null;
    } else {
      specialEntries.push(repoRel);
      isolateSourceByCanonical.set(canonicalAuth, {
        repoRel,
        source: authSource,
      });
      loadedIsolateFiles.add(canonicalAuth);
    }
  }

  const isolateBoundaryErrors: OfflineBundleError[] = [];
  const isolatePlugins: Plugin[] = [
    createAsyncHooksShimPlugin(),
    createServerOnlyPlugin(),
    createIsolateUseNodeGuardPlugin(
      nodeAbsPaths,
      canonicalRoot,
      (err) => {
        isolateBoundaryErrors.push(err);
      },
      loadedIsolateFiles
    ),
    createWasmPlugin(),
  ];
  const nodePlugins: Plugin[] = [
    createServerOnlyPlugin(),
    createNodeExternalsPlugin(externalPackages),
    createWasmPlugin(),
  ];

  const builds: Promise<{
    errors: OfflineBundleError[];
    ok: boolean;
    warnings: OfflineBundleWarning[];
  }>[] = [];
  if (isolate.length > 0) {
    builds.push(
      runSingleEsbuild(
        'isolate',
        {
          entryPoints: isolate,
          outbase: absDir,
          platform: 'browser',
          splitting: true,
          chunkNames: '_deps/[hash]',
          plugins: isolatePlugins,
        },
        canonicalRoot
      )
    );
  }
  if (node.length > 0) {
    builds.push(
      runSingleEsbuild(
        'node',
        {
          entryPoints: node,
          outbase: absDir,
          platform: 'node',
          splitting: true,
          chunkNames: '_deps/node/[hash]',
          plugins: nodePlugins,
        },
        canonicalRoot
      )
    );
  }
  if (schemaPath) {
    builds.push(
      runSingleEsbuild(
        'schema',
        {
          entryPoints: [schemaPath],
          outbase: absDir,
          platform: 'browser',
          splitting: true,
          chunkNames: '_deps/[hash]',
          plugins: isolatePlugins,
        },
        canonicalRoot
      )
    );
  }
  if (authConfigPath) {
    builds.push(
      runSingleEsbuild(
        'auth',
        {
          entryPoints: [authConfigPath],
          outbase: absDir,
          platform: 'browser',
          splitting: false,
          plugins: isolatePlugins,
        },
        canonicalRoot
      )
    );
  }

  const buildsPromise = Promise.all(builds);
  const warnings: OfflineBundleWarning[] = [];
  const inspectedIsolateFiles = new Set<string>();
  for (const [canonicalAbs, entry] of isolateSourceByCanonical) {
    inspectedIsolateFiles.add(canonicalAbs);
    const astCheck = inspectIsolateModuleAst(entry.repoRel, entry.source);
    errors.push(...astCheck.violations);
    warnings.push(...astCheck.warnings);
  }

  const settled = await buildsPromise;
  for (const part of settled) {
    errors.push(...part.errors);
    warnings.push(...part.warnings);
  }
  for (const canonicalAbs of loadedIsolateFiles) {
    if (inspectedIsolateFiles.has(canonicalAbs)) {
      continue;
    }
    inspectedIsolateFiles.add(canonicalAbs);
    if (nodeAbsPaths.has(canonicalAbs) || !fs.existsSync(canonicalAbs)) {
      continue;
    }
    const repoRel = relFrom(canonicalRoot, canonicalAbs);
    const source = fs.readFileSync(canonicalAbs, 'utf8');
    const astCheck = inspectIsolateModuleAst(repoRel, source);
    errors.push(...astCheck.violations);
    warnings.push(...astCheck.warnings);
  }

  for (const err of isolateBoundaryErrors) {
    const duplicate = errors.some(
      (existing) =>
        existing.file === err.file &&
        existing.message.includes(
          `Cannot import "use node" module "${err.file}"`
        )
    );
    if (!duplicate) {
      errors.push(err);
    }
  }

  const ok = errors.length === 0;
  return {
    ok,
    exitCode: ok ? 0 : 1,
    cannotCheck: false,
    durationMs: Math.round(performance.now() - startedAt),
    dir,
    isolateEntries: isolate.length,
    nodeEntries: node.length,
    specialEntries,
    nodeModuleFiles,
    errors,
    warnings,
    error: null,
  };
}

function getPropertyNameText(name: ts.PropertyName): string | null {
  if (
    typescript.isIdentifier(name) ||
    typescript.isStringLiteral(name) ||
    typescript.isNoSubstitutionTemplateLiteral(name) ||
    typescript.isNumericLiteral(name)
  ) {
    return name.text;
  }
  return null;
}

function isFunctionReferenceTypeNode(node: ts.TypeNode): boolean {
  if (typescript.isTypeReferenceNode(node)) {
    if (typescript.isIdentifier(node.typeName)) {
      return node.typeName.text === 'FunctionReference';
    }
    if (typescript.isQualifiedName(node.typeName)) {
      return node.typeName.right.text === 'FunctionReference';
    }
  }
  if (typescript.isImportTypeNode(node) && node.qualifier) {
    const right = typescript.isIdentifier(node.qualifier)
      ? node.qualifier.text
      : node.qualifier.right.text;
    return right === 'FunctionReference';
  }
  return false;
}

function collectStaticApiModules(
  typeNode: ts.TypeLiteralNode,
  prefix: readonly string[],
  out: Set<string>
): boolean {
  for (const member of typeNode.members) {
    if (!typescript.isPropertySignature(member) || !member.type) {
      return false;
    }
    const name = getPropertyNameText(member.name);
    if (name === null) {
      return false;
    }
    if (typescript.isTypeLiteralNode(member.type)) {
      if (member.type.members.length === 0) {
        if (prefix.length > 0) {
          out.add([...prefix, name].join('/'));
        }
      } else if (
        !collectStaticApiModules(member.type, [...prefix, name], out)
      ) {
        return false;
      }
    } else if (isFunctionReferenceTypeNode(member.type)) {
      if (prefix.length === 0) {
        return false;
      }
      out.add(prefix.join('/'));
    } else {
      return false;
    }
  }
  return true;
}

/**
 * Verifies `<functionsDir>/_generated/api.d.ts` offline for BOTH dynamic
 * (`ApiFromModules<{ ... }>`) and static (`staticApi: true`, inline `api` /
 * `internal` type literals) Convex codegen outputs:
 * - Every listed module refers to an existing Convex entry module (no stale entries).
 * - In dynamic mode, every `import type * as <ident> from "../<module>.js"` matches its `fullApi` entry.
 * - Every required handler module (from kitcn procedure discovery) is present.
 */
export function verifyConvexApiDtsModules(options: {
  readonly functionsDir: string;
  readonly modules?: readonly string[];
  readonly requiredModules?: readonly string[];
  readonly root?: string;
}): ApiDtsModulesResult {
  const root = path.resolve(options.root ?? process.cwd());
  const absDir = path.resolve(root, options.functionsDir);
  const apiDtsPath = path.join(absDir, '_generated', 'api.d.ts');
  const relApiDts = relFrom(root, apiDtsPath) || '_generated/api.d.ts';

  if (!fs.existsSync(apiDtsPath)) {
    return {
      ok: false,
      cannotCheck: false,
      missing: [relApiDts],
      stale: [],
      importProblems: [],
      error: `Missing ${relApiDts}`,
    };
  }

  let modules: readonly string[];
  try {
    modules = options.modules ?? discoverConvexEntryModules(absDir);
  } catch (error) {
    return {
      ok: false,
      cannotCheck: true,
      missing: [],
      stale: [],
      importProblems: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }

  const existingModuleKeys = new Set(modules.map((file) => stripExt(file)));
  const apiDts = fs.readFileSync(apiDtsPath, 'utf8').replaceAll('\r\n', '\n');
  const sourceFile = typescript.createSourceFile(
    apiDtsPath,
    apiDts,
    typescript.ScriptTarget.Latest,
    true,
    typescript.ScriptKind.TS
  );
  const parseErrors = getParseDiagnostics(sourceFile);
  if (parseErrors.length > 0) {
    const first = parseErrors[0];
    const message = first
      ? typescript.flattenDiagnosticMessageText(first.messageText, '\n')
      : 'syntax error';
    return {
      ok: false,
      cannotCheck: true,
      missing: [],
      stale: [],
      importProblems: [],
      error: `${relApiDts}: syntax error: ${message}`,
    };
  }

  const importsByIdent = new Map<string, string>();
  const importProblems: string[] = [];
  let fullApiTypeLiteral: ts.TypeLiteralNode | null = null;
  let staticApiTypeLiteral: ts.TypeLiteralNode | null = null;
  let staticInternalTypeLiteral: ts.TypeLiteralNode | null = null;

  for (const stmt of sourceFile.statements) {
    if (
      typescript.isImportDeclaration(stmt) &&
      typescript.isStringLiteral(stmt.moduleSpecifier) &&
      stmt.importClause?.namedBindings &&
      typescript.isNamespaceImport(stmt.importClause.namedBindings)
    ) {
      const ident = stmt.importClause.namedBindings.name.text;
      const spec = stmt.moduleSpecifier.text;
      const match = API_IMPORT_TARGET_RE.exec(spec);
      if (match) {
        importsByIdent.set(ident, match[1] ?? '');
      } else {
        const line =
          sourceFile.getLineAndCharacterOfPosition(stmt.getStart(sourceFile))
            .line + 1;
        importProblems.push(
          `${relApiDts}:${String(line)}: unrecognized module import ${JSON.stringify(spec)}`
        );
      }
      continue;
    }

    if (!typescript.isVariableStatement(stmt)) {
      continue;
    }

    for (const decl of stmt.declarationList.declarations) {
      if (!typescript.isIdentifier(decl.name) || !decl.type) {
        continue;
      }
      const name = decl.name.text;
      if (
        name === 'fullApi' &&
        typescript.isTypeReferenceNode(decl.type) &&
        typescript.isIdentifier(decl.type.typeName) &&
        decl.type.typeName.text === 'ApiFromModules' &&
        decl.type.typeArguments?.length === 1 &&
        typescript.isTypeLiteralNode(decl.type.typeArguments[0]!)
      ) {
        fullApiTypeLiteral = decl.type.typeArguments[0]!;
      } else if (name === 'api' && typescript.isTypeLiteralNode(decl.type)) {
        staticApiTypeLiteral = decl.type;
      } else if (
        name === 'internal' &&
        typescript.isTypeLiteralNode(decl.type)
      ) {
        staticInternalTypeLiteral = decl.type;
      }
    }
  }

  const listedKeys = new Set<string>();

  if (fullApiTypeLiteral !== null) {
    for (const member of fullApiTypeLiteral.members) {
      if (
        !typescript.isPropertySignature(member) ||
        !member.type ||
        !typescript.isTypeQueryNode(member.type) ||
        !typescript.isIdentifier(member.type.exprName)
      ) {
        const line =
          sourceFile.getLineAndCharacterOfPosition(member.getStart(sourceFile))
            .line + 1;
        return {
          ok: false,
          cannotCheck: true,
          missing: [],
          stale: [],
          importProblems,
          error: `${relApiDts}:${String(line)}: unrecognized fullApi entry`,
        };
      }
      const key = getPropertyNameText(member.name);
      if (key === null) {
        const line =
          sourceFile.getLineAndCharacterOfPosition(member.getStart(sourceFile))
            .line + 1;
        return {
          ok: false,
          cannotCheck: true,
          missing: [],
          stale: [],
          importProblems,
          error: `${relApiDts}:${String(line)}: unrecognized fullApi entry key`,
        };
      }
      const ident = member.type.exprName.text;
      listedKeys.add(key);
      const importedTarget = importsByIdent.get(ident);
      if (importedTarget === undefined) {
        importProblems.push(
          `${relApiDts}: fullApi entry "${key}" references missing import "${ident}"`
        );
      } else if (importedTarget !== key) {
        importProblems.push(
          `${relApiDts}: fullApi entry "${key}" imports "../${importedTarget}.js"`
        );
      }
    }
  } else if (
    staticApiTypeLiteral !== null &&
    staticInternalTypeLiteral !== null
  ) {
    const validApi = collectStaticApiModules(
      staticApiTypeLiteral,
      [],
      listedKeys
    );
    const validInternal = collectStaticApiModules(
      staticInternalTypeLiteral,
      [],
      listedKeys
    );
    if (!validApi || !validInternal) {
      return {
        ok: false,
        cannotCheck: true,
        missing: [],
        stale: [],
        importProblems,
        error: `${relApiDts}: unrecognized static api/internal type shape`,
      };
    }
  } else {
    return {
      ok: false,
      cannotCheck: true,
      missing: [],
      stale: [],
      importProblems: [],
      error: `${relApiDts}: unrecognized _generated/api.d.ts shape (expected dynamic ApiFromModules or static api/internal declarations)`,
    };
  }

  const stale = [...listedKeys]
    .filter((key) => !existingModuleKeys.has(key))
    .sort(compareCodeUnit);

  const required = options.requiredModules ?? [...existingModuleKeys];
  const missing = [...new Set(required)]
    .filter((key) => existingModuleKeys.has(key) && !listedKeys.has(key))
    .sort(compareCodeUnit);

  importProblems.sort(compareCodeUnit);

  const ok =
    missing.length === 0 && stale.length === 0 && importProblems.length === 0;
  return {
    ok,
    cannotCheck: false,
    missing,
    stale,
    importProblems,
    error: null,
  };
}
