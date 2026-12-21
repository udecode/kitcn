import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CliConfig } from './config';
import { loadCliConfig } from './config';

const KITCN_CONFIG_FILE = 'kitcn.json';
const LEGACY_CONFIG_FILE = 'concave.json';

function mkTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'kitcn-config-'));
}

function writeFile(filePath: string, content: string) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf-8');
}

function writeCliConfig(dir: string, config: Record<string, unknown>) {
  writeFile(path.join(dir, KITCN_CONFIG_FILE), JSON.stringify(config, null, 2));
}

function writeLegacyConfig(dir: string, config: Record<string, unknown>) {
  writeFile(
    path.join(dir, LEGACY_CONFIG_FILE),
    JSON.stringify(config, null, 2)
  );
}

const DEFAULT_CONFIG: CliConfig = {
  backend: 'convex',
  paths: {
    lib: 'convex/lib',
    shared: 'convex/shared',
  },
  hooks: {
    postAdd: [],
  },
  dev: {
    debug: false,
    args: [],
    aggregateBackfill: {
      enabled: 'auto',
      wait: true,
      batchSize: 1000,
      pollIntervalMs: 1000,
      timeoutMs: 900_000,
      strict: false,
    },
    migrations: {
      enabled: 'auto',
      wait: true,
      pollIntervalMs: 1000,
      timeoutMs: 900_000,
      strict: false,
      allowDrift: true,
    },
  },
  codegen: {
    debug: false,
    args: [],
    trimSegments: ['plugins'],
  },
  deploy: {
    args: [],
    aggregateBackfill: {
      enabled: 'auto',
      wait: true,
      batchSize: 1000,
      pollIntervalMs: 1000,
      timeoutMs: 900_000,
      strict: true,
    },
    migrations: {
      enabled: 'auto',
      wait: true,
      pollIntervalMs: 1000,
      timeoutMs: 900_000,
      strict: true,
      allowDrift: false,
    },
  },
};

describe('cli/config', () => {
  test('loads kitcn.json and ignores kitcn.config.ts', () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    writeCliConfig(dir, {
      paths: {
        shared: 'convex/from-json',
      },
    });
    writeFile(
      path.join(dir, 'kitcn.config.ts'),
      `
      export default {
        paths: {
          shared: 'convex/from-ts',
        },
      };
      `.trim()
    );

    process.chdir(dir);
    try {
      expect(loadCliConfig().paths.shared).toBe('convex/from-json');
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('returns defaults when kitcn.json is missing', () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      expect(loadCliConfig()).toEqual(DEFAULT_CONFIG);
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('throws when legacy concave.json exists without kitcn.json', () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    writeLegacyConfig(dir, {
      paths: {
        shared: 'convex/legacy-shared',
      },
    });

    process.chdir(dir);
    try {
      expect(() => loadCliConfig()).toThrow(
        'Legacy config file concave.json is no longer supported'
      );
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('loads explicit custom.json with top-level schema', () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    writeFile(
      path.join(dir, 'custom.json'),
      JSON.stringify({
        paths: {
          shared: 'convex/custom-shared',
        },
      })
    );

    process.chdir(dir);
    try {
      expect(loadCliConfig('./custom.json').paths.shared).toBe(
        'convex/custom-shared'
      );
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('throws for missing explicit config path', () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    process.chdir(dir);
    try {
      expect(() => loadCliConfig('./does-not-exist.json')).toThrow(
        'Config file not found:'
      );
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('throws for explicit kitcn.config.ts path', () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    writeFile(
      path.join(dir, 'kitcn.config.ts'),
      `
      export default {
        paths: {
          shared: 'convex/from-ts',
        },
      };
      `.trim()
    );

    process.chdir(dir);
    try {
      expect(() => loadCliConfig('./kitcn.config.ts')).toThrow(
        'Only JSON config files are supported'
      );
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('loads explicit concave.json with top-level schema', () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    writeFile(
      path.join(dir, 'concave.json'),
      JSON.stringify({
        backend: 'concave',
        paths: {
          shared: 'convex/legacy-name',
        },
      })
    );

    process.chdir(dir);
    try {
      expect(loadCliConfig('./concave.json')).toMatchObject({
        backend: 'concave',
        paths: {
          shared: 'convex/legacy-name',
        },
      });
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('loads and normalizes config values', () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    writeCliConfig(dir, {
      backend: 'concave',
      paths: {
        shared: 'convex/custom-shared',
      },
      dev: {
        debug: true,
        args: ['--team', 'dev-team'],
        preRun: 'init',
        aggregateBackfill: {
          enabled: 'on',
          wait: false,
          batchSize: 250,
        },
        migrations: {
          enabled: 'on',
          wait: false,
          batchSize: 32,
          pollIntervalMs: 250,
          timeoutMs: 30_000,
          strict: true,
          allowDrift: false,
        },
      },
      codegen: {
        debug: true,
        args: ['--prod'],
        scope: 'auth',
        trimSegments: ['plugins', 'internal'],
      },
      deploy: {
        args: ['--prod'],
        aggregateBackfill: {
          enabled: 'auto',
          wait: true,
          batchSize: 500,
          pollIntervalMs: 750,
          timeoutMs: 120_000,
          strict: false,
        },
        migrations: {
          enabled: 'off',
          allowDrift: true,
        },
      },
    });

    process.chdir(dir);
    try {
      expect(loadCliConfig()).toEqual({
        backend: 'concave',
        paths: {
          lib: 'convex/lib',
          shared: 'convex/custom-shared',
        },
        hooks: {
          postAdd: [],
        },
        dev: {
          debug: true,
          args: ['--team', 'dev-team'],
          preRun: 'init',
          aggregateBackfill: {
            enabled: 'on',
            wait: false,
            batchSize: 250,
            pollIntervalMs: 1000,
            timeoutMs: 900_000,
            strict: false,
          },
          migrations: {
            enabled: 'on',
            wait: false,
            batchSize: 32,
            pollIntervalMs: 250,
            timeoutMs: 30_000,
            strict: true,
            allowDrift: false,
          },
        },
        codegen: {
          debug: true,
          args: ['--prod'],
          scope: 'auth',
          trimSegments: ['plugins', 'internal'],
        },
        deploy: {
          args: ['--prod'],
          aggregateBackfill: {
            enabled: 'auto',
            wait: true,
            batchSize: 500,
            pollIntervalMs: 750,
            timeoutMs: 120_000,
            strict: false,
          },
          migrations: {
            enabled: 'off',
            wait: true,
            pollIntervalMs: 1000,
            timeoutMs: 900_000,
            strict: true,
            allowDrift: true,
          },
        },
      });
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('loads dev.preRun from config', () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    writeCliConfig(dir, {
      dev: {
        preRun: 'init',
      },
    });

    process.chdir(dir);
    try {
      expect(loadCliConfig().dev.preRun).toBe('init');
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('loads backend override from config', () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    writeCliConfig(dir, {
      backend: 'concave',
    });

    process.chdir(dir);
    try {
      expect(loadCliConfig().backend).toBe('concave');
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('throws for invalid config values', () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    writeCliConfig(dir, {
      codegen: {
        scope: 'bad',
      },
    });

    process.chdir(dir);
    try {
      expect(() => loadCliConfig()).toThrow('Invalid codegen.scope in');
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('throws for invalid codegen.trimSegments values', () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    writeCliConfig(dir, {
      codegen: {
        trimSegments: ['plugins/resend'],
      },
    });

    process.chdir(dir);
    try {
      expect(() => loadCliConfig()).toThrow('Invalid codegen.trimSegments in');
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('throws for invalid dev.preRun values', () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    writeCliConfig(dir, {
      dev: {
        preRun: '',
      },
    });

    process.chdir(dir);
    try {
      expect(() => loadCliConfig()).toThrow('Invalid dev.preRun in');
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('throws for invalid backend values', () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    writeCliConfig(dir, {
      backend: 'nope',
    });

    process.chdir(dir);
    try {
      expect(() => loadCliConfig()).toThrow('Invalid backend in');
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('throws for invalid aggregate backfill values', () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    writeCliConfig(dir, {
      deploy: {
        aggregateBackfill: {
          enabled: 'bad',
        },
      },
    });

    process.chdir(dir);
    try {
      expect(() => loadCliConfig()).toThrow(
        'Invalid deploy.aggregateBackfill.enabled in'
      );
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('throws for invalid migrations values', () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    writeCliConfig(dir, {
      dev: {
        migrations: {
          allowDrift: 'yes',
        },
      },
    });

    process.chdir(dir);
    try {
      expect(() => loadCliConfig()).toThrow(
        'Invalid dev.migrations.allowDrift in'
      );
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('throws when plugins config is provided', () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    writeCliConfig(dir, {
      plugins: {
        resend: true,
      },
    });

    process.chdir(dir);
    try {
      expect(() => loadCliConfig()).toThrow('Unknown config key');
      expect(() => loadCliConfig()).toThrow('plugins');
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('loads hooks.postAdd from config', () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    writeCliConfig(dir, {
      hooks: {
        postAdd: ['bun lint:fix'],
      },
    });

    process.chdir(dir);
    try {
      expect(loadCliConfig().hooks).toEqual({
        postAdd: ['bun lint:fix'],
      });
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('accepts empty hooks.postAdd array', () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    writeCliConfig(dir, {
      hooks: {
        postAdd: [],
      },
    });

    process.chdir(dir);
    try {
      expect(loadCliConfig().hooks).toEqual({
        postAdd: [],
      });
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('throws for invalid hooks.postAdd value', () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    writeCliConfig(dir, {
      hooks: {
        postAdd: 'bun lint:fix',
      },
    });

    process.chdir(dir);
    try {
      expect(() => loadCliConfig()).toThrow('Invalid hooks.postAdd in');
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('loads top-level paths config', () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    writeCliConfig(dir, {
      paths: {
        lib: 'lib-custom',
        shared: 'shared-custom',
        env: 'convex/lib/get-env',
      },
    });

    process.chdir(dir);
    try {
      expect(loadCliConfig().paths).toEqual({
        lib: 'lib-custom',
        shared: 'shared-custom',
        env: 'convex/lib/get-env',
      });
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('rejects dot-equivalent top-level paths config values', () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    writeCliConfig(dir, {
      paths: {
        lib: 'foo/..',
      },
    });

    process.chdir(dir);
    try {
      expect(() => loadCliConfig()).toThrow('Invalid paths.lib in');
      expect(() => loadCliConfig()).toThrow('path traversal is not allowed.');
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('throws for invalid paths.lib path', () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    writeCliConfig(dir, {
      paths: {
        lib: '../escape',
      },
    });

    process.chdir(dir);
    try {
      expect(() => loadCliConfig()).toThrow('Invalid paths.lib in');
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('throws for invalid paths.shared path', () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    writeCliConfig(dir, {
      paths: {
        shared: '/abs/path',
      },
    });

    process.chdir(dir);
    try {
      expect(() => loadCliConfig()).toThrow('Invalid paths.shared in');
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('throws for invalid paths.env path', () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    writeCliConfig(dir, {
      paths: {
        env: '/abs/path',
      },
    });

    process.chdir(dir);
    try {
      expect(() => loadCliConfig()).toThrow('Invalid paths.env in');
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('throws when removed top-level outputDir is provided', () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    writeCliConfig(dir, {
      outputDir: 'convex/shared',
    });

    process.chdir(dir);
    try {
      expect(() => loadCliConfig()).toThrow('Unknown config key');
      expect(() => loadCliConfig()).toThrow('outputDir');
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('throws when removed api/auth keys are provided', () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    writeCliConfig(dir, {
      api: false,
      auth: true,
    });

    process.chdir(dir);
    try {
      expect(() => loadCliConfig()).toThrow('Unknown config key');
      expect(() => loadCliConfig()).toThrow('api');
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('throws for unknown nested keys', () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    writeCliConfig(dir, {
      paths: {
        lib: 'lib',
        shared: 'convex/shared',
        extra: 'nope',
      },
    });

    process.chdir(dir);
    try {
      expect(() => loadCliConfig()).toThrow('Unknown config key');
      expect(() => loadCliConfig()).toThrow('paths.extra');
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('throws when removed plugins key is provided', () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    writeCliConfig(dir, {
      plugins: {
        anything: true,
      },
    });

    process.chdir(dir);
    try {
      expect(() => loadCliConfig()).toThrow('Unknown config key');
      expect(() => loadCliConfig()).toThrow('plugins');
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('throws when removed plugins.lockfilePath is provided', () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    writeCliConfig(dir, {
      plugins: {
        lockfilePath: 'convex/plugins.lock.json',
      },
    });

    process.chdir(dir);
    try {
      expect(() => loadCliConfig()).toThrow('Unknown config key');
      expect(() => loadCliConfig()).toThrow('plugins');
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('throws when removed plugins.profiles is provided', () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    writeCliConfig(dir, {
      plugins: {
        profiles: {
          resend: 'default',
        },
      },
    });

    process.chdir(dir);
    try {
      expect(() => loadCliConfig()).toThrow('Unknown config key');
      expect(() => loadCliConfig()).toThrow('plugins');
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('loads codegen.contracts and codegen.tableIds booleans and rejects invalid values', () => {
    const dir = mkTempDir();
    const oldCwd = process.cwd();

    writeCliConfig(dir, {
      codegen: {
        contracts: true,
        tableIds: true,
      },
    });

    process.chdir(dir);
    try {
      const loaded = loadCliConfig();
      expect(loaded.codegen.contracts).toBe(true);
      expect(loaded.codegen.tableIds).toBe(true);

      writeCliConfig(dir, {
        codegen: {
          contracts: 'yes',
        },
      });
      expect(() => loadCliConfig()).toThrow('Invalid codegen.contracts');

      writeCliConfig(dir, {
        codegen: {
          tableIds: 1,
        },
      });
      expect(() => loadCliConfig()).toThrow('Invalid codegen.tableIds');
    } finally {
      process.chdir(oldCwd);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
