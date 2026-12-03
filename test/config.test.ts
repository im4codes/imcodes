import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { chmodSync, mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { vi } from 'vitest';

let tempDir: string;

function loadedDefaults(config: Record<string, unknown>): string[] {
  return [
    (config.sessions as { storePath: string }).storePath,
    (config.projects as { storePath: string }).storePath,
  ];
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'deck-config-test-'));
  vi.stubEnv('HOME', tempDir);
  // IMCODES_HOME (set globally by the test setup) is the state directory and wins over HOME: move it with HOME.
  vi.stubEnv('IMCODES_HOME', join(tempDir, '.imcodes'));
  vi.resetModules();
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('loadConfig()', () => {
  it('loads defaults when no user config exists', async () => {
    const { loadConfig } = await import('../src/config.js');
    const config = await loadConfig();
    expect(config).toBeDefined();
    // Default config should have some known keys
    expect(typeof config).toBe('object');
    expect(config.daemon.autoUpgrade).toBe(true);
  });

  it('expands ${ENV_VAR} in config values', async () => {
    vi.stubEnv('MY_TEST_TOKEN', 'test-value-123');
    mkdirSync(join(tempDir, '.imcodes'), { recursive: true });
    writeFileSync(
      join(tempDir, '.imcodes', 'config.yaml'),
      'cf:\n  apiKey: ${MY_TEST_TOKEN}\n',
    );
    const { loadConfig } = await import('../src/config.js');
    const config = await loadConfig();
    expect(config.cf?.apiKey).toBe('test-value-123');
  });

  it('expands ${ENV_VAR:-default} with default value', async () => {
    // Ensure var is not set
    vi.stubEnv('UNSET_VAR_XYZ', '');
    delete process.env['UNSET_VAR_XYZ'];

    mkdirSync(join(tempDir, '.imcodes'), { recursive: true });
    writeFileSync(
      join(tempDir, '.imcodes', 'config.yaml'),
      'cf:\n  workerUrl: ${UNSET_VAR_XYZ:-https://fallback.workers.dev}\n',
    );

    const { loadConfig } = await import('../src/config.js');
    const config = await loadConfig();
    expect(config.cf?.workerUrl).toBe('https://fallback.workers.dev');
  });

  it('expands ~/ paths to home directory', async () => {
    mkdirSync(join(tempDir, '.imcodes'), { recursive: true });
    writeFileSync(
      join(tempDir, '.imcodes', 'config.yaml'),
      'someDir: ~/mydir\n',
    );
    const { loadConfig } = await import('../src/config.js');
    const config = await loadConfig();
    expect((config as Record<string, unknown>).someDir).toContain(tempDir);
  });

  it('expands ~/.imcodes/... to the state directory, which IMCODES_HOME relocates', async () => {
    const scoped = join(tempDir, 'scoped-state');
    vi.stubEnv('IMCODES_HOME', scoped);
    mkdirSync(scoped, { recursive: true });
    writeFileSync(join(scoped, 'config.yaml'), 'stateFile: ~/.imcodes/thing.json\nother: ~/elsewhere\n');
    const { loadConfig } = await import('../src/config.js');
    const config = await loadConfig() as unknown as Record<string, unknown>;
    expect(config.stateFile).toBe(join(scoped, 'thing.json'));
    expect(config.other).toBe(join(tempDir, 'elsewhere'));
    // The shipped default paths follow it too, not the account home.
    expect(loadedDefaults(config)).toEqual([join(scoped, 'sessions.json'), join(scoped, 'projects.json')]);
  });

  it('deep merges user config over defaults', async () => {
    mkdirSync(join(tempDir, '.imcodes'), { recursive: true });
    writeFileSync(
      join(tempDir, '.imcodes', 'config.yaml'),
      'cf:\n  workerUrl: https://my.workers.dev\n',
    );
    const { loadConfig } = await import('../src/config.js');
    const config = await loadConfig();
    expect(config.cf?.workerUrl).toBe('https://my.workers.dev');
  });

  it('handles missing config file gracefully', async () => {
    // No config file — should use defaults
    const { loadConfig } = await import('../src/config.js');
    await expect(loadConfig()).resolves.not.toThrow();
  });

  it('toggles daemon.autoUpgrade on and off cleanly while preserving comments and unrelated keys', async () => {
    const configPath = join(tempDir, '.imcodes', 'config.yaml');
    mkdirSync(join(tempDir, '.imcodes'), { recursive: true });
    writeFileSync(
      configPath,
      [
        '# User overrides',
        'cf:',
        '  workerUrl: https://custom.example.com',
        'daemon:',
        '  # Poll slower on battery',
        '  pollInterval: 2500',
      ].join('\n') + '\n',
      'utf8',
    );

    const initialMode = statSync(configPath).mode & 0o777;
    const {
      getDaemonAutoUpgradeStatus,
      setDaemonAutoUpgrade,
      loadConfig,
      getLoadedConfig,
    } = await import('../src/config.js');

    expect(getDaemonAutoUpgradeStatus()).toEqual({
      enabled: true,
      configured: true,
      disabledByEnv: false,
      configPath,
    });

    const loaded = await loadConfig();
    expect(loaded.daemon.autoUpgrade).toBe(true);

    const offStatus = setDaemonAutoUpgrade(false);
    expect(offStatus).toEqual({
      enabled: false,
      configured: false,
      disabledByEnv: false,
      configPath,
    });
    expect(getLoadedConfig()?.daemon.autoUpgrade).toBe(false);

    const written = readFileSync(configPath, 'utf8');
    expect(written).toContain('# User overrides');
    expect(written).toContain('# Poll slower on battery');
    expect(written).toContain('workerUrl: https://custom.example.com');
    expect(written).toContain('pollInterval: 2500');
    expect(written).toContain('autoUpgrade: false');
    if (process.platform !== 'win32') {
      expect(statSync(configPath).mode & 0o777).toBe(initialMode);
    }

    const onStatus = setDaemonAutoUpgrade(true);
    expect(onStatus).toEqual({
      enabled: true,
      configured: true,
      disabledByEnv: false,
      configPath,
    });
    expect(getLoadedConfig()?.daemon.autoUpgrade).toBe(true);
  });

  it('creates config.yaml from scratch and respects IMCODES_HOME override', async () => {
    const customHome = join(tempDir, 'custom-state-dir');
    vi.stubEnv('IMCODES_HOME', customHome);
    vi.resetModules();

    const { setDaemonAutoUpgrade, getDaemonAutoUpgradeStatus } = await import('../src/config.js');
    const expectedPath = join(customHome, 'config.yaml');
    expect(getDaemonAutoUpgradeStatus()).toEqual({
      enabled: true,
      configured: true,
      disabledByEnv: false,
      configPath: expectedPath,
    });

    const updated = setDaemonAutoUpgrade(false);
    expect(updated.configured).toBe(false);
    expect(readFileSync(expectedPath, 'utf8')).toContain('autoUpgrade: false');
    if (process.platform !== 'win32') {
      expect(statSync(expectedPath).mode & 0o777).toBe(0o600);
    }
  });

  it('preserves empty daemon inline comments and non-default file permissions when updating existing config.yaml', async () => {
    const configPath = join(tempDir, '.imcodes', 'config.yaml');
    mkdirSync(join(tempDir, '.imcodes'), { recursive: true });
    writeFileSync(
      configPath,
      [
        'daemon: # preserve this inline comment',
        'memory:',
        '  enabled: true',
      ].join('\n') + '\n',
      { encoding: 'utf8', mode: 0o640 },
    );
    if (process.platform !== 'win32') {
      chmodSync(configPath, 0o640);
    }

    const { setDaemonAutoUpgrade } = await import('../src/config.js');
    const updated = setDaemonAutoUpgrade(false);
    expect(updated.configured).toBe(false);

    const written = readFileSync(configPath, 'utf8');
    expect(written).toContain('# preserve this inline comment');
    expect(written).toContain('autoUpgrade: false');
    expect(written).toContain('memory:');
    expect(written).toContain('enabled: true');
    if (process.platform !== 'win32') {
      expect(statSync(configPath).mode & 0o777).toBe(0o640);
    }
  });

  it('fails closed on malformed or non-mapping YAML without clobbering existing config.yaml', async () => {
    const configPath = join(tempDir, '.imcodes', 'config.yaml');
    mkdirSync(join(tempDir, '.imcodes'), { recursive: true });
    const { setDaemonAutoUpgrade, getDaemonAutoUpgradeStatus } = await import('../src/config.js');

    for (const invalid of ['[broken: yaml', '- list-item\n', 'daemon: "not-a-map"\n']) {
      writeFileSync(configPath, invalid, 'utf8');
      expect(() => setDaemonAutoUpgrade(false)).toThrow();
      expect(() => getDaemonAutoUpgradeStatus()).toThrow();
      expect(readFileSync(configPath, 'utf8')).toBe(invalid);
    }
  });

  it('refreshes isDaemonAutoUpgradeDisabledByConfigSync synchronously on external config writes and stays resilient', async () => {
    const configPath = join(tempDir, '.imcodes', 'config.yaml');
    mkdirSync(join(tempDir, '.imcodes'), { recursive: true });
    const { isDaemonAutoUpgradeDisabledByConfigSync, setDaemonAutoUpgrade } = await import('../src/config.js');

    expect(isDaemonAutoUpgradeDisabledByConfigSync()).toBe(false);

    // Simulate another process (CLI) rewriting config.yaml directly.
    writeFileSync(configPath, 'daemon:\n  autoUpgrade: false\n', 'utf8');
    expect(isDaemonAutoUpgradeDisabledByConfigSync()).toBe(true);

    writeFileSync(configPath, 'daemon:\n  autoUpgrade: true\n', 'utf8');
    expect(isDaemonAutoUpgradeDisabledByConfigSync()).toBe(false);

    setDaemonAutoUpgrade(false);
    expect(isDaemonAutoUpgradeDisabledByConfigSync()).toBe(true);

    // Invalid YAML syntax or invalid mapping shapes must preserve the last valid
    // disabled state instead of flipping off -> on, then recover on valid on.
    for (const invalid of ['[broken', 'daemon: []\n', 'daemon: "not-a-map"\n', '- root-list\n']) {
      writeFileSync(configPath, invalid, 'utf8');
      expect(isDaemonAutoUpgradeDisabledByConfigSync()).toBe(true);
    }

    writeFileSync(configPath, 'daemon:\n  autoUpgrade: true\n', 'utf8');
    expect(isDaemonAutoUpgradeDisabledByConfigSync()).toBe(false);

    // Empty / comment-only and missing config files stay enabled (default).
    writeFileSync(configPath, '# comments only\n', 'utf8');
    expect(isDaemonAutoUpgradeDisabledByConfigSync()).toBe(false);

    rmSync(configPath);
    expect(isDaemonAutoUpgradeDisabledByConfigSync()).toBe(false);
  });

  it('falls back to startup getLoadedConfig() when config.yaml becomes invalid before live cache is primed', async () => {
    const configPath = join(tempDir, '.imcodes', 'config.yaml');
    mkdirSync(join(tempDir, '.imcodes'), { recursive: true });
    writeFileSync(configPath, 'daemon:\n  autoUpgrade: false\n', 'utf8');
    const { loadConfig, isDaemonAutoUpgradeDisabledByConfigSync } = await import('../src/config.js');

    const loaded = await loadConfig();
    expect(loaded.daemon.autoUpgrade).toBe(false);

    // External invalid shape write before any live sync call still preserves loaded false.
    writeFileSync(configPath, 'daemon: []\n', 'utf8');
    expect(isDaemonAutoUpgradeDisabledByConfigSync()).toBe(true);
  });

  it('retries and picks up the new value after a transient readFileSync error even when stat metadata does not change', async () => {
    const configPath = join(tempDir, '.imcodes', 'config.yaml');
    mkdirSync(join(tempDir, '.imcodes'), { recursive: true });
    writeFileSync(configPath, 'daemon:\n  autoUpgrade: true\n', 'utf8');

    const actualNodeFs = await vi.importActual<typeof import('node:fs')>('node:fs');
    let failNextReadOnce = false;
    let configReadCalls = 0;

    vi.resetModules();
    vi.doMock('node:fs', () => ({
      ...actualNodeFs,
      readFileSync: ((path: Parameters<typeof actualNodeFs.readFileSync>[0], options?: any) => {
        if (String(path) === configPath) {
          configReadCalls += 1;
          if (failNextReadOnce) {
            failNextReadOnce = false;
            const err = new Error('resource busy or locked') as NodeJS.ErrnoException;
            err.code = 'EBUSY';
            throw err;
          }
        }
        return actualNodeFs.readFileSync(path, options);
      }) as typeof actualNodeFs.readFileSync,
    }));

    try {
      const { isDaemonAutoUpgradeDisabledByConfigSync } = await import('../src/config.js');

      // Warm cache on enabled (`false` = not disabled).
      expect(isDaemonAutoUpgradeDisabledByConfigSync()).toBe(false);
      expect(configReadCalls).toBe(1);

      // Update file to off, then inject a single transient EBUSY while stat metadata changes once.
      writeFileSync(configPath, 'daemon:\n  autoUpgrade: false\n', 'utf8');
      failNextReadOnce = true;

      // First check hits EBUSY: preserves last valid value (false = enabled), must NOT cache broken statKey.
      expect(isDaemonAutoUpgradeDisabledByConfigSync()).toBe(false);
      expect(configReadCalls).toBe(2);

      // Next check with UNCHANGED ino/size/mtimeNs/ctimeNs retries readFileSync and sees off (`true`).
      expect(isDaemonAutoUpgradeDisabledByConfigSync()).toBe(true);
      expect(configReadCalls).toBe(3);

      // Same resilience in the reverse direction (off -> transient EBUSY on new on -> recovers on).
      writeFileSync(configPath, 'daemon:\n  autoUpgrade: true\n', 'utf8');
      failNextReadOnce = true;
      expect(isDaemonAutoUpgradeDisabledByConfigSync()).toBe(true);
      expect(configReadCalls).toBe(4);
      expect(isDaemonAutoUpgradeDisabledByConfigSync()).toBe(false);
      expect(configReadCalls).toBe(5);
    } finally {
      vi.doUnmock('node:fs');
      vi.resetModules();
    }
  });

  it('reports IMCODES_DISABLE_AUTO_UPGRADE precedence in status even when config sets true', async () => {
    vi.stubEnv('IMCODES_DISABLE_AUTO_UPGRADE', '1');
    const { setDaemonAutoUpgrade, getDaemonAutoUpgradeStatus } = await import('../src/config.js');
    const status = setDaemonAutoUpgrade(true);
    expect(status.configured).toBe(true);
    expect(status.disabledByEnv).toBe(true);
    expect(status.enabled).toBe(false);
    expect(getDaemonAutoUpgradeStatus().enabled).toBe(false);
  });
});
