import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  resolveQoderStandaloneCliPath,
  resolveQoderStandaloneCliPathSync,
  unwrapWindowsQoderCliCandidate,
} from '../../src/agent/qoder-sdk-config.js';
import { detectInstalledAgents } from '../../src/agent/agent-availability.js';
import { QoderSdkProvider } from '../../src/agent/providers/qoder-sdk.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Qoder Windows PATH .cmd shim resolution', () => {
  it('unwraps valid npm .cmd shim to its JS entrypoint and skips invalid .cmd before a valid .exe', async () => {
    const dirValidShim = makeTempDir('imcodes-qoder-win-shim-');
    const jsEntry = path.join(dirValidShim, 'node_modules', '@qoder-ai', 'qodercli', 'dist', 'cli.js');
    mkdirSync(path.dirname(jsEntry), { recursive: true });
    writeFileSync(jsEntry, 'console.log("qoder");\n');
    const validCmd = path.join(dirValidShim, 'qodercli.cmd');
    writeFileSync(
      validCmd,
      '@ECHO off\r\n"%dp0%\\node.exe" "%dp0%\\node_modules\\@qoder-ai\\qodercli\\dist\\cli.js" %*\r\n',
    );

    const validEnv: NodeJS.ProcessEnv = { HOME: dirValidShim, Path: dirValidShim };
    expect(unwrapWindowsQoderCliCandidate(validCmd, validEnv, 'win32')).toBe(jsEntry);
    expect(resolveQoderStandaloneCliPathSync({ platform: 'win32', homeDir: dirValidShim, env: validEnv })).toBe(jsEntry);
    expect(await resolveQoderStandaloneCliPath({ platform: 'win32', homeDir: dirValidShim, env: validEnv })).toBe(jsEntry);

    // Broken .cmd shim BEFORE a valid .exe in PATH: must skip the broken .cmd and pick the .exe.
    const dirBadShim = makeTempDir('imcodes-qoder-win-bad-');
    const dirRealExe = makeTempDir('imcodes-qoder-win-exe-');
    const badCmd = path.join(dirBadShim, 'qodercli.cmd');
    writeFileSync(badCmd, '@ECHO off\r\necho broken wrapper\r\n');
    const realExe = path.join(dirRealExe, 'qodercli.exe');
    writeFileSync(realExe, 'MZfake');

    const fallbackEnv: NodeJS.ProcessEnv = { HOME: dirBadShim, Path: `${dirBadShim};${dirRealExe}` };
    expect(unwrapWindowsQoderCliCandidate(badCmd, fallbackEnv, 'win32')).toBeUndefined();
    expect(resolveQoderStandaloneCliPathSync({ platform: 'win32', homeDir: dirBadShim, env: fallbackEnv })).toBe(realExe);
    expect(await resolveQoderStandaloneCliPath({ platform: 'win32', homeDir: dirBadShim, env: fallbackEnv })).toBe(realExe);

    // Only broken .cmd shim on PATH: must report NOT installed (installable: true).
    const badOnlyEnv: NodeJS.ProcessEnv = { HOME: dirBadShim, Path: dirBadShim };
    expect(resolveQoderStandaloneCliPathSync({ platform: 'win32', homeDir: dirBadShim, env: badOnlyEnv })).toBeUndefined();
    const detected = await detectInstalledAgents({
      deps: {
        platform: 'win32',
        arch: 'x64',
        env: badOnlyEnv,
        homeDir: dirBadShim,
        imcodesHomeDir: path.join(dirBadShim, '.imcodes'),
        resolvePackageRoot: (pkg) => (pkg === '@qoder-ai/qoder-agent-sdk' ? '/fake/qoder-sdk' : null),
        isProviderConnected: () => false,
      },
    });
    expect(detected['qoder-sdk']?.installed).toBe(false);
    expect(detected['qoder-sdk']?.installable).toBe(true);

    // .cjs entrypoint is NOT matched by @qoder-ai/qoder-agent-sdk `we()`, so reject it.
    const dirCjs = makeTempDir('imcodes-qoder-win-cjs-');
    const cjsEntry = path.join(dirCjs, 'node_modules', '@qoder-ai', 'qodercli', 'dist', 'cli.cjs');
    mkdirSync(path.dirname(cjsEntry), { recursive: true });
    writeFileSync(cjsEntry, 'module.exports = {};\n');
    const cjsCmd = path.join(dirCjs, 'qodercli.cmd');
    writeFileSync(
      cjsCmd,
      '@ECHO off\r\n"%dp0%\\node.exe" "%dp0%\\node_modules\\@qoder-ai\\qodercli\\dist\\cli.cjs" %*\r\n',
    );
    expect(unwrapWindowsQoderCliCandidate(cjsCmd, { HOME: dirCjs, Path: dirCjs }, 'win32')).toBeUndefined();

    // End-to-end check: QoderSdkProvider.buildSendOptions passes unwrapped JS entrypoint (never raw .cmd).
    const origPlatform = process.platform;
    const origPath = process.env.PATH;
    const origPathUpper = process.env.Path;
    const origQoderCliPath = process.env.QODERCLI_PATH;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    delete process.env.QODERCLI_PATH;
    process.env.PATH = `${dirBadShim};${dirValidShim}`;
    delete process.env.Path;
    try {
      const provider = new QoderSdkProvider();
      const internals = provider as unknown as {
        sdk: Record<string, unknown>;
        packageMetadata: { bundledQoderCliPresent: boolean };
        buildSendOptions: (state: Record<string, unknown>, payload: Record<string, unknown>) => { options: { pathToQoderCLIExecutable?: string } };
      };
      internals.sdk = { accessTokenFromEnv: () => ({}), qodercliAuth: () => ({}) };
      internals.packageMetadata = { bundledQoderCliPresent: false };
      const built = internals.buildSendOptions(
        {
          routeId: 'q-win',
          cwd: dirValidShim,
          env: {},
          mcpStatus: { status: 'missing' },
          config: { authMode: 'qodercli', accessTokenEnvVar: 'QODER_PERSONAL_ACCESS_TOKEN', useWorkerRuntime: false },
          readiness: { sendReady: 'ready', reasons: [] },
        },
        { assembledMessage: 'hi', userMessage: 'hi', attachments: [], context: {} },
      );
      expect(built.options.pathToQoderCLIExecutable).toBe(jsEntry);

      // Explicit raw broken .cmd must NOT be forwarded into options.pathToQoderCLIExecutable.
      const builtBroken = internals.buildSendOptions(
        {
          routeId: 'q-win-bad',
          cwd: dirBadShim,
          env: {},
          mcpStatus: { status: 'missing' },
          config: { authMode: 'qodercli', accessTokenEnvVar: 'QODER_PERSONAL_ACCESS_TOKEN', useWorkerRuntime: false, pathToQoderCLIExecutable: badCmd },
          readiness: { sendReady: 'ready', reasons: [] },
        },
        { assembledMessage: 'hi', userMessage: 'hi', attachments: [], context: {} },
      );
      expect(builtBroken.options.pathToQoderCLIExecutable).toBeUndefined();
    } finally {
      Object.defineProperty(process, 'platform', { value: origPlatform });
      if (origPath === undefined) delete process.env.PATH; else process.env.PATH = origPath;
      if (origPathUpper === undefined) delete process.env.Path; else process.env.Path = origPathUpper;
      if (origQoderCliPath === undefined) delete process.env.QODERCLI_PATH; else process.env.QODERCLI_PATH = origQoderCliPath;
    }
  });
});
