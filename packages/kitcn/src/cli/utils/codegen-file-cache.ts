import fs from 'node:fs';
import path from 'node:path';

const MISSING_FILE_ERROR_CODES = new Set(['ENOENT', 'ENOTDIR', 'EISDIR']);

/**
 * Owns every source read, generated write and generated removal inside a single
 * codegen run.
 *
 * Codegen wants the same module bytes several times per run — the
 * codegen-export prefilter, the runtime parser, the procedure-name lookup and
 * the emit phase all read the same file — and it rewrites its own `generated/`
 * files partway through. Routing all of that through one owner reads each path
 * once while staying correct: a write remembers what was just written and a
 * removal remembers "absent", so a later reader can never be handed bytes that
 * are no longer on disk.
 *
 * Lifetime is one run, never the process. A watch cycle re-runs codegen exactly
 * because the filesystem changed, so every run starts from an empty cache.
 */
export type CodegenDrift = {
  missing: string[];
  modified: string[];
  stale: string[];
};

export type CodegenFileCache = {
  /** Ensure a directory exists (no-op in check mode). */
  ensureDir: (dirPath: string) => void;
  /** File contents, or `null` when the path does not exist. */
  read: (filePath: string) => string | null;
  /** Delete a file and remember it as absent. */
  remove: (filePath: string) => void;
  /** Delete a directory tree and remember every path under it as absent. */
  removeDirectory: (dirPath: string) => void;
  /** Write unconditionally and remember the new contents. */
  write: (filePath: string, content: string) => void;
  /** Write only when contents differ. Returns whether the file changed. */
  writeIfChanged: (filePath: string, content: string) => boolean;
};

export type CheckCodegenFileCache = CodegenFileCache & {
  /** Compute drift between disk baseline and virtual final state. */
  getDrift: (rootDir?: string) => CodegenDrift;
};

function isMissingFileError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code !== undefined && MISSING_FILE_ERROR_CODES.has(code);
}

function readDiskFile(key: string): string | null {
  try {
    return fs.readFileSync(key, 'utf8');
  } catch (error) {
    if (!isMissingFileError(error)) {
      throw error;
    }
    return null;
  }
}

function listDiskFilesRecursive(dirPath: string): string[] {
  const results: string[] = [];
  if (!fs.existsSync(dirPath)) {
    return results;
  }
  const stat = fs.statSync(dirPath);
  if (!stat.isDirectory()) {
    return results;
  }
  const visit = (currentDir: string) => {
    for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        visit(fullPath);
      } else if (entry.isFile()) {
        results.push(fullPath);
      }
    }
  };
  visit(dirPath);
  return results;
}

const compareCodeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function createCodegenFileCache(): CodegenFileCache {
  const contentsByPath = new Map<string, string | null>();

  const read = (filePath: string): string | null => {
    const key = path.resolve(filePath);
    const cached = contentsByPath.get(key);
    if (cached !== undefined) {
      return cached;
    }

    const content = readDiskFile(key);
    contentsByPath.set(key, content);
    return content;
  };

  const write = (filePath: string, content: string): void => {
    fs.writeFileSync(filePath, content);
    contentsByPath.set(path.resolve(filePath), content);
  };

  return {
    ensureDir: (dirPath) => {
      fs.mkdirSync(dirPath, { recursive: true });
    },
    read,
    write,
    writeIfChanged: (filePath, content) => {
      if (read(filePath) === content) {
        return false;
      }
      write(filePath, content);
      return true;
    },
    remove: (filePath) => {
      fs.rmSync(filePath, { force: true });
      contentsByPath.set(path.resolve(filePath), null);
    },
    removeDirectory: (dirPath) => {
      fs.rmSync(dirPath, { force: true, recursive: true });
      const prefix = `${path.resolve(dirPath)}${path.sep}`;
      for (const key of contentsByPath.keys()) {
        if (key.startsWith(prefix)) {
          contentsByPath.set(key, null);
        }
      }
    },
  };
}

/**
 * Virtual in-memory file cache for `kitcn codegen --check`.
 * Never creates directories, writes files, or deletes files on disk; instead
 * tracks every intended mutation against the original disk baseline so drift
 * is exact even when files are temporarily removed and re-emitted.
 */
export function createCheckCodegenFileCache(): CheckCodegenFileCache {
  const baselineByPath = new Map<string, string | null>();
  const virtualByPath = new Map<string, string | null>();
  const mutatedPaths = new Set<string>();

  const ensureBaseline = (key: string): string | null => {
    const existing = baselineByPath.get(key);
    if (existing !== undefined) {
      return existing;
    }
    const content = readDiskFile(key);
    baselineByPath.set(key, content);
    return content;
  };

  const read = (filePath: string): string | null => {
    const key = path.resolve(filePath);
    const virtual = virtualByPath.get(key);
    if (virtual !== undefined) {
      return virtual;
    }
    const baseline = ensureBaseline(key);
    virtualByPath.set(key, baseline);
    return baseline;
  };

  const write = (filePath: string, content: string): void => {
    const key = path.resolve(filePath);
    ensureBaseline(key);
    virtualByPath.set(key, content);
    mutatedPaths.add(key);
  };

  return {
    ensureDir: () => {},
    read,
    write,
    writeIfChanged: (filePath, content) => {
      if (read(filePath) === content) {
        return false;
      }
      write(filePath, content);
      return true;
    },
    remove: (filePath) => {
      const key = path.resolve(filePath);
      ensureBaseline(key);
      virtualByPath.set(key, null);
      mutatedPaths.add(key);
    },
    removeDirectory: (dirPath) => {
      const resolvedDir = path.resolve(dirPath);
      const prefix = `${resolvedDir}${path.sep}`;
      for (const diskFile of listDiskFilesRecursive(resolvedDir)) {
        const key = path.resolve(diskFile);
        ensureBaseline(key);
        virtualByPath.set(key, null);
        mutatedPaths.add(key);
      }
      for (const key of virtualByPath.keys()) {
        if (key.startsWith(prefix)) {
          ensureBaseline(key);
          virtualByPath.set(key, null);
          mutatedPaths.add(key);
        }
      }
    },
    getDrift: (rootDir = process.cwd()) => {
      const resolvedRoot = path.resolve(rootDir);
      const missing: string[] = [];
      const modified: string[] = [];
      const stale: string[] = [];

      for (const key of mutatedPaths) {
        const baseline = ensureBaseline(key);
        const finalContent = virtualByPath.get(key) ?? null;
        if (baseline === finalContent) {
          continue;
        }
        const displayPath =
          path.relative(resolvedRoot, key).replaceAll(path.sep, '/') || key;
        if (baseline === null && finalContent !== null) {
          missing.push(displayPath);
        } else if (baseline !== null && finalContent === null) {
          stale.push(displayPath);
        } else {
          modified.push(displayPath);
        }
      }

      missing.sort(compareCodeUnit);
      modified.sort(compareCodeUnit);
      stale.sort(compareCodeUnit);
      return { missing, modified, stale };
    },
  };
}
