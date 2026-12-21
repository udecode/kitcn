import path from 'node:path';

/**
 * Exact set of declaration-emit-only TypeScript error codes tolerated strictly
 * on transitive backend files (`<functionsDir>/**`, `<libDir>/**`) whose own
 * `.d.ts` outputs are discarded.
 */
export const BACKEND_DECLARATION_EMIT_CODES: ReadonlySet<string> = new Set([
  'TS2527',
  'TS2742',
  'TS2883',
  'TS4023',
  'TS4058',
  'TS4082',
  'TS4094',
  'TS7056',
]);

export type CompilerDiagnostic = {
  readonly code: string | null;
  readonly column: number | null;
  readonly file: string | null;
  readonly line: number | null;
  readonly message: string;
  readonly raw: string;
  readonly severity: 'error' | 'warning' | 'message';
};

export type CompilerClassification = {
  readonly allowlistedBackendCount: number;
  readonly blocking: readonly CompilerDiagnostic[];
  readonly ok: boolean;
  readonly summary: string;
};

const FILE_DIAG_RE =
  /^([^(\r\n][^(\r\n]*)\((\d+),(\d+)\):\s+(error|warning|message)\s+(TS\d+):\s*(.*)$/;
const GLOBAL_DIAG_RE = /^(error|warning|message)\s+(TS\d+):\s*(.*)$/;
const SUMMARY_LINE_RE = /^Found \d+ errors?(?: in .*)?\.$/;
const LEADING_WHITESPACE_RE = /^\s/;

/** Parses `--pretty false` output from `tsc` or `tsgo` into structured records. */
export function parseCompilerDiagnostics(output: string): CompilerDiagnostic[] {
  const diagnostics: CompilerDiagnostic[] = [];
  const normalized = output.replaceAll('\r\n', '\n');
  let current: {
    code: string | null;
    column: number | null;
    file: string | null;
    line: number | null;
    message: string;
    rawLines: string[];
    severity: 'error' | 'warning' | 'message';
  } | null = null;

  const flush = () => {
    if (current === null) {
      return;
    }
    diagnostics.push({
      file: current.file,
      line: current.line,
      column: current.column,
      severity: current.severity,
      code: current.code,
      message: current.message,
      raw: current.rawLines.join('\n'),
    });
    current = null;
  };

  for (const rawLine of normalized.split('\n')) {
    if (rawLine.length === 0) {
      flush();
      continue;
    }
    if (SUMMARY_LINE_RE.test(rawLine.trim())) {
      flush();
      continue;
    }

    const fileMatch = FILE_DIAG_RE.exec(rawLine);
    if (fileMatch !== null) {
      flush();
      const sev = fileMatch[4];
      current = {
        file: fileMatch[1] ?? null,
        line: Number.parseInt(fileMatch[2] ?? '0', 10),
        column: Number.parseInt(fileMatch[3] ?? '0', 10),
        severity: sev === 'warning' || sev === 'message' ? sev : 'error',
        code: fileMatch[5] ?? null,
        message: fileMatch[6] ?? '',
        rawLines: [rawLine],
      };
      continue;
    }

    const globalMatch = GLOBAL_DIAG_RE.exec(rawLine);
    if (globalMatch !== null) {
      flush();
      const sev = globalMatch[1];
      current = {
        file: null,
        line: null,
        column: null,
        severity: sev === 'warning' || sev === 'message' ? sev : 'error',
        code: globalMatch[2] ?? null,
        message: globalMatch[3] ?? '',
        rawLines: [rawLine],
      };
      continue;
    }

    // Multiline diagnostic continuations (e.g. destructured bindings in TS2883/TS4023).
    if (
      current !== null &&
      (LEADING_WHITESPACE_RE.test(rawLine) || rawLine.startsWith("}'"))
    ) {
      current.rawLines.push(rawLine);
      continue;
    }

    // Unrecognized top-level line (crash, panic, stack trace, etc.): fail closed.
    flush();
    diagnostics.push({
      file: null,
      line: null,
      column: null,
      severity: 'error',
      code: null,
      message: rawLine,
      raw: rawLine,
    });
  }
  flush();
  return diagnostics;
}

function isUnderDir(file: string, root: string, dirAbs: string): boolean {
  const abs = path.isAbsolute(file)
    ? path.resolve(file)
    : path.resolve(root, file);
  const rel = path.relative(dirAbs, abs).replaceAll('\\', '/');
  return (
    rel !== '' &&
    rel !== '..' &&
    !rel.startsWith('../') &&
    !path.isAbsolute(rel)
  );
}

/**
 * Classifies the outcome of a TypeScript declaration-emit subprocess fail-closed.
 */
export function classifyCompilerResult(params: {
  readonly compilerName?: string;
  readonly exitCode: number | null;
  readonly extraBackendDirs?: readonly string[];
  readonly functionsDir: string;
  readonly libDir: string;
  readonly output: string;
  readonly root: string;
  readonly signal: string | null;
  readonly spawnError: string | null;
  readonly stageSrcDir: string;
}): CompilerClassification {
  const label = params.compilerName ?? 'tsc';

  if (params.spawnError !== null) {
    return {
      ok: false,
      blocking: [
        {
          file: null,
          line: null,
          column: null,
          severity: 'error',
          code: null,
          message: `failed to spawn ${label}: ${params.spawnError}`,
          raw: params.spawnError,
        },
      ],
      allowlistedBackendCount: 0,
      summary: `failed to spawn ${label}: ${params.spawnError}`,
    };
  }

  if (params.signal !== null) {
    const msg = `${label} terminated by signal ${params.signal}`;
    return {
      ok: false,
      blocking: [
        {
          file: null,
          line: null,
          column: null,
          severity: 'error',
          code: null,
          message: msg,
          raw: msg,
        },
      ],
      allowlistedBackendCount: 0,
      summary: msg,
    };
  }

  const diagnostics = parseCompilerDiagnostics(params.output);
  const blocking: CompilerDiagnostic[] = [];
  let allowlistedBackendCount = 0;
  const canonicalRoot = path.resolve(params.root);
  const canonicalStageSrc = path.resolve(params.stageSrcDir);
  const canonicalBackendDirs = [
    path.resolve(params.functionsDir),
    path.resolve(params.libDir),
    ...(params.extraBackendDirs ?? []).map((dir) => path.resolve(dir)),
  ];

  for (const diag of diagnostics) {
    if (diag.severity === 'message') {
      continue;
    }
    if (diag.file === null || diag.code === null) {
      blocking.push(diag);
      continue;
    }
    if (isUnderDir(diag.file, canonicalRoot, canonicalStageSrc)) {
      blocking.push(diag);
      continue;
    }
    const isBackendFile = canonicalBackendDirs.some((dir) =>
      isUnderDir(diag.file!, canonicalRoot, dir)
    );
    if (isBackendFile && BACKEND_DECLARATION_EMIT_CODES.has(diag.code)) {
      allowlistedBackendCount += 1;
      continue;
    }
    blocking.push(diag);
  }

  if (blocking.length > 0) {
    const preview = blocking
      .slice(0, 10)
      .map((d) =>
        d.file !== null
          ? `  ${d.file}(${String(d.line ?? 0)},${String(d.column ?? 0)}): ${d.code ?? 'error'}: ${d.message}`
          : `  ${d.code !== null ? `${d.code}: ` : ''}${d.message}`
      )
      .join('\n');
    const more =
      blocking.length > 10
        ? `\n  ... and ${String(blocking.length - 10)} more diagnostic(s)`
        : '';
    return {
      ok: false,
      blocking,
      allowlistedBackendCount,
      summary: `${label} reported ${String(blocking.length)} blocking diagnostic(s):\n${preview}${more}`,
    };
  }

  if (params.exitCode !== 0 && allowlistedBackendCount === 0) {
    const msg = `${label} exited with code ${String(params.exitCode)} and emitted no parseable diagnostics`;
    return {
      ok: false,
      blocking: [
        {
          file: null,
          line: null,
          column: null,
          severity: 'error',
          code: null,
          message: msg,
          raw: params.output.trim() || msg,
        },
      ],
      allowlistedBackendCount: 0,
      summary: msg,
    };
  }

  return {
    ok: true,
    blocking: [],
    allowlistedBackendCount,
    summary:
      allowlistedBackendCount > 0
        ? `ok (${String(allowlistedBackendCount)} allowlisted backend declaration-emit diagnostic(s))`
        : 'ok (0 diagnostics)',
  };
}
