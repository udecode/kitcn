import fs from 'node:fs';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  posix,
  relative,
  resolve,
  sep,
} from 'node:path';
import type { CliConfig } from '../config.js';
import {
  GENERATED_AUTH_SECRET_COMMENT,
  generateAuthSecret,
  serializeEnvValue,
} from '../env.js';
import {
  detectPackageManager,
  formatDependencyInstallCommand,
} from '../package-manager.js';
import { resolveProjectScaffoldContext } from '../project-context.js';
import {
  FUNCTIONS_DIR_IMPORT_PLACEHOLDER,
  PLUGIN_CONFIG_IMPORT_PLACEHOLDER,
  PLUGIN_SCHEMA_IMPORT_PLACEHOLDER,
  PROJECT_CRPC_IMPORT_PLACEHOLDER,
  PROJECT_GET_ENV_IMPORT_PLACEHOLDER,
  PROJECT_SHARED_API_IMPORT_PLACEHOLDER,
} from '../scaffold-placeholders.js';
import type {
  PluginApplyScope,
  PluginDescriptor,
  PluginEnvReminder,
  PluginInstallPlan,
  PluginInstallPlanFile,
  PluginInstallPlanOperation,
  PluginLiveBootstrapTarget,
  PluginLockfile,
  PromptAdapter,
  ResolvedScaffoldRoots,
  ScaffoldTemplate,
  SupportedPlugin,
} from '../types.js';
import { loadDotenv } from '../utils/lazy-deps.js';
import { inspectPluginDependencyInstall } from './dependencies.js';
import {
  normalizeLockfileScaffoldPath,
  normalizePath,
  normalizeRelativePathOrThrow,
  resolveEnvHelperFilePath,
} from './path-utils.js';
import { createPlanFile, resolveRelativeImportPath } from './plan-helpers.js';
import { findDefineSchemaChain, hasCallExpression } from './schema-chain.js';
import {
  assertSchemaFileExists,
  getPluginLockfilePath,
  getSchemaFilePath,
  renderPluginLockfileContent,
} from './state.js';
import type { PluginEnvField, PluginResolvedScaffoldFile } from './types.js';

const CONVEX_MODULE_PATH_RE = /^[a-zA-Z0-9_./]+$/;
const CONVEX_ENTRY_NAME_RE = /^[^.#][^.]*\.[cm]?[jt]sx?$/;
const DEFINE_SCHEMA_CALL_RE = /defineSchema\s*\(([\s\S]*?)\)/m;
export const LOCAL_CONVEX_ENV_TEMPLATE_ID = '__kitcn-local-env__';
export const KITCN_CONFIG_TEMPLATE_ID = '__kitcn-config__';
export const KITCN_ENV_HELPER_TEMPLATE_ID = '__kitcn-env__';
const BASE_ENV_FIELDS: readonly PluginEnvField[] = [
  {
    bootstrap: {
      kind: 'value',
      value: 'development',
    },
    key: 'DEPLOY_ENV',
    schema: "z.string().default('production')",
  },
  {
    bootstrap: {
      kind: 'value',
      value: 'http://localhost:3000',
    },
    key: 'SITE_URL',
    schema: "z.string().default('http://localhost:3000')",
  },
] as const;
const ENV_SCHEMA_RE = /(const\s+\w+\s*=\s*z\.object\(\{\n)([\s\S]*?)(\n\}\);)/m;
const CREATE_ENV_OPTIONS_START_RE = /createEnv\s*\(\s*\{/m;
const READ_OPTIONAL_RUNTIME_ENV_PROPERTY_RE = /\breadOptionalRuntimeEnv\s*:/m;
const READ_OPTIONAL_RUNTIME_ENV_RE =
  /(\s*readOptionalRuntimeEnv\s*:\s*\[)([\s\S]*?)(\]\s*,?)/m;
const LEADING_WHITESPACE_RE = /^\s*/;
const STRING_LITERAL_ARRAY_ENTRY_RE = /^(['"])([^'"]+)\1$/;

const findMatchingObjectBraceIndex = (source: string, openIndex: number) => {
  let depth = 0;
  let quote: '"' | "'" | '`' | undefined;
  let escaped = false;
  let lineComment = false;
  let blockComment = false;

  for (let index = openIndex; index < source.length; index++) {
    const char = source[index];
    const nextChar = source[index + 1];

    if (lineComment) {
      if (char === '\n' || char === '\r') {
        lineComment = false;
      }
      continue;
    }

    if (blockComment) {
      if (char === '*' && nextChar === '/') {
        blockComment = false;
        index++;
      }
      continue;
    }

    if (quote) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (char === '\\') {
        escaped = true;
        continue;
      }
      if (char === quote) {
        quote = undefined;
      }
      continue;
    }

    if (char === '/' && nextChar === '/') {
      lineComment = true;
      index++;
      continue;
    }

    if (char === '/' && nextChar === '*') {
      blockComment = true;
      index++;
      continue;
    }

    if (char === '"' || char === "'" || char === '`') {
      quote = char;
      continue;
    }

    if (char === '{') {
      depth++;
      continue;
    }

    if (char === '}') {
      depth--;
      if (depth === 0) {
        return index;
      }
    }
  }

  return -1;
};

export const resolveEnvBootstrapPlanFileDetails = (templateId: string) => {
  if (templateId === KITCN_CONFIG_TEMPLATE_ID) {
    return {
      createReason: 'Create kitcn config.',
      kind: 'config' as const,
      skipReason: 'kitcn config is already bootstrapped.',
      updateReason: 'Update kitcn config.',
    };
  }

  if (templateId === LOCAL_CONVEX_ENV_TEMPLATE_ID) {
    return {
      createReason: 'Create local Convex env scaffold.',
      kind: 'env' as const,
      skipReason: 'Local Convex env scaffold is already bootstrapped.',
      updateReason: 'Update local Convex env scaffold.',
    };
  }

  return {
    createReason: 'Create typed env helper.',
    kind: 'env' as const,
    skipReason: 'Typed env helper is already bootstrapped.',
    updateReason: 'Update typed env helper.',
  };
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const resolveDefaultEnvHelperPath = (
  config: CliConfig,
  functionsDir: string
) => {
  const lib = normalizeRelativePathOrThrow(config.paths.lib, 'paths.lib');
  const insideFunctions = (resolve(lib) + sep).startsWith(
    resolve(functionsDir) + sep
  );
  return posix.join(
    lib,
    insideFunctions && config.backend !== 'concave' ? 'getEnv.ts' : 'get-env.ts'
  );
};

const resolveConfigWritePath = (configPathArg?: string): string =>
  resolve(process.cwd(), configPathArg ?? 'kitcn.json');

export function validateConvexEnvHelperPath(
  functionsDir: string,
  envPath: string
) {
  const helper = resolveEnvHelperFilePath(envPath);
  const root = resolve(functionsDir);
  let modulePath = normalizePath(relative(root, helper));
  if (
    !modulePath ||
    isAbsolute(modulePath) ||
    modulePath.startsWith('../') ||
    CONVEX_MODULE_PATH_RE.test(modulePath)
  )
    return;

  for (let dir = dirname(helper); dir !== root; dir = dirname(dir)) {
    if (
      fs
        .statSync(join(dir, 'convex.config.ts'), { throwIfNoEntry: false })
        ?.isFile()
    ) {
      modulePath = normalizePath(relative(dir, helper));
      break;
    }
  }
  if (
    !modulePath.startsWith('_generated/') &&
    !modulePath.includes(' ') &&
    CONVEX_ENTRY_NAME_RE.test(basename(modulePath)) &&
    !CONVEX_MODULE_PATH_RE.test(modulePath)
  ) {
    throw new Error(
      `Convex cannot load the env helper at ${envPath}. Move the helper outside ${relative(process.cwd(), functionsDir)}/ or rename its module path using letters, digits, underscores, and periods. Update paths.env in the kitcn config and any imports.`
    );
  }
}

const resolveLocalConvexEnvFilePath = (config: CliConfig) =>
  resolve(
    process.cwd(),
    normalizeRelativePathOrThrow(config.paths.lib, 'paths.lib'),
    '..',
    '.env'
  );

const resolveBootstrapEnvFields = (envFields: readonly PluginEnvField[]) => {
  const fields = [...BASE_ENV_FIELDS];
  for (const field of envFields) {
    if (!fields.some((existing) => existing.key === field.key)) {
      fields.push(field);
    }
  }
  return fields;
};

const resolveReadOptionalRuntimeEnvKeys = (fields: readonly PluginEnvField[]) =>
  fields
    .filter((field) => field.readOptionalRuntimeEnv)
    .map((field) => field.key);

const renderReadOptionalRuntimeEnvOption = (keys: readonly string[]) => {
  if (keys.length === 0) {
    return '';
  }
  const keyLines = keys.map((key) => `    '${key}',`).join('\n');
  return `  readOptionalRuntimeEnv: [\n${keyLines}\n  ],\n`;
};

const parseReadOptionalRuntimeEnvKeys = (
  existingOptionsBody: string,
  existingMatch: RegExpMatchArray
) => {
  if (existingMatch.index === undefined) {
    return [];
  }

  const matchEnd = existingMatch.index + existingMatch[0].length;
  const hasPropertySeparator = existingMatch[3].includes(',');
  if (!hasPropertySeparator && existingOptionsBody.slice(matchEnd).trim()) {
    throw new Error(
      'Expected env helper `readOptionalRuntimeEnv` to be an inline array of string literals before adding keys.'
    );
  }

  const rawEntries = existingMatch[2].trim();
  if (!rawEntries) {
    return [];
  }

  const keys: string[] = [];
  const entries = rawEntries.split(',');
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index].trim();
    if (!entry && index === entries.length - 1) {
      continue;
    }

    const stringLiteralMatch = entry.match(STRING_LITERAL_ARRAY_ENTRY_RE);
    if (!stringLiteralMatch) {
      throw new Error(
        'Expected env helper `readOptionalRuntimeEnv` to be an inline array of string literals before adding keys.'
      );
    }
    keys.push(stringLiteralMatch[2]);
  }

  return keys;
};

const upsertReadOptionalRuntimeEnvOption = (
  source: string,
  keys: readonly string[]
) => {
  if (keys.length === 0) {
    return source;
  }

  const createEnvMatch = source.match(CREATE_ENV_OPTIONS_START_RE);
  if (!createEnvMatch || createEnvMatch.index === undefined) {
    throw new Error(
      'Expected env helper to call `createEnv({ ... })` before adding `readOptionalRuntimeEnv`.'
    );
  }

  const insertIndex =
    createEnvMatch.index + createEnvMatch[0].lastIndexOf('{') + 1;
  const openBraceIndex = insertIndex - 1;
  const closingBraceIndex = findMatchingObjectBraceIndex(
    source,
    openBraceIndex
  );

  if (closingBraceIndex === -1) {
    throw new Error(
      'Expected env helper `createEnv` options object to close before adding `readOptionalRuntimeEnv`.'
    );
  }

  const existingOptionsBody = source.slice(insertIndex, closingBraceIndex);
  const existingMatch = existingOptionsBody.match(READ_OPTIONAL_RUNTIME_ENV_RE);
  if (
    !existingMatch &&
    READ_OPTIONAL_RUNTIME_ENV_PROPERTY_RE.test(existingOptionsBody)
  ) {
    throw new Error(
      'Expected env helper `readOptionalRuntimeEnv` to be an inline array before adding keys.'
    );
  }

  const existingKeys = existingMatch
    ? parseReadOptionalRuntimeEnvKeys(existingOptionsBody, existingMatch)
    : [];
  const nextKeys = [...new Set([...existingKeys, ...keys])];
  const option = renderReadOptionalRuntimeEnvOption(nextKeys);

  if (existingMatch && existingMatch.index !== undefined) {
    const leadingWhitespace =
      existingMatch[1].match(LEADING_WHITESPACE_RE)?.[0] ?? '';
    const replacement = `${leadingWhitespace}${option.trimStart().trimEnd()}`;
    const existingOptionStart = insertIndex + existingMatch.index;
    return `${source.slice(0, existingOptionStart)}${replacement}${source.slice(existingOptionStart + existingMatch[0].length)}`;
  }

  const before = source.slice(0, insertIndex);
  const after = source.slice(insertIndex);

  if (after.startsWith('\n')) {
    return `${before}\n${option}${after.slice(1)}`;
  }

  const body = source.slice(insertIndex, closingBraceIndex).trim();
  const bodyLine =
    body.length === 0 ? '' : `  ${body}${body.endsWith(',') ? '' : ','}\n`;

  return `${before}\n${option}${bodyLine}${source.slice(closingBraceIndex)}`;
};

export const renderEnvHelperContent = (
  envFields: readonly PluginEnvField[],
  existingContent?: string
): string => {
  const fields = resolveBootstrapEnvFields(envFields);
  const readOptionalRuntimeEnvKeys = resolveReadOptionalRuntimeEnvKeys(fields);

  if (!existingContent) {
    const fieldLines = fields
      .map((field) => `  ${field.key}: ${field.schema},`)
      .join('\n');
    const readOptionalRuntimeEnvOption = renderReadOptionalRuntimeEnvOption(
      readOptionalRuntimeEnvKeys
    );
    return `import { createEnv } from 'kitcn/server';\nimport * as z from 'zod';\n\nconst envSchema = z.object({\n${fieldLines}\n});\n\nexport const getEnv = createEnv({\n${readOptionalRuntimeEnvOption}  schema: envSchema,\n});\n`;
  }

  const match = existingContent.match(ENV_SCHEMA_RE);
  if (!match) {
    throw new Error(
      'Expected env helper to define `const envSchema = z.object({ ... });`.'
    );
  }

  const existingBody = match[2];
  const missingFieldLines = fields
    .filter((field) => {
      const fieldPattern = new RegExp(`(^|\\n)\\s*${field.key}\\s*:`, 'm');
      return !fieldPattern.test(existingBody);
    })
    .map((field) => `  ${field.key}: ${field.schema},`);

  if (missingFieldLines.length === 0) {
    return upsertReadOptionalRuntimeEnvOption(
      existingContent,
      readOptionalRuntimeEnvKeys
    );
  }

  const nextBody = `${existingBody}${existingBody.endsWith('\n') ? '' : '\n'}${missingFieldLines.join('\n')}`;
  return upsertReadOptionalRuntimeEnvOption(
    existingContent.replace(ENV_SCHEMA_RE, `${match[1]}${nextBody}${match[3]}`),
    readOptionalRuntimeEnvKeys
  );
};

export const renderLocalConvexEnvContent = (
  envFields: readonly PluginEnvField[],
  existingContent?: string
): string | undefined => {
  const fields = resolveBootstrapEnvFields(envFields).filter(
    (field) => field.bootstrap !== undefined
  );
  if (fields.length === 0) {
    return existingContent;
  }

  const existingVars = existingContent
    ? loadDotenv().parse(existingContent)
    : {};
  const needsBootstrap = fields.some((field) => {
    const existingValue = existingVars[field.key];
    return typeof existingValue !== 'string' || existingValue.length === 0;
  });

  if (!needsBootstrap) {
    return existingContent;
  }

  const lines: string[] = [];
  const writtenKeys = new Set<string>();

  for (const field of fields) {
    const existingValue = existingVars[field.key];
    if (typeof existingValue === 'string' && existingValue.length > 0) {
      lines.push(`${field.key}=${serializeEnvValue(existingValue)}`);
      writtenKeys.add(field.key);
      continue;
    }

    if (field.bootstrap?.kind === 'generated-secret') {
      lines.push(GENERATED_AUTH_SECRET_COMMENT);
      lines.push(`${field.key}=${serializeEnvValue(generateAuthSecret())}`);
      writtenKeys.add(field.key);
      continue;
    }

    if (field.bootstrap?.kind === 'value') {
      lines.push(`${field.key}=${serializeEnvValue(field.bootstrap.value)}`);
      writtenKeys.add(field.key);
    }
  }

  for (const [key, value] of Object.entries(existingVars)) {
    if (writtenKeys.has(key)) {
      continue;
    }
    lines.push(`${key}=${serializeEnvValue(value)}`);
  }

  return `${lines.join('\n')}\n`;
};

const renderConfigWithEnvPath = (
  configPath: string,
  config: CliConfig,
  envPath: string
): string => {
  const existingRaw = fs.existsSync(configPath)
    ? JSON.parse(fs.readFileSync(configPath, 'utf8'))
    : {};
  if (!isPlainObject(existingRaw)) {
    throw new Error(`Invalid config file ${configPath}: expected object.`);
  }

  const nextRoot = { ...existingRaw } as Record<string, unknown>;
  const nextPaths = isPlainObject(nextRoot.paths)
    ? { ...(nextRoot.paths as Record<string, unknown>) }
    : {};

  nextPaths.lib = config.paths.lib;
  nextPaths.shared = config.paths.shared;
  nextPaths.env = envPath;

  nextRoot.paths = nextPaths;
  if (config.backend !== 'convex' || 'backend' in nextRoot) {
    nextRoot.backend = config.backend;
  }

  return `${JSON.stringify(nextRoot, null, 2)}\n`;
};

export const buildEnvBootstrapFiles = (
  functionsDir: string,
  config: CliConfig,
  configPathArg: string | undefined,
  envFields: readonly PluginEnvField[]
): {
  config: CliConfig;
  files: PluginResolvedScaffoldFile[];
} => {
  const envPath =
    config.paths.env ?? resolveDefaultEnvHelperPath(config, functionsDir);
  const nextConfig = config.paths.env
    ? config
    : {
        ...config,
        paths: {
          ...config.paths,
          env: envPath,
        },
      };

  const envFilePath = resolveEnvHelperFilePath(envPath);
  const envFileContent = renderEnvHelperContent(
    envFields,
    fs.existsSync(envFilePath)
      ? fs.readFileSync(envFilePath, 'utf8')
      : undefined
  );
  const localConvexEnvFilePath = resolveLocalConvexEnvFilePath(nextConfig);
  const localConvexEnvContent = renderLocalConvexEnvContent(
    envFields,
    fs.existsSync(localConvexEnvFilePath)
      ? fs.readFileSync(localConvexEnvFilePath, 'utf8')
      : undefined
  );

  const files: PluginResolvedScaffoldFile[] = [
    {
      templateId: KITCN_ENV_HELPER_TEMPLATE_ID,
      filePath: envFilePath,
      lockfilePath: normalizePath(relative(process.cwd(), envFilePath)),
      content: envFileContent,
    },
  ];

  if (localConvexEnvContent) {
    files.push({
      templateId: LOCAL_CONVEX_ENV_TEMPLATE_ID,
      filePath: localConvexEnvFilePath,
      lockfilePath: normalizePath(
        relative(process.cwd(), localConvexEnvFilePath)
      ),
      content: localConvexEnvContent,
    });
  }

  if (!config.paths.env) {
    const configFilePath = resolveConfigWritePath(configPathArg);
    files.unshift({
      templateId: KITCN_CONFIG_TEMPLATE_ID,
      filePath: configFilePath,
      lockfilePath: normalizePath(relative(process.cwd(), configFilePath)),
      content: renderConfigWithEnvPath(configFilePath, nextConfig, envPath),
    });
  }

  return {
    config: nextConfig,
    files,
  };
};

const resolvePluginEnvReminders = (
  functionsDir: string,
  envFields: readonly PluginEnvField[]
): PluginEnvReminder[] => {
  const envPath = normalizePath(
    relative(process.cwd(), join(functionsDir, '.env'))
  );
  return envFields.flatMap((field) =>
    field.reminder
      ? [
          {
            key: field.key,
            path: envPath,
            message: field.reminder.message,
          } satisfies PluginEnvReminder,
        ]
      : []
  );
};

export const resolvePluginScaffoldRoots = (
  functionsDir: string,
  descriptor: PluginDescriptor,
  config: CliConfig,
  preset = descriptor.defaultPreset
): ResolvedScaffoldRoots => {
  const libDir = normalizeRelativePathOrThrow(config.paths.lib, 'paths.lib');
  const libRoot = resolve(process.cwd(), libDir);
  const projectContext = resolveProjectScaffoldContext({
    allowMissing: true,
    allowUnsupported: true,
  });
  const defaultRoots: ResolvedScaffoldRoots = {
    functionsRootDir: join(functionsDir, 'plugins'),
    libRootDir: join(libRoot, 'plugins', descriptor.key),
    appRootDir:
      projectContext?.mode === 'next-app'
        ? resolve(process.cwd(), projectContext.appDir)
        : null,
    clientLibRootDir: projectContext
      ? resolve(process.cwd(), projectContext.libDir)
      : null,
    crpcFilePath: join(libRoot, 'crpc.ts'),
    sharedApiFilePath: resolve(process.cwd(), config.paths.shared, 'api.ts'),
    envFilePath: resolveEnvHelperFilePath(
      config.paths.env ?? resolveDefaultEnvHelperPath(config, functionsDir)
    ),
    projectContext,
  };

  return {
    ...defaultRoots,
    ...descriptor.integration?.resolveScaffoldRoots?.({
      config,
      functionsDir,
      preset,
      roots: defaultRoots,
    }),
  };
};

const resolveFunctionsDirImportPrefix = (
  filePath: string,
  functionsDir: string
): string => {
  const relativePath = normalizePath(relative(dirname(filePath), functionsDir));
  if (relativePath.length === 0 || relativePath === '.') {
    return '.';
  }
  return relativePath.startsWith('.') ? relativePath : `./${relativePath}`;
};

const resolvePluginConfigImportPrefix = (
  filePath: string,
  libPluginRootDir: string
): string =>
  resolveRelativeImportPath(filePath, join(libPluginRootDir, 'plugin.ts'));

const resolvePluginSchemaImportPrefix = (
  filePath: string,
  libPluginRootDir: string
): string =>
  resolveRelativeImportPath(filePath, join(libPluginRootDir, 'schema.ts'));

const resolveProjectCrpcImportPrefix = (
  filePath: string,
  projectCrpcFilePath: string
): string => resolveRelativeImportPath(filePath, projectCrpcFilePath);

const resolveProjectSharedApiImportPrefix = (
  filePath: string,
  projectSharedApiFilePath: string
): string => resolveRelativeImportPath(filePath, projectSharedApiFilePath);

const resolveProjectGetEnvImportPrefix = (
  filePath: string,
  getEnvFilePath: string
): string => resolveRelativeImportPath(filePath, getEnvFilePath);

const resolvePluginScaffoldFiles = (
  templates: readonly ScaffoldTemplate[],
  roots: ResolvedScaffoldRoots,
  functionsDir: string,
  existingTemplatePathMap: Record<string, string> | undefined,
  descriptor: PluginDescriptor,
  preset: string
): PluginResolvedScaffoldFile[] =>
  templates.map((template) => {
    let rootDir: string;
    if (template.target === 'lib') {
      rootDir = roots.libRootDir;
    } else if (template.target === 'functions') {
      rootDir = roots.functionsRootDir;
    } else if (template.target === 'app') {
      if (!roots.appRootDir) {
        throw new Error(
          `${descriptor.label} scaffolding requires a supported app baseline. Run \`kitcn init --yes\` in a supported app, or bootstrap one with \`kitcn init -t <next|expo|start|vite>\` first.`
        );
      }
      rootDir = roots.appRootDir;
    } else {
      if (!roots.clientLibRootDir) {
        throw new Error(
          `${descriptor.label} scaffolding requires a supported app baseline. Run \`kitcn init --yes\` in a supported app, or bootstrap one with \`kitcn init -t <next|expo|start|vite>\` first.`
        );
      }
      rootDir = roots.clientLibRootDir;
    }
    const mappedLockfilePath = existingTemplatePathMap?.[template.id];
    const resolvedLockfilePath =
      normalizeLockfileScaffoldPath(mappedLockfilePath);
    const lockfilePath =
      resolvedLockfilePath ??
      normalizePath(relative(process.cwd(), join(rootDir, template.path)));
    const filePath = resolve(process.cwd(), lockfilePath);
    const getEnvImportPath = resolveProjectGetEnvImportPrefix(
      filePath,
      roots.envFilePath
    );
    const content = template.content
      .replaceAll(
        FUNCTIONS_DIR_IMPORT_PLACEHOLDER,
        resolveFunctionsDirImportPrefix(filePath, functionsDir)
      )
      .replaceAll(
        PROJECT_CRPC_IMPORT_PLACEHOLDER,
        resolveProjectCrpcImportPrefix(filePath, roots.crpcFilePath)
      )
      .replaceAll(
        PROJECT_SHARED_API_IMPORT_PLACEHOLDER,
        resolveProjectSharedApiImportPrefix(filePath, roots.sharedApiFilePath)
      )
      .replaceAll(
        PROJECT_GET_ENV_IMPORT_PLACEHOLDER,
        `import { getEnv } from '${getEnvImportPath}';`
      )
      .replaceAll(
        PLUGIN_CONFIG_IMPORT_PLACEHOLDER,
        resolvePluginConfigImportPrefix(filePath, roots.libRootDir)
      )
      .replaceAll(
        PLUGIN_SCHEMA_IMPORT_PLACEHOLDER,
        resolvePluginSchemaImportPrefix(filePath, roots.libRootDir)
      );

    const allowProcessEnv = descriptor.key === 'auth' && preset === 'convex';
    if (
      !allowProcessEnv &&
      (template.target === 'functions' || template.target === 'lib') &&
      content.includes('process.env')
    ) {
      throw new Error(
        `Scaffold template "${descriptor.key}/${template.id}" contains process.env. Use getEnv() instead.`
      );
    }

    return {
      templateId: template.id,
      filePath,
      lockfilePath,
      content,
    };
  });

const getPlannedFileContent = (
  files: readonly PluginInstallPlanFile[] | undefined,
  absolutePath: string
): string | undefined => {
  const normalizedPath = normalizePath(relative(process.cwd(), absolutePath));
  return files?.find((file) => file.path === normalizedPath)?.content;
};

const findSchemaExtensionInsertIndex = (source: string) => {
  const chain = findDefineSchemaChain(source);
  if (!chain) {
    return { closeParenIndex: -1, hasExtend: false, insertIndex: -1 };
  }

  const firstCall = chain.calls[0];
  if (!firstCall) {
    return {
      closeParenIndex: -1,
      hasExtend: false,
      insertIndex: chain.defineSchemaEnd,
    };
  }

  if (firstCall.name === 'extend') {
    return {
      closeParenIndex: firstCall.closeParenIndex,
      hasExtend: true,
      insertIndex: firstCall.closeParenIndex,
    };
  }

  return {
    closeParenIndex: -1,
    hasExtend: false,
    insertIndex: firstCall.dotIndex,
  };
};

export const buildSchemaRegistrationPlanFile = (
  functionsDir: string,
  descriptor: PluginDescriptor,
  roots: ResolvedScaffoldRoots,
  bootstrapFiles?: readonly PluginInstallPlanFile[]
): PluginInstallPlanFile => {
  const schemaPath = getSchemaFilePath(functionsDir);
  const bootstrappedSchemaSource = getPlannedFileContent(
    bootstrapFiles,
    schemaPath
  );
  if (!fs.existsSync(schemaPath) && !bootstrappedSchemaSource) {
    assertSchemaFileExists(functionsDir);
  }
  const schemaRegistration = descriptor.schemaRegistration;
  const pluginFactory = schemaRegistration.importName;
  const registrationRoot =
    schemaRegistration.target === 'lib'
      ? roots.libRootDir
      : roots.functionsRootDir;
  const pluginImportPath = resolveRelativeImportPath(
    schemaPath,
    join(registrationRoot, schemaRegistration.path)
  );

  let source = bootstrappedSchemaSource ?? fs.readFileSync(schemaPath, 'utf8');
  if (!hasCallExpression(source, pluginFactory)) {
    const importRegex = new RegExp(
      `import\\s+\\{[^}]*\\b${pluginFactory}\\b[^}]*\\}\\s+from\\s+['"]${pluginImportPath}['"];?`
    );
    if (!importRegex.test(source)) {
      source = `import { ${pluginFactory} } from '${pluginImportPath}';\n${source}`;
    }

    const extensionTarget = findSchemaExtensionInsertIndex(source);
    if (extensionTarget.hasExtend && extensionTarget.closeParenIndex >= 0) {
      source = `${source.slice(0, extensionTarget.closeParenIndex)}, ${pluginFactory}()${source.slice(extensionTarget.closeParenIndex)}`;
    } else if (extensionTarget.insertIndex >= 0) {
      source = `${source.slice(0, extensionTarget.insertIndex)}.extend(${pluginFactory}())${source.slice(extensionTarget.insertIndex)}`;
    } else if (DEFINE_SCHEMA_CALL_RE.test(source)) {
      source = source.replace(
        DEFINE_SCHEMA_CALL_RE,
        (match: string) => `${match}.extend(${pluginFactory}())`
      );
    }
  }

  return createPlanFile({
    kind: 'schema',
    filePath: schemaPath,
    content: source,
    createReason: 'Create schema.ts with plugin registration.',
    updateReason: `Register ${descriptor.key} in schema.ts.`,
    skipReason: `${descriptor.key} is already registered in schema.ts.`,
  });
};

const createLockfilePlanFile = (
  functionsDir: string,
  lockfile: PluginLockfile
): PluginInstallPlanFile =>
  createPlanFile({
    kind: 'lockfile',
    filePath: getPluginLockfilePath(functionsDir),
    content: renderPluginLockfileContent(lockfile),
    createReason: 'Create plugin lockfile.',
    updateReason: 'Update plugin lockfile.',
    skipReason: 'Plugin lockfile is already up to date.',
  });

export const buildPluginInstallPlan = async (params: {
  applyScope?: PluginApplyScope;
  descriptor: PluginDescriptor;
  selectedPlugin: SupportedPlugin;
  preset: string;
  selectionSource: PluginInstallPlan['selectionSource'];
  presetTemplateIds: string[];
  selectedTemplateIds: string[];
  selectedTemplates: readonly ScaffoldTemplate[];
  config: CliConfig;
  configPathArg?: string;
  functionsDir: string;
  lockfile: PluginLockfile;
  existingTemplatePathMap: Record<string, string>;
  noCodegen: boolean;
  overwrite: boolean;
  preview: boolean;
  promptAdapter: PromptAdapter;
  yes: boolean;
  includeEnvBootstrap?: boolean;
  bootstrapFiles?: readonly PluginInstallPlanFile[];
  bootstrapOperations?: readonly PluginInstallPlanOperation[];
  liveBootstrapTarget?: PluginLiveBootstrapTarget;
}): Promise<PluginInstallPlan> => {
  const rawConvexAuthPreset =
    params.selectedPlugin === 'auth' && params.preset === 'convex';
  const hasBootstrappedSchema = (params.bootstrapFiles ?? []).some(
    (file) =>
      file.path ===
      normalizePath(
        relative(process.cwd(), getSchemaFilePath(params.functionsDir))
      )
  );
  if (!hasBootstrappedSchema) {
    assertSchemaFileExists(params.functionsDir);
  }
  const envBootstrap =
    params.includeEnvBootstrap === false
      ? {
          config: params.config,
          files: [],
        }
      : buildEnvBootstrapFiles(
          params.functionsDir,
          params.config,
          params.configPathArg,
          params.descriptor.envFields ?? []
        );
  const effectiveConfig = envBootstrap.config;
  const roots = resolvePluginScaffoldRoots(
    params.functionsDir,
    params.descriptor,
    effectiveConfig,
    params.preset
  );
  const effectiveTemplates =
    params.descriptor.integration?.resolveTemplates?.({
      config: effectiveConfig,
      functionsDir: params.functionsDir,
      preset: params.preset,
      roots,
      templates: params.selectedTemplates,
    }) ?? params.selectedTemplates;
  const scaffoldFiles = resolvePluginScaffoldFiles(
    effectiveTemplates,
    roots,
    params.functionsDir,
    params.existingTemplatePathMap,
    params.descriptor,
    params.preset
  );
  const reconciledScaffoldFiles =
    (await params.descriptor.integration?.reconcileScaffoldFiles?.({
      config: effectiveConfig,
      functionsDir: params.functionsDir,
      preset: params.preset,
      roots,
      scaffoldFiles,
    })) ?? scaffoldFiles;
  const dependency = await inspectPluginDependencyInstall({
    descriptor: params.descriptor,
  });
  const dependencyPackageSpec =
    dependency.packageSpec ?? dependency.packageName;
  const dependencyHints = [
    ...new Set(
      effectiveTemplates.flatMap((template) => template.dependencyHints)
    ),
  ];
  const dependencyInstallTargetDir = dependency.packageJsonPath
    ? dirname(dependency.packageJsonPath)
    : process.cwd();
  const dependencyPackageManager = detectPackageManager(
    dependencyInstallTargetDir
  );
  const dependencyHintCommand =
    dependencyHints.length > 0
      ? formatDependencyInstallCommand(
          dependencyPackageManager,
          dependencyHints
        )
      : undefined;
  const envReminders = rawConvexAuthPreset
    ? []
    : resolvePluginEnvReminders(
        params.functionsDir,
        params.descriptor.envFields ?? []
      );
  const nextSteps = dependencyHintCommand
    ? [`Install scaffold dependencies: ${dependencyHintCommand}`]
    : [];
  const codegenCommand = rawConvexAuthPreset
    ? 'kitcn codegen --scope auth'
    : 'kitcn codegen';
  const liveBootstrap =
    params.liveBootstrapTarget &&
    params.descriptor.liveBootstrap?.mode === params.liveBootstrapTarget &&
    (params.descriptor.liveBootstrap.presets === undefined ||
      params.descriptor.liveBootstrap.presets.includes(params.preset))
      ? params.descriptor.liveBootstrap
      : null;

  const pluginScaffoldPaths = {
    ...params.existingTemplatePathMap,
    ...Object.fromEntries(
      reconciledScaffoldFiles.map((file) => [
        file.templateId,
        file.lockfilePath,
      ])
    ),
  };
  const nextPluginEntry =
    Object.keys(pluginScaffoldPaths).length > 0
      ? {
          package: params.descriptor.packageName,
          files: pluginScaffoldPaths,
        }
      : {
          package: params.descriptor.packageName,
        };
  const integrationFiles =
    (await params.descriptor.integration?.buildPlanFiles?.({
      config: effectiveConfig,
      functionsDir: params.functionsDir,
      applyScope: params.applyScope,
      lockfile: params.lockfile,
      overwrite: params.overwrite,
      preset: params.preset,
      preview: params.preview,
      promptAdapter: params.promptAdapter,
      roots,
      yes: params.yes,
    })) ?? [];
  const schemaRegistrationFile =
    (await params.descriptor.integration?.buildSchemaRegistrationPlanFile?.({
      config: effectiveConfig,
      functionsDir: params.functionsDir,
      applyScope: params.applyScope,
      lockfile: params.lockfile,
      overwrite: params.overwrite,
      preset: params.preset,
      preview: params.preview,
      promptAdapter: params.promptAdapter,
      roots,
      yes: params.yes,
    })) ??
    buildSchemaRegistrationPlanFile(
      params.functionsDir,
      params.descriptor,
      roots,
      params.bootstrapFiles
    );
  const nextLockfile: PluginLockfile = {
    plugins: {
      ...params.lockfile.plugins,
      [params.selectedPlugin]: {
        ...nextPluginEntry,
        ...(schemaRegistrationFile.schemaOwnershipLock
          ? { schema: schemaRegistrationFile.schemaOwnershipLock }
          : {}),
      },
    },
  };

  const fileMap = new Map<string, PluginInstallPlanFile>();
  for (const file of [
    ...(params.bootstrapFiles ?? []),
    ...envBootstrap.files.map((file) => {
      const details = resolveEnvBootstrapPlanFileDetails(file.templateId);
      return createPlanFile({
        kind: details.kind,
        templateId: file.templateId,
        filePath: file.filePath,
        content: file.content,
        managedBaselineContent:
          file.templateId === KITCN_ENV_HELPER_TEMPLATE_ID
            ? renderEnvHelperContent([], undefined)
            : file.templateId === LOCAL_CONVEX_ENV_TEMPLATE_ID
              ? renderLocalConvexEnvContent([], undefined)
              : undefined,
        createReason: details.createReason,
        updateReason: details.updateReason,
        skipReason: details.skipReason,
      });
    }),
    ...integrationFiles,
    ...reconciledScaffoldFiles.map((file) =>
      createPlanFile({
        kind: 'scaffold',
        templateId: file.templateId,
        filePath: file.filePath,
        content: file.content,
        requiresExplicitOverwrite: file.requiresExplicitOverwrite,
        createReason: 'Create scaffold file.',
        updateReason: 'Update scaffold file.',
        skipReason: 'Scaffold file is already up to date.',
      })
    ),
    schemaRegistrationFile,
    createLockfilePlanFile(params.functionsDir, nextLockfile),
  ]) {
    fileMap.set(file.path, file);
  }
  const files: PluginInstallPlanFile[] = [...fileMap.values()].sort((a, b) =>
    a.path.localeCompare(b.path)
  );

  const operations: PluginInstallPlanOperation[] = [
    ...(params.bootstrapOperations ?? []),
    {
      kind: 'dependency_install',
      status: dependency.skipped ? 'skipped' : 'pending',
      reason:
        dependency.reason === 'already_present'
          ? 'Dependency already installed.'
          : dependency.reason === 'missing_package_json'
            ? 'No package.json found for dependency installation.'
            : `Install ${dependency.packageSpec ?? dependency.packageName}.`,
      path: dependency.packageJsonPath
        ? normalizePath(relative(process.cwd(), dependency.packageJsonPath))
        : undefined,
      packageName: dependencyPackageSpec,
      command:
        dependencyPackageSpec &&
        dependency.packageJsonPath &&
        !dependency.skipped
          ? formatDependencyInstallCommand(dependencyPackageManager, [
              dependencyPackageSpec,
            ])
          : undefined,
    },
    {
      kind: 'codegen',
      status: params.noCodegen ? 'skipped' : 'pending',
      reason: params.noCodegen
        ? 'Codegen disabled by flag.'
        : 'Run codegen after scaffold changes.',
      command: params.noCodegen ? undefined : codegenCommand,
    },
    ...(liveBootstrap
      ? [
          {
            kind: 'live_bootstrap' as const,
            status: params.noCodegen
              ? ('skipped' as const)
              : ('pending' as const),
            reason: params.noCodegen
              ? 'Local bootstrap skipped because codegen is disabled by flag.'
              : 'Run local bootstrap after scaffold changes.',
            command: params.noCodegen ? undefined : 'kitcn dev --bootstrap',
          },
        ]
      : []),
    ...effectiveConfig.hooks.postAdd.map((script) => ({
      kind: 'post_add_hook' as const,
      status: 'pending' as const,
      reason: 'Run configured post-add hook.',
      command: script,
    })),
    ...envReminders.map((reminder) => ({
      kind: 'env_reminder' as const,
      status: 'pending' as const,
      reason: 'Set required plugin environment variable.',
      path: reminder.path,
      key: reminder.key,
      message: reminder.message,
    })),
  ];

  return {
    plugin: params.selectedPlugin,
    preset: params.preset,
    applyScope: params.applyScope,
    selectionSource: params.selectionSource,
    presetTemplateIds: params.presetTemplateIds,
    selectedTemplateIds: params.selectedTemplateIds,
    files,
    operations,
    dependencyHints,
    envReminders,
    docs: params.descriptor.docs,
    nextSteps,
    dependency,
  };
};

export const serializePluginInstallPlan = (plan: PluginInstallPlan) => ({
  ...plan,
  dependency: {
    packageName: plan.dependency.packageName,
    packageSpec: plan.dependency.packageSpec,
    packageJsonPath: plan.dependency.packageJsonPath
      ? normalizePath(relative(process.cwd(), plan.dependency.packageJsonPath))
      : undefined,
    installed: plan.dependency.installed,
    skipped: plan.dependency.skipped,
    reason: plan.dependency.reason,
  },
});
