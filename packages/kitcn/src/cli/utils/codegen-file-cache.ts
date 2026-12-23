import { AsyncLocalStorage } from 'node:async_hooks';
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
export type CodegenFileCache = {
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

function isMissingFileError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code !== undefined && MISSING_FILE_ERROR_CODES.has(code);
}

// One plan spans the entire command, including any local bootstrap retry.
export class CodegenPlan {
  constructor(readonly check: boolean) {}
  readonly virtual = new Map<string, string>();
  private readonly original = new Map<string, string | null>();
  private readonly final = new Map<string, string | null>();

  record(file: string, before: string | null, after: string | null) {
    const key = path.resolve(file);
    if (!this.original.has(key)) this.original.set(key, before);
    this.final.set(key, after);
    if (after === null) this.virtual.delete(key);
    else this.virtual.set(key, after);
  }

  report() {
    const created: string[] = [];
    const updated: string[] = [];
    const deleted: string[] = [];
    const unchanged: string[] = [];
    for (const key of [...this.final.keys()].sort()) {
      const before = this.original.get(key);
      const after = this.final.get(key);
      if (before === null && after === null) continue;
      const file = path.relative(process.cwd(), key).split(path.sep).join('/');
      if (before === after) unchanged.push(file);
      else if (before === null) created.push(file);
      else if (after === null) deleted.push(file);
      else updated.push(file);
    }
    return { created, updated, deleted, unchanged };
  }
}

export const codegenPlan = new AsyncLocalStorage<CodegenPlan>();

export function createCodegenFileCache(): CodegenFileCache {
  const plan = codegenPlan.getStore();
  const contentsByPath = new Map<string, string | null>();

  const read = (filePath: string): string | null => {
    const key = path.resolve(filePath);
    const cached = contentsByPath.get(key);
    if (cached !== undefined) {
      return cached;
    }

    let content: string | null;
    try {
      content = fs.readFileSync(key, 'utf8');
    } catch (error) {
      if (!isMissingFileError(error)) {
        throw error;
      }
      content = null;
    }

    contentsByPath.set(key, content);
    return content;
  };

  const write = (filePath: string, content: string): void => {
    const key = path.resolve(filePath);
    plan?.record(key, read(key), content);
    if (!plan?.check) {
      fs.mkdirSync(path.dirname(key), { recursive: true });
      fs.writeFileSync(key, content);
    }
    contentsByPath.set(key, content);
  };

  return {
    read,
    write,
    writeIfChanged: (filePath, content) => {
      if (read(filePath) === content) {
        plan?.record(filePath, content, content);
        return false;
      }
      write(filePath, content);
      return true;
    },
    remove: (filePath) => {
      const key = path.resolve(filePath);
      plan?.record(key, read(key), null);
      if (!plan?.check) fs.rmSync(key, { force: true });
      contentsByPath.set(key, null);
    },
    removeDirectory: (dirPath) => {
      const resolvedDir = path.resolve(dirPath);
      const prefix = `${resolvedDir}${path.sep}`;
      if (plan && fs.existsSync(resolvedDir)) {
        for (const entry of fs.readdirSync(resolvedDir, {
          recursive: true,
          withFileTypes: true,
        })) {
          if (!entry.isDirectory()) {
            const entryPath = path.resolve(entry.parentPath, entry.name);
            plan.record(entryPath, read(entryPath), null);
            contentsByPath.set(entryPath, null);
          }
        }
      }
      if (!plan?.check) {
        fs.rmSync(resolvedDir, { force: true, recursive: true });
      }
      for (const [key, cached] of contentsByPath.entries()) {
        if (key.startsWith(prefix)) {
          if (plan && cached !== null) {
            plan.record(key, cached, null);
          }
          contentsByPath.set(key, null);
        }
      }
    },
  };
}
