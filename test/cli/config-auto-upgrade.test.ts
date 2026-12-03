import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const cleanupDirs: string[] = [];

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeIsolatedHome(): { home: string; imcodesHome: string; configPath: string } {
  const home = mkdtempSync(join(tmpdir(), 'imcodes-auto-upgrade-cli-'));
  cleanupDirs.push(home);
  const imcodesHome = join(home, '.imcodes');
  return { home, imcodesHome, configPath: join(imcodesHome, 'config.yaml') };
}

function runCli(
  args: string[],
  envOverrides: Record<string, string | undefined>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((done) => {
    const env = { ...process.env };
    for (const [k, v] of Object.entries(envOverrides)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
    const child = execFile(
      process.execPath,
      ['--import', 'tsx', resolve('src/index.ts'), ...args],
      { env, timeout: 60_000 },
      (error, stdout, stderr) => {
        done({
          code: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
          stdout,
          stderr,
        });
      },
    );
    child.stdin?.end();
  });
}

describe('imcodes config auto-upgrade CLI', () => {
  it('defaults bare subcommand to status and toggles off/on in isolated IMCODES_HOME', async () => {
    const { home, imcodesHome, configPath } = makeIsolatedHome();
    const baseEnv = {
      HOME: home,
      USERPROFILE: home,
      IMCODES_HOME: imcodesHome,
      IMCODES_DISABLE_AUTO_UPGRADE: undefined,
    };

    const bare = await runCli(['config', 'auto-upgrade'], baseEnv);
    expect(bare.code).toBe(0);
    expect(bare.stdout).toContain('Auto-upgrade: on');
    expect(bare.stdout).toContain(configPath);
    expect(existsSync(configPath)).toBe(false);

    const off = await runCli(['config', 'auto-upgrade', 'off'], baseEnv);
    expect(off.code).toBe(0);
    expect(off.stdout).toContain('daemon.autoUpgrade = false');
    expect(readFileSync(configPath, 'utf8')).toContain('autoUpgrade: false');

    const jsonOff = await runCli(['config', 'auto-upgrade', 'status', '--json'], baseEnv);
    expect(jsonOff.code).toBe(0);
    expect(JSON.parse(jsonOff.stdout.trim())).toEqual({
      enabled: false,
      configured: false,
      disabledByEnv: false,
      configPath,
    });

    const on = await runCli(['config', 'auto-upgrade', 'on'], baseEnv);
    expect(on.code).toBe(0);
    expect(on.stdout).toContain('daemon.autoUpgrade = true');
    expect(readFileSync(configPath, 'utf8')).toContain('autoUpgrade: true');
  }, 120_000);

  it('warns explicitly when IMCODES_DISABLE_AUTO_UPGRADE overrides config.yaml', async () => {
    const { home, imcodesHome, configPath } = makeIsolatedHome();
    const env = {
      HOME: home,
      USERPROFILE: home,
      IMCODES_HOME: imcodesHome,
      IMCODES_DISABLE_AUTO_UPGRADE: '1',
    };

    const on = await runCli(['config', 'auto-upgrade', 'on'], env);
    expect(on.code).toBe(0);
    expect(on.stdout).toContain('IMCODES_DISABLE_AUTO_UPGRADE');
    expect(on.stdout).toContain('effective: off');
    expect(readFileSync(configPath, 'utf8')).toContain('autoUpgrade: true');

    const status = await runCli(['config', 'auto-upgrade', 'status', '--json'], env);
    expect(status.code).toBe(0);
    expect(JSON.parse(status.stdout.trim())).toEqual({
      enabled: false,
      configured: true,
      disabledByEnv: true,
      configPath,
    });

    const trueEnvStatus = await runCli(['config', 'auto-upgrade', 'status', '--json'], {
      ...env,
      IMCODES_DISABLE_AUTO_UPGRADE: 'true',
    });
    expect(trueEnvStatus.code).toBe(0);
    expect(JSON.parse(trueEnvStatus.stdout.trim())).toEqual({
      enabled: false,
      configured: true,
      disabledByEnv: true,
      configPath,
    });

    // Values outside the shared env helper contract ('1', 'true') must remain enabled.
    const yesEnvStatus = await runCli(['config', 'auto-upgrade', 'status', '--json'], {
      ...env,
      IMCODES_DISABLE_AUTO_UPGRADE: 'yes',
    });
    expect(yesEnvStatus.code).toBe(0);
    expect(JSON.parse(yesEnvStatus.stdout.trim())).toEqual({
      enabled: true,
      configured: true,
      disabledByEnv: false,
      configPath,
    });
  }, 120_000);

  it('prints help and rejects invalid or extra arguments without touching config.yaml', async () => {
    const { home, imcodesHome, configPath } = makeIsolatedHome();
    mkdirSync(imcodesHome, { recursive: true });
    writeFileSync(configPath, 'daemon:\n  autoUpgrade: false\n', 'utf8');
    const env = {
      HOME: home,
      USERPROFILE: home,
      IMCODES_HOME: imcodesHome,
      IMCODES_DISABLE_AUTO_UPGRADE: undefined,
    };

    const help = await runCli(['config', 'auto-upgrade', '--help'], env);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain('on');
    expect(help.stdout).toContain('off');
    expect(help.stdout).toContain('status');
    expect(help.stdout).toContain('IMCODES_DISABLE_AUTO_UPGRADE=1 or true');
    expect(help.stdout).toContain('without restarting');
    expect(help.stdout).toContain('Manual upgrades remain available');
    expect(help.stdout).not.toContain('yes/on');

    const invalid = await runCli(['config', 'auto-upgrade', 'bogus'], env);
    expect(invalid.code).not.toBe(0);
    expect(`${invalid.stdout}${invalid.stderr}`).toContain('on, off, status');

    const extra = await runCli(['config', 'auto-upgrade', 'on', 'extra'], env);
    expect(extra.code).not.toBe(0);

    expect(readFileSync(configPath, 'utf8')).toBe('daemon:\n  autoUpgrade: false\n');
  }, 120_000);
});
