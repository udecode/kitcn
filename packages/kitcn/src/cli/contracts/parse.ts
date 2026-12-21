import type ts from 'typescript';
import { createTypeScriptProxy } from '../utils/typescript-runtime.js';
import { CONTRACT_HEADER } from './rewrite.js';

const typescript = createTypeScriptProxy();

export type ApiFnType = 'query' | 'mutation' | 'action';

export type LeafNode = {
  readonly exportName: string;
  readonly fnType: ApiFnType;
  readonly ident: string;
  readonly importTarget: string;
  readonly key: string;
  readonly kind: 'leaf';
  readonly metaLiteral: string;
};

export type GroupNode = {
  readonly children: readonly ApiNode[];
  readonly key: string;
  readonly kind: 'group';
};

export type ApiNode = LeafNode | GroupNode;

export type HttpRouteContract = {
  readonly key: string;
  readonly method: string;
  readonly path: string;
};

export type ParsedApiSurface = {
  readonly domains: readonly GroupNode[];
  readonly httpImportTarget: string | null;
  readonly httpRoutes: readonly HttpRouteContract[];
  readonly tablesImportTarget: string | null;
};

const SAFE_IDENT_KEY_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const LEADING_UNDERSCORES_RE = /^_+/;
const NON_IDENT_CHARS_RE = /[^A-Za-z0-9_]/g;
const INVALID_DOMAIN_KEY_CHARS_RE = /[/\\\0]/;
/**
 * Shard stems reserved for generated contract support/barrel files. Domain keys
 * matching these (case-insensitively, for macOS/Windows compatibility) are
 * mapped to a non-colliding `_domain_<key>` filename.
 */
export const RESERVED_CONTRACT_SHARD_STEMS: ReadonlySet<string> = new Set([
  'api',
  '_leaf',
  '_models',
  'http',
]);

/**
 * Maps each non-empty top-level API domain key to a deterministic,
 * filesystem-safe shard filename stem (without `.d.ts`) that never collides
 * with reserved contract filenames (`api`, `_leaf`, `_models`, `http`) or
 * another domain (even on case-insensitive filesystems).
 */
export function resolveDomainShardStems(
  domains: readonly GroupNode[]
): Map<string, string> {
  const stems = new Map<string, string>();
  const usedLower = new Set<string>(RESERVED_CONTRACT_SHARD_STEMS);
  const sorted = [...domains].sort((a, b) => compareCodeUnit(a.key, b.key));

  for (const domain of sorted) {
    if (domain.children.length === 0) {
      continue;
    }
    if (
      domain.key.length === 0 ||
      domain.key === '.' ||
      domain.key === '..' ||
      INVALID_DOMAIN_KEY_CHARS_RE.test(domain.key)
    ) {
      throw new Error(
        `Invalid top-level domain key ${JSON.stringify(domain.key)} in api.ts`
      );
    }

    let stem = domain.key;
    if (usedLower.has(stem.toLowerCase())) {
      const base = `_domain_${domain.key}`;
      stem = base;
      let suffix = 2;
      while (usedLower.has(stem.toLowerCase())) {
        stem = `${base}_${String(suffix)}`;
        suffix += 1;
      }
    }
    usedLower.add(stem.toLowerCase());
    stems.set(domain.key, stem);
  }

  return stems;
}

/** Deterministic UTF-16 code-unit comparison (locale-independent). */
export function compareCodeUnit(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

function getParseDiagnostics(
  sourceFile: ts.SourceFile
): readonly ts.Diagnostic[] {
  const internal = sourceFile as ts.SourceFile & {
    parseDiagnostics?: readonly ts.Diagnostic[];
  };
  return internal.parseDiagnostics ?? [];
}

function propNameText(name: ts.PropertyName): string {
  if (
    typescript.isIdentifier(name) ||
    typescript.isStringLiteral(name) ||
    typescript.isNumericLiteral(name)
  ) {
    return name.text;
  }
  throw new Error(
    `Unsupported property name kind in api.ts: ${String(name.kind)}`
  );
}

export function pascalCase(name: string): string {
  const cleaned = name.replace(LEADING_UNDERSCORES_RE, '');
  const first = cleaned[0];
  return first === undefined
    ? 'Root'
    : `${first.toUpperCase()}${cleaned.slice(1)}`;
}

function safeLeafIdent(pathParts: readonly string[]): string {
  return `__leaf_${pathParts.join('__').replace(NON_IDENT_CHARS_RE, '_')}`;
}

function formatPropertyKey(key: string): string {
  return SAFE_IDENT_KEY_RE.test(key) ? key : JSON.stringify(key);
}

function isApiFnType(value: string): value is ApiFnType {
  return value === 'query' || value === 'mutation' || value === 'action';
}

function unwrapExpression(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (
    typescript.isAsExpression(current) ||
    typescript.isSatisfiesExpression(current) ||
    typescript.isParenthesizedExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function parseCreateApiLeafCall(
  init: ts.Expression,
  sf: ts.SourceFile,
  source: string,
  pathParts: readonly string[]
): Omit<LeafNode, 'kind' | 'key' | 'ident'> {
  const dotted = pathParts.join('.');
  if (
    !typescript.isCallExpression(init) ||
    !typescript.isIdentifier(init.expression) ||
    init.expression.text !== 'createApiLeaf'
  ) {
    throw new Error(`Expected createApiLeaf(...) call at api.${dotted}`);
  }

  const typeArgs = init.typeArguments;
  if (!typeArgs || typeArgs.length < 2) {
    throw new Error(`Missing type arguments on createApiLeaf at api.${dotted}`);
  }

  const fnTypeNode = typeArgs[0];
  if (
    !fnTypeNode ||
    !typescript.isLiteralTypeNode(fnTypeNode) ||
    !typescript.isStringLiteral(fnTypeNode.literal) ||
    !isApiFnType(fnTypeNode.literal.text)
  ) {
    throw new Error(`Invalid function type literal at api.${dotted}`);
  }
  const fnType = fnTypeNode.literal.text;

  const exportTypeNode = typeArgs[1];
  if (
    !exportTypeNode ||
    !typescript.isImportTypeNode(exportTypeNode) ||
    !exportTypeNode.isTypeOf ||
    !typescript.isLiteralTypeNode(exportTypeNode.argument) ||
    !typescript.isStringLiteral(exportTypeNode.argument.literal) ||
    !exportTypeNode.qualifier ||
    !typescript.isIdentifier(exportTypeNode.qualifier)
  ) {
    throw new Error(
      `Expected typeof import(<path>).ExportName type argument at api.${dotted}`
    );
  }
  const importTarget = exportTypeNode.argument.literal.text;
  const exportName = exportTypeNode.qualifier.text;
  if (!SAFE_IDENT_KEY_RE.test(exportName)) {
    throw new Error(`Invalid export name "${exportName}" at api.${dotted}`);
  }

  const metaArg = init.arguments[1];
  if (!metaArg || !typescript.isObjectLiteralExpression(metaArg)) {
    throw new Error(`Expected metadata object literal at api.${dotted}`);
  }
  const metaLiteral = source
    .slice(metaArg.getStart(sf), metaArg.getEnd())
    .trim();

  return { fnType, importTarget, exportName, metaLiteral };
}

function parseHttpRoutesObject(
  obj: ts.ObjectLiteralExpression
): HttpRouteContract[] {
  const routes: HttpRouteContract[] = [];
  const seenKeys = new Set<string>();
  for (const prop of obj.properties) {
    if (!typescript.isPropertyAssignment(prop)) {
      throw new Error('Unexpected non-PropertyAssignment inside api._http');
    }
    const key = propNameText(prop.name);
    if (seenKeys.has(key)) {
      throw new Error(`Duplicate key "${key}" inside api._http`);
    }
    seenKeys.add(key);
    const value = unwrapExpression(prop.initializer);
    if (!typescript.isObjectLiteralExpression(value)) {
      throw new Error(
        `Expected route object literal at api._http[${JSON.stringify(key)}]`
      );
    }
    let routePath: string | null = null;
    let routeMethod: string | null = null;
    for (const field of value.properties) {
      if (!typescript.isPropertyAssignment(field)) {
        continue;
      }
      const fieldName = propNameText(field.name);
      const fieldVal = unwrapExpression(field.initializer);
      if (typescript.isStringLiteral(fieldVal)) {
        if (fieldName === 'path') {
          routePath = fieldVal.text;
        } else if (fieldName === 'method') {
          routeMethod = fieldVal.text;
        }
      }
    }
    if (routePath === null || routeMethod === null) {
      throw new Error(
        `Expected string path and method at api._http[${JSON.stringify(key)}]`
      );
    }
    routes.push({ key, path: routePath, method: routeMethod });
  }
  routes.sort((a, b) => compareCodeUnit(a.key, b.key));
  return routes;
}

function parseObjectLiteral(
  obj: ts.ObjectLiteralExpression,
  sf: ts.SourceFile,
  source: string,
  pathPrefix: readonly string[]
): ApiNode[] {
  const seenKeys = new Set<string>();
  const nodes: ApiNode[] = [];
  for (const prop of obj.properties) {
    if (!typescript.isPropertyAssignment(prop)) {
      throw new Error(
        `Unexpected non-PropertyAssignment in api.ts under ${pathPrefix.join('.') || 'api'}`
      );
    }
    const key = propNameText(prop.name);
    if (seenKeys.has(key)) {
      throw new Error(
        `Duplicate key "${key}" in api.ts under ${pathPrefix.join('.') || 'api'}`
      );
    }
    seenKeys.add(key);
    const nextPath = [...pathPrefix, key];
    const init = unwrapExpression(prop.initializer);
    if (typescript.isObjectLiteralExpression(init)) {
      nodes.push({
        kind: 'group',
        key,
        children: parseObjectLiteral(init, sf, source, nextPath),
      });
    } else {
      const leaf = parseCreateApiLeafCall(init, sf, source, nextPath);
      nodes.push({
        kind: 'leaf',
        key,
        ident: safeLeafIdent(nextPath),
        ...leaf,
      });
    }
  }
  nodes.sort((a, b) => compareCodeUnit(a.key, b.key));
  return nodes;
}

function collectNamedImportSpecifiers(sf: ts.SourceFile): Map<string, string> {
  const specifiers = new Map<string, string>();
  for (const stmt of sf.statements) {
    if (
      !typescript.isImportDeclaration(stmt) ||
      !typescript.isStringLiteral(stmt.moduleSpecifier)
    ) {
      continue;
    }
    const namedBindings = stmt.importClause?.namedBindings;
    if (!namedBindings || !typescript.isNamedImports(namedBindings)) {
      continue;
    }
    for (const element of namedBindings.elements) {
      specifiers.set(element.name.text, stmt.moduleSpecifier.text);
    }
  }
  return specifiers;
}

/**
 * Parses `export const api = { ... } as const` (plus optional `http`, `_http`,
 * and `tables`-derived model exports) from `<sharedDir>/api.ts`, returning
 * top-level domain groups and metadata sorted in code-unit order.
 */
export function parseApiSurface(apiSource: string): ParsedApiSurface {
  const sf = typescript.createSourceFile(
    'api.ts',
    apiSource,
    typescript.ScriptTarget.Latest,
    true,
    typescript.ScriptKind.TS
  );
  const parseErrors = getParseDiagnostics(sf);
  if (parseErrors.length > 0) {
    const first = parseErrors[0];
    const message = first
      ? typescript.flattenDiagnosticMessageText(first.messageText, '\n')
      : 'syntax error';
    throw new Error(`Syntax error while parsing api.ts: ${message}`);
  }

  const namedImports = collectNamedImportSpecifiers(sf);
  let hasTableNameExport = false;
  let hasSelectExport = false;
  let hasInsertExport = false;

  for (const stmt of sf.statements) {
    if (typescript.isTypeAliasDeclaration(stmt)) {
      if (stmt.name.text === 'TableName') {
        hasTableNameExport = true;
      } else if (stmt.name.text === 'Select') {
        hasSelectExport = true;
      } else if (stmt.name.text === 'Insert') {
        hasInsertExport = true;
      }
    }
  }

  const tablesImportTarget =
    hasTableNameExport && hasSelectExport && hasInsertExport
      ? (namedImports.get('tables') ?? null)
      : null;

  for (const stmt of sf.statements) {
    if (!typescript.isVariableStatement(stmt)) {
      continue;
    }
    for (const decl of stmt.declarationList.declarations) {
      if (!typescript.isIdentifier(decl.name) || decl.name.text !== 'api') {
        continue;
      }
      if (!decl.initializer) {
        throw new Error('`api` declaration in api.ts has no initializer');
      }
      const init = unwrapExpression(decl.initializer);
      if (!typescript.isObjectLiteralExpression(init)) {
        throw new Error('`api` initializer in api.ts is not an object literal');
      }

      const domains: GroupNode[] = [];
      let httpRoutes: HttpRouteContract[] = [];
      let httpImportTarget: string | null = null;
      const seenTopKeys = new Set<string>();
      const seenTypeNames = new Map<string, string>();

      for (const prop of init.properties) {
        if (!typescript.isPropertyAssignment(prop)) {
          throw new Error('Unexpected non-PropertyAssignment at top-level api');
        }
        const key = propNameText(prop.name);
        if (seenTopKeys.has(key)) {
          throw new Error(`Duplicate key "${key}" at top-level api`);
        }
        seenTopKeys.add(key);

        if (key === '_http') {
          const routesObj = unwrapExpression(prop.initializer);
          if (!typescript.isObjectLiteralExpression(routesObj)) {
            throw new Error('Expected object literal at api._http');
          }
          httpRoutes = parseHttpRoutesObject(routesObj);
          continue;
        }

        if (key === 'http') {
          const importedHttp = namedImports.get('httpRouter') ?? null;
          const value = unwrapExpression(prop.initializer);
          if (importedHttp !== null) {
            httpImportTarget = importedHttp;
            continue;
          }
          if (!typescript.isObjectLiteralExpression(value)) {
            throw new Error(
              'Expected `import type { httpRouter } from "..."` for api.http'
            );
          }
        }

        const value = unwrapExpression(prop.initializer);
        if (!typescript.isObjectLiteralExpression(value)) {
          throw new Error(`Unexpected top-level leaf "${key}" in api.ts`);
        }
        const children = parseObjectLiteral(value, sf, apiSource, [key]);
        if (children.length > 0) {
          const typeName = `${pascalCase(key)}Api`;
          const prev = seenTypeNames.get(typeName);
          if (prev !== undefined) {
            throw new Error(
              `Top-level domains "${prev}" and "${key}" collide on type name "${typeName}"`
            );
          }
          seenTypeNames.set(typeName, key);
        }
        domains.push({ kind: 'group', key, children });
      }

      if (httpImportTarget !== null && seenTypeNames.has('HttpApi')) {
        const colliding = seenTypeNames.get('HttpApi');
        throw new Error(
          `Top-level domain "${colliding}" collides with generated HTTP contract type name "HttpApi"`
        );
      }

      domains.sort((a, b) => compareCodeUnit(a.key, b.key));
      return {
        domains,
        httpImportTarget,
        httpRoutes,
        tablesImportTarget,
      };
    }
  }

  throw new Error('Could not find `export const api` in api.ts');
}

export function collectLeaves(node: ApiNode, out: LeafNode[] = []): LeafNode[] {
  if (node.kind === 'leaf') {
    out.push(node);
  } else {
    for (const child of node.children) {
      collectLeaves(child, out);
    }
  }
  return out;
}

function renderTypeTree(nodes: readonly ApiNode[], indent: string): string {
  if (nodes.length === 0) {
    return '{}';
  }
  const lines: string[] = ['{'];
  for (const node of nodes) {
    const keyText = formatPropertyKey(node.key);
    if (node.kind === 'leaf') {
      lines.push(`${indent}  readonly ${keyText}: typeof ${node.ident};`);
    } else {
      lines.push(
        `${indent}  readonly ${keyText}: ${renderTypeTree(node.children, `${indent}  `)};`
      );
    }
  }
  lines.push(`${indent}}`);
  return lines.join('\n');
}

export const LEAF_HELPER_TS = `// Intermediate leaf helper for kitcn contracts.
import type {
  DefaultFunctionArgs,
  FunctionReference,
  RegisteredAction,
  RegisteredMutation,
  RegisteredQuery,
} from 'convex/server';
import type { DecodeWireDate } from 'kitcn/server';

export type ApiFunctionType = 'query' | 'mutation' | 'action';

export type ApiLeaf<
  TType extends ApiFunctionType,
  TArgs extends DefaultFunctionArgs,
  TReturn,
  TMeta extends Record<string, unknown>,
> = FunctionReference<TType, 'public', TArgs, TReturn> &
  TMeta & {
    functionRef: FunctionReference<TType, 'public', TArgs, TReturn>;
  };

type RawArgs<TExport> =
  TExport extends FunctionReference<any, any, infer TArgs, any>
    ? TArgs
    : TExport extends RegisteredQuery<any, infer TArgs, any>
      ? TArgs
      : TExport extends RegisteredMutation<any, infer TArgs, any>
        ? TArgs
        : TExport extends RegisteredAction<any, infer TArgs, any>
          ? TArgs
          : never;

type RawReturn<TExport> =
  TExport extends FunctionReference<any, any, any, infer TReturn>
    ? Awaited<TReturn>
    : TExport extends RegisteredQuery<any, any, infer TReturn>
      ? Awaited<TReturn>
      : TExport extends RegisteredMutation<any, any, infer TReturn>
        ? Awaited<TReturn>
        : TExport extends RegisteredAction<any, any, infer TReturn>
          ? Awaited<TReturn>
          : never;

type InferArgs<TExport> = DecodeWireDate<RawArgs<TExport>>;
type InferReturn<TExport> = DecodeWireDate<RawReturn<TExport>>;

type CoerceArgs<TArgs> = TArgs extends DefaultFunctionArgs
  ? TArgs
  : TArgs extends Record<string, any>
    ? TArgs
    : Record<string, never>;

export declare function materializeLeaf<
  TType extends ApiFunctionType,
  TExport,
  const TMeta extends Record<string, unknown>,
>(
  meta: TMeta
): ApiLeaf<TType, CoerceArgs<InferArgs<TExport>>, InferReturn<TExport>, TMeta>;
`;

export const LEAF_HELPER_DTS = `${CONTRACT_HEADER}// Shared leaf contract helper decoupled from backend modules.
import type { DefaultFunctionArgs, FunctionReference } from 'convex/server';

export type ApiFunctionType = 'query' | 'mutation' | 'action';

export type ApiLeaf<
  TType extends ApiFunctionType,
  TArgs extends DefaultFunctionArgs,
  TReturn,
  TMeta extends Record<string, unknown>,
> = FunctionReference<TType, 'public', TArgs, TReturn> &
  TMeta & {
    functionRef: FunctionReference<TType, 'public', TArgs, TReturn>;
  };
`;

/** Renders the intermediate `.ts` shard compiled for one API domain. */
export function renderDomainShardTs(
  domain: GroupNode,
  resolveImportFromApi: (importTarget: string) => string
): string {
  const leaves = collectLeaves(domain);
  const seenIdents = new Set<string>();
  const typeName = `${pascalCase(domain.key)}Api`;
  const lines: string[] = [
    '// Intermediate shard for kitcn contracts.',
    'import { materializeLeaf } from "./_leaf";',
    '',
  ];
  for (const leaf of leaves) {
    if (seenIdents.has(leaf.ident)) {
      throw new Error(
        `Leaf identifier collision "${leaf.ident}" inside domain "${domain.key}"`
      );
    }
    seenIdents.add(leaf.ident);
    const target = resolveImportFromApi(leaf.importTarget);
    lines.push(
      `export const ${leaf.ident} = materializeLeaf<${JSON.stringify(leaf.fnType)}, typeof import(${JSON.stringify(target)}).${leaf.exportName}, ${leaf.metaLiteral}>(${leaf.metaLiteral});`
    );
  }
  lines.push('');
  lines.push(
    `export type ${typeName} = ${renderTypeTree(domain.children, '')};`
  );
  lines.push('');
  return lines.join('\n');
}

/** Renders the intermediate `.ts` shard for `api.http` when `httpRouter` exists. */
export function renderHttpShardTs(resolvedHttpImport: string): string {
  return [
    '// Intermediate HTTP router shard for kitcn contracts.',
    'import type { CRPCHttpRouter, HttpProcedure, HttpRouterRecord } from "kitcn/server";',
    '',
    'type MaterializeHttpNode<T> =',
    '  T extends HttpProcedure<infer TInput, infer TOutput, infer TParams, infer TQuery, infer TMethod, infer TForm>',
    '    ? HttpProcedure<TInput, TOutput, TParams, TQuery, TMethod, TForm>',
    '    : T extends CRPCHttpRouter<infer TRecord>',
    '      ? CRPCHttpRouter<{ [K in keyof TRecord]: MaterializeHttpNode<TRecord[K]> }>',
    '      : T extends HttpRouterRecord',
    '        ? { [K in keyof T]: MaterializeHttpNode<T[K]> }',
    '        : T;',
    '',
    'declare function materializeHttp<T>(): MaterializeHttpNode<T>;',
    `export const __http = materializeHttp<typeof import(${JSON.stringify(resolvedHttpImport)}).httpRouter>();`,
    'export type HttpApi = typeof __http;',
    '',
  ].join('\n');
}

/**
 * Renders the intermediate `.ts` shard for `TableName`, `Select<T>`, and
 * `Insert<T>` when `schema.ts` exports `tables`.
 */
export function renderModelsShardTs(resolvedTablesImport: string): string {
  return [
    '// Intermediate schema model shard for kitcn contracts.',
    'import type { InferInsertModel, InferSelectModel } from "kitcn/orm";',
    `import type { tables } from ${JSON.stringify(resolvedTablesImport)};`,
    '',
    'type Tables = typeof tables;',
    'declare function materializeModel<T>(): T;',
    '',
    'export const __selectModels = materializeModel<{',
    '  [K in keyof Tables]: InferSelectModel<Tables[K]>;',
    '}>();',
    'export const __insertModels = materializeModel<{',
    '  [K in keyof Tables]: InferInsertModel<Tables[K]>;',
    '}>();',
    '',
    'export type TableName = keyof typeof __selectModels;',
    'export type Select<T extends TableName> = (typeof __selectModels)[T];',
    'export type Insert<T extends TableName> = (typeof __insertModels)[T];',
    '',
  ].join('\n');
}

/** Renders the top-level `<sharedDir>/contracts/api.d.ts` contract barrel. */
export function renderApiBarrelDts(surface: ParsedApiSurface): string {
  const sorted = [...surface.domains].sort((a, b) =>
    compareCodeUnit(a.key, b.key)
  );
  const shardStems = resolveDomainShardStems(sorted);
  const lines: string[] = [
    CONTRACT_HEADER.trimEnd(),
    '// Domain-sharded API contract barrel decoupled from backend modules.',
    'import type { inferApiInputs, inferApiOutputs } from "kitcn/server";',
  ];

  for (const domain of sorted) {
    if (domain.children.length === 0) {
      continue;
    }
    const stem = shardStems.get(domain.key) ?? domain.key;
    lines.push(
      `import type { ${pascalCase(domain.key)}Api } from "./${stem}";`
    );
  }
  if (surface.httpImportTarget !== null) {
    lines.push('import type { HttpApi } from "./http";');
  }

  lines.push('');
  lines.push('export type Api = {');
  for (const domain of sorted) {
    const keyText = formatPropertyKey(domain.key);
    if (domain.children.length === 0) {
      lines.push(`  readonly ${keyText}: {};`);
    } else {
      lines.push(`  readonly ${keyText}: ${pascalCase(domain.key)}Api;`);
    }
  }
  if (surface.httpImportTarget !== null) {
    lines.push('  readonly http: HttpApi;');
  }
  if (surface.httpRoutes.length === 0) {
    lines.push('  readonly _http: {};');
  } else {
    lines.push('  readonly _http: {');
    for (const route of surface.httpRoutes) {
      lines.push(
        `    readonly ${formatPropertyKey(route.key)}: { readonly path: ${JSON.stringify(route.path)}; readonly method: ${JSON.stringify(route.method)} };`
      );
    }
    lines.push('  };');
  }
  lines.push('};');
  lines.push('');
  lines.push('export declare const api: Api;');
  lines.push('export type ApiInputs = inferApiInputs<Api>;');
  lines.push('export type ApiOutputs = inferApiOutputs<Api>;');
  if (surface.tablesImportTarget !== null) {
    lines.push('export type { Insert, Select, TableName } from "./_models";');
  }
  lines.push('');
  return lines.join('\n');
}
