import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  emitTableIds,
  extractTableNamesFromDataModel,
  isStaticDataModelFile,
  renderTableIdsDts,
  TABLE_IDS_FILENAME,
  TABLE_IDS_HEADER,
} from './table-ids';

function mkTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'kitcn-table-ids-'));
}

function writeFile(filePath: string, content: string) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

const SAMPLE_STATIC_DATA_MODEL = `
import type { SystemTableNames } from "convex/server";
import type { GenericId } from "convex/values";

export type DataModel = {
  users: {
    document: { _id: GenericId<"users">; name: string };
    fieldPaths: "_id" | "name";
    indexes: { by_id: ["_id"] };
    searchIndexes: {};
    vectorIndexes: {};
  };
  "audit-events": {
    document: { _id: GenericId<"audit-events"> };
    fieldPaths: "_id";
    indexes: { by_id: ["_id"] };
    searchIndexes: {};
    vectorIndexes: {};
  };
  todos: {
    document: { _id: GenericId<"todos">; title: string };
    fieldPaths: "_id" | "title";
    indexes: { by_id: ["_id"] };
    searchIndexes: {};
    vectorIndexes: {};
  };
};
`;

describe('cli/contracts/table-ids', () => {
  test('extractTableNamesFromDataModel returns sorted deduplicated table names', () => {
    expect(extractTableNamesFromDataModel(SAMPLE_STATIC_DATA_MODEL)).toEqual([
      'audit-events',
      'todos',
      'users',
    ]);
  });

  test('extractTableNamesFromDataModel handles empty DataModel object', () => {
    expect(
      extractTableNamesFromDataModel('export type DataModel = {};')
    ).toEqual([]);
    const rendered = renderTableIdsDts([]);
    expect(rendered).toContain('export type TableNames = never;');
    expect(rendered).toContain(
      'export type Id<TableName extends TableNames | SystemTableNames> ='
    );
  });

  test('extractTableNamesFromDataModel rejects dynamic DataModel fail-closed', () => {
    expect(() =>
      extractTableNamesFromDataModel(
        'export type DataModel = DataModelFromSchemaDefinition<typeof schema>;'
      )
    ).toThrow('staticDataModel');
  });

  test('extractTableNamesFromDataModel rejects syntax errors and missing DataModel', () => {
    expect(() =>
      extractTableNamesFromDataModel('export type DataModel = {{{')
    ).toThrow('Failed to parse');
    expect(() =>
      extractTableNamesFromDataModel('export type Other = { a: string };')
    ).toThrow('Could not find `export type DataModel`');
  });

  test('renderTableIdsDts emits lightweight leaf types with zero backend or DataModel imports', () => {
    const rendered = renderTableIdsDts(['users', 'todos']);
    expect(rendered.startsWith(TABLE_IDS_HEADER)).toBe(true);
    expect(rendered).toContain(
      "import type { SystemTableNames } from 'convex/server';"
    );
    expect(rendered).toContain(
      "import type { GenericId } from 'convex/values';"
    );
    expect(rendered).toContain("  | 'todos'\n  | 'users';");
    expect(rendered).not.toContain('dataModel');
    expect(rendered).not.toContain('schema');
  });

  test('emitTableIds writes deterministically, stays idempotent, and checks without mutating', () => {
    const dir = mkTempDir();
    try {
      writeFile(
        path.join(dir, 'convex', 'functions', '_generated', 'dataModel.d.ts'),
        SAMPLE_STATIC_DATA_MODEL
      );

      // Missing under --check must fail with exitCode 1 and not create file.
      const missingCheck = emitTableIds({
        root: dir,
        functionsDir: 'convex/functions',
        sharedDir: 'convex/shared',
        check: true,
      });
      expect(missingCheck.ok).toBe(false);
      expect(missingCheck.exitCode).toBe(1);
      expect(missingCheck.status).toBe('missing');
      expect(
        fs.existsSync(path.join(dir, 'convex', 'shared', TABLE_IDS_FILENAME))
      ).toBe(false);

      // Write mode creates tableIds.d.ts.
      const written = emitTableIds({
        root: dir,
        functionsDir: 'convex/functions',
        sharedDir: 'convex/shared',
      });
      expect(written.ok).toBe(true);
      expect(written.exitCode).toBe(0);
      expect(written.status).toBe('written');
      expect(written.tableCount).toBe(3);

      // Re-run is unchanged.
      const unchanged = emitTableIds({
        root: dir,
        functionsDir: 'convex/functions',
        sharedDir: 'convex/shared',
      });
      expect(unchanged.ok).toBe(true);
      expect(unchanged.status).toBe('unchanged');

      // Clean check returns exitCode 0.
      const cleanCheck = emitTableIds({
        root: dir,
        functionsDir: 'convex/functions',
        sharedDir: 'convex/shared',
        check: true,
      });
      expect(cleanCheck.ok).toBe(true);
      expect(cleanCheck.exitCode).toBe(0);
      expect(cleanCheck.status).toBe('unchanged');

      // Drifted content returns exitCode 1 and preserves disk bytes untouched.
      const outPath = path.join(dir, 'convex', 'shared', TABLE_IDS_FILENAME);
      fs.writeFileSync(outPath, '// drifted\n', 'utf8');
      const driftedCheck = emitTableIds({
        root: dir,
        functionsDir: 'convex/functions',
        sharedDir: 'convex/shared',
        check: true,
      });
      expect(driftedCheck.ok).toBe(false);
      expect(driftedCheck.exitCode).toBe(1);
      expect(driftedCheck.status).toBe('modified');
      expect(fs.readFileSync(outPath, 'utf8')).toBe('// drifted\n');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('isStaticDataModelFile distinguishes static DataModel from dynamic or missing files', () => {
    const dir = mkTempDir();
    try {
      const dmPath = path.join(dir, 'dataModel.d.ts');
      expect(isStaticDataModelFile(dmPath)).toBe(false);

      writeFile(dmPath, SAMPLE_STATIC_DATA_MODEL);
      expect(isStaticDataModelFile(dmPath)).toBe(true);

      writeFile(
        dmPath,
        'export type DataModel = DataModelFromSchemaDefinition<typeof schema>;\n'
      );
      expect(isStaticDataModelFile(dmPath)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('emitTableIds returns exitCode 2 in check mode when dataModel.d.ts is missing', () => {
    const dir = mkTempDir();
    try {
      const result = emitTableIds({
        root: dir,
        functionsDir: 'convex/functions',
        sharedDir: 'convex/shared',
        check: true,
      });
      expect(result.ok).toBe(false);
      expect(result.exitCode).toBe(2);
      expect(result.status).toBe('error');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
