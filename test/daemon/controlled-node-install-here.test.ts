import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { CONTROLLED_NODE_INSTALL_DOWNLOAD_TIMEOUT_MESSAGE } from '../../shared/controlled-node-install.js';
import { REMOTE_DESKTOP_LOGIN_SCREEN_ERROR } from '../../shared/remote-desktop-login-screen.js';
import {
  controlledNodeInstallHereTarget,
  installControlledNodeHere,
  runControlledNodeInstallScriptAsAdmin,
  type ControlledNodeAdminRunOutcome,
} from '../../src/daemon/controlled-node-install-here.js';

const INSTALL_CODE = 'ABCDEFGHJKMN';
const SCRIPT = '#!/bin/sh\n# IM.codes controlled-node installer.\nimcodes_install() { :; }\nimcodes_install\n';
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function root(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'imcodes-install-here-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const credential = (serverUrl = 'https://example.test') => async () => ({
  serverUrl,
  serverId: 'server_1',
  token: 'token_1',
});

function serving(body = SCRIPT, status = 200) {
  return vi.fn(async () => new Response(body, { status }));
}

describe('controlledNodeInstallHereTarget', () => {
  it('names the artifact each Linux and macOS computer needs', () => {
    expect(controlledNodeInstallHereTarget('linux', 'x64')).toEqual({ os: 'linux', arch: 'x64' });
    expect(controlledNodeInstallHereTarget('darwin', 'arm64')).toEqual({ os: 'mac', arch: 'universal' });
    expect(controlledNodeInstallHereTarget('darwin', 'x64')).toEqual({ os: 'mac', arch: 'universal' });
  });

  it('offers nothing where no artifact exists, and leaves Windows to its own install', () => {
    expect(controlledNodeInstallHereTarget('linux', 'arm64')).toBeNull();
    expect(controlledNodeInstallHereTarget('win32', 'x64')).toBeNull();
  });
});

describe('installControlledNodeHere', () => {
  it('runs the install code\'s script from this daemon\'s own server as administrator', async () => {
    const dir = await root();
    const fetchImpl = serving();
    const ran: Array<{ platform: string; script: string; body: string }> = [];
    const failure = await installControlledNodeHere({
      installCode: INSTALL_CODE,
      platform: 'linux',
      root: dir,
      loadCredential: credential(),
      fetchImpl: fetchImpl as unknown as typeof fetch,
      runAsAdmin: async (platform, script) => {
        ran.push({ platform, script, body: readFileSync(script, 'utf8') });
        return 'ok';
      },
    });

    expect(failure).toBeNull();
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [URL, RequestInit];
    expect(String(url)).toBe(`https://example.test/i/${INSTALL_CODE}`);
    // A root-executed script is never taken from a redirect.
    expect(init.redirect).toBe('error');
    expect(ran).toEqual([{ platform: 'linux', script: expect.stringMatching(/install-[0-9a-f]{16}\.sh$/), body: SCRIPT }]);
    // Nothing that ran as root is left lying around.
    expect(existsSync(ran[0]!.script)).toBe(false);
    expect(readdirSync(join(dir, 'node-install'))).toEqual([]);
  });

  it('reports an unbound daemon rather than guessing a server', async () => {
    const fetchImpl = serving();
    const failure = await installControlledNodeHere({
      installCode: INSTALL_CODE,
      platform: 'linux',
      root: await root(),
      loadCredential: async () => null,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      runAsAdmin: async () => 'ok',
    });
    expect(failure).toBe(REMOTE_DESKTOP_LOGIN_SCREEN_ERROR.NOT_BOUND);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('never runs anything that is not the installer script', async () => {
    for (const fetchImpl of [serving(SCRIPT, 404), serving('<html>not a script</html>')]) {
      const runAsAdmin = vi.fn(async (): Promise<ControlledNodeAdminRunOutcome> => 'ok');
      const failure = await installControlledNodeHere({
        installCode: INSTALL_CODE,
        platform: 'linux',
        root: await root(),
        loadCredential: credential(),
        fetchImpl: fetchImpl as unknown as typeof fetch,
        runAsAdmin,
      });
      expect(failure).toBe(REMOTE_DESKTOP_LOGIN_SCREEN_ERROR.DOWNLOAD_FAILED);
      expect(runAsAdmin).not.toHaveBeenCalled();
    }
  });

  it('refuses a cleartext server that is not a local development one', async () => {
    const fetchImpl = serving();
    const failure = await installControlledNodeHere({
      installCode: INSTALL_CODE,
      platform: 'linux',
      root: await root(),
      loadCredential: credential('http://example.test'),
      fetchImpl: fetchImpl as unknown as typeof fetch,
      runAsAdmin: async () => 'ok',
    });
    expect(failure).toBe(REMOTE_DESKTOP_LOGIN_SCREEN_ERROR.DOWNLOAD_FAILED);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('says why the administrator step did not happen', async () => {
    const expected: Array<[ControlledNodeAdminRunOutcome, string]> = [
      ['admin_required', REMOTE_DESKTOP_LOGIN_SCREEN_ERROR.ADMIN_REQUIRED],
      ['declined', REMOTE_DESKTOP_LOGIN_SCREEN_ERROR.ELEVATION_DECLINED],
      ['failed', REMOTE_DESKTOP_LOGIN_SCREEN_ERROR.INSTALL_FAILED],
    ];
    for (const [outcome, error] of expected) {
      const failure = await installControlledNodeHere({
        installCode: INSTALL_CODE,
        platform: 'darwin',
        root: await root(),
        loadCredential: credential(),
        fetchImpl: serving() as unknown as typeof fetch,
        runAsAdmin: async () => outcome,
      });
      expect(failure).toBe(error);
    }
  });

  it('announces the download and the administrator step, in that order', async () => {
    const states: string[] = [];
    await installControlledNodeHere({
      installCode: INSTALL_CODE,
      platform: 'linux',
      root: await root(),
      loadCredential: credential(),
      fetchImpl: serving() as unknown as typeof fetch,
      runAsAdmin: async () => 'ok',
      onState: (state) => { states.push(state); },
    });
    expect(states).toEqual(['downloading', 'elevating']);
  });
});

describe('runControlledNodeInstallScriptAsAdmin', () => {
  function recorder(results: Record<string, 'ok' | Error>) {
    const calls: Array<{ file: string; args: readonly string[] }> = [];
    const run = async (file: string, args: readonly string[]) => {
      calls.push({ file, args });
      const result = results[`${file} ${args[1] ?? args[0]}`] ?? results[file];
      if (result instanceof Error) throw result;
    };
    return { calls, run };
  }

  it('executes /bin/sh directly without sudo when running as root', async () => {
    const { calls, run } = recorder({ '/bin/sh': 'ok' });
    expect(await runControlledNodeInstallScriptAsAdmin('linux', '/tmp/install.sh', run, true)).toBe('ok');
    expect(calls).toEqual([{ file: '/bin/sh', args: ['/tmp/install.sh'] }]);
  });

  it('installs silently where this user may sudo without a password', async () => {
    const { calls, run } = recorder({ '/usr/bin/sudo': 'ok' });
    expect(await runControlledNodeInstallScriptAsAdmin('linux', '/tmp/install.sh', run, false)).toBe('ok');
    expect(calls).toEqual([
      { file: '/usr/bin/sudo', args: ['-n', 'true'] },
      { file: '/usr/bin/sudo', args: ['-n', '/bin/sh', '/tmp/install.sh'] },
    ]);
  });

  it('reports a failed installer as failed, not as a missing password', async () => {
    const { run } = recorder({ '/usr/bin/sudo true': 'ok', '/usr/bin/sudo /bin/sh': new Error('exit 1') });
    expect(await runControlledNodeInstallScriptAsAdmin('linux', '/tmp/install.sh', run, false)).toBe('failed');
  });

  it('on Linux, asks for the password to be typed there rather than hanging on a prompt', async () => {
    const { calls, run } = recorder({ '/usr/bin/sudo': new Error('a password is required') });
    expect(await runControlledNodeInstallScriptAsAdmin('linux', '/tmp/install.sh', run, false)).toBe('admin_required');
    expect(calls).toHaveLength(1);
  });

  it('on macOS, raises the system administrator prompt with the script as an argument', async () => {
    const { calls, run } = recorder({ '/usr/bin/sudo': new Error('a password is required'), '/usr/bin/osascript': 'ok' });
    expect(await runControlledNodeInstallScriptAsAdmin('darwin', "/tmp/it's here.sh", run, false)).toBe('ok');
    const prompt = calls[1]!;
    expect(prompt.file).toBe('/usr/bin/osascript');
    expect(prompt.args.at(-1)).toBe("/tmp/it's here.sh");
    // The path is never spliced into the AppleScript source.
    expect(prompt.args.slice(0, -1).join(' ')).not.toContain('here.sh');
  });

  it('on macOS, reports a cancelled prompt as declined without logging a failure', async () => {
    const cancelled = Object.assign(new Error('osascript failed'), { stderr: 'execution error: User canceled. (-128)' });
    const { run } = recorder({ '/usr/bin/sudo': new Error('a password is required'), '/usr/bin/osascript': cancelled });
    const log = { warn: vi.fn() };
    expect(await runControlledNodeInstallScriptAsAdmin('darwin', '/tmp/install.sh', run, false, log)).toBe('declined');
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('logs strict allowlist failure metadata from real execFile stderr without leaking ticket fields, script body, or raw error text', async () => {
    const runRealSh: (file: string, args: readonly string[], timeoutMs: number) => Promise<void> = (file, args, timeoutMs) =>
      new Promise((resolve, reject) => {
        execFile(file, [...args], { timeout: timeoutMs }, (error, stdout, stderr) => {
          if (error) reject(Object.assign(error, { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }));
          else resolve();
        });
      });

    // Subprocess writes script text, real ticket= form arg, imcodes_code=, JSON secret, AND known failure tag, exiting 7
    const failingScriptPath = join(await root(), 'emit-secret-failure.sh');
    const scriptBody = [
      '#!/bin/sh',
      "imcodes_code='REAL_INSTALL_CODE_888'",
      'printf "IM.codes: installing...\\n"',
      'echo "imcodes_code=\'REAL_INSTALL_CODE_888\' --data-urlencode ticket=REAL_TICKET_SECRET_999" >&2',
      'echo \'#!/bin/sh\\nimcodes_install() { curl --data-urlencode "ticket=REAL_TICKET_SECRET_999"; }\' >&2',
      'echo \'{"enrollToken":"SECRET_ENROLL_TOK","token":"SECRET_NODE_TOK"}\' >&2',
      'echo "IM.codes: downloaded binary checksum mismatch; refusing to execute." >&2',
      'exit 7',
      '',
    ].join('\n');
    const { writeFile } = await import('node:fs/promises');
    await writeFile(failingScriptPath, scriptBody, { mode: 0o700 });

    const logKnown = { warn: vi.fn() };
    expect(await runControlledNodeInstallScriptAsAdmin('linux', failingScriptPath, runRealSh, true, logKnown)).toBe('failed');
    expect(logKnown.warn).toHaveBeenCalledTimes(1);
    const [metaKnown, msgKnown] = logKnown.warn.mock.calls[0]!;
    expect(msgKnown).toMatch(/failed/i);
    expect(metaKnown).toEqual({
      platform: 'linux',
      elevation: 'root',
      exitCode: 7,
      errnoCode: null,
      signal: null,
      killed: false,
      installStage: 'checksum_verify',
      failureCode: 'binary_checksum_mismatch',
      redeemHttpStatus: null,
    });
    const serializedKnown = JSON.stringify(logKnown.warn.mock.calls);
    for (const forbidden of [
      'REAL_TICKET_SECRET_999',
      'REAL_INSTALL_CODE_888',
      'SECRET_ENROLL_TOK',
      'SECRET_NODE_TOK',
      'imcodes_install',
      'imcodes_code',
      'ticket=',
      '#!/bin/sh',
      'Command failed',
    ]) {
      expect(serializedKnown).not.toContain(forbidden);
    }

    // Also test unrecognized stderr from real subprocess: raw stderr/error.message must STILL never appear
    const unknownScriptPath = join(await root(), 'emit-unknown-secret.sh');
    await writeFile(
      unknownScriptPath,
      '#!/bin/sh\necho "IM.codes: installing..."\necho "custom secret failure ticket=UNSEEN_TICKET_123 imcodes_code=\'UNSEEN_CODE_456\'" >&2\nexit 19\n',
      { mode: 0o700 },
    );
    const logUnknown = { warn: vi.fn() };
    expect(await runControlledNodeInstallScriptAsAdmin('linux', unknownScriptPath, runRealSh, true, logUnknown)).toBe('failed');
    expect(logUnknown.warn).toHaveBeenCalledTimes(1);
    expect(logUnknown.warn.mock.calls[0]![0]).toEqual({
      platform: 'linux',
      elevation: 'root',
      exitCode: 19,
      errnoCode: null,
      signal: null,
      killed: false,
      installStage: 'node_install',
      failureCode: 'unknown_failure',
      redeemHttpStatus: null,
    });
    expect(JSON.stringify(logUnknown.warn.mock.calls)).not.toContain('UNSEEN_TICKET_123');
    expect(JSON.stringify(logUnknown.warn.mock.calls)).not.toContain('UNSEEN_CODE_456');

    // Also verify enrollment_redeem_failed HTTP status extraction on sudo path
    const sudoFail = Object.assign(new Error('Command failed: ticket=RAW_S'), {
      code: 1,
      stderr: 'imcodes-node: enrollment_redeem_failed:410:secret_payload',
    });
    const { run: sudoRun } = recorder({ '/usr/bin/sudo true': 'ok', '/usr/bin/sudo /bin/sh': sudoFail });
    const logSudo = { warn: vi.fn() };
    expect(await runControlledNodeInstallScriptAsAdmin('linux', '/tmp/install.sh', sudoRun, false, logSudo)).toBe('failed');
    expect(logSudo.warn.mock.calls[0]![0]).toEqual({
      platform: 'linux',
      elevation: 'sudo',
      exitCode: 1,
      errnoCode: null,
      signal: null,
      killed: false,
      installStage: 'node_install',
      failureCode: 'enrollment_redeem_failed',
      redeemHttpStatus: 410,
    });
    expect(JSON.stringify(logSudo.warn.mock.calls)).not.toContain('RAW_S');
    expect(JSON.stringify(logSudo.warn.mock.calls)).not.toContain('secret_payload');
  });

  it.each([
    ['payload_download', 'payload_download_timeout', CONTROLLED_NODE_INSTALL_DOWNLOAD_TIMEOUT_MESSAGE.PAYLOAD],
    ['binary_download', 'binary_download_timeout', CONTROLLED_NODE_INSTALL_DOWNLOAD_TIMEOUT_MESSAGE.BINARY],
  ])('diagnoses %s timeouts through sudo without logging subprocess output', async (installStage, failureCode, marker) => {
    const error = Object.assign(new Error('Command failed: ticket=fixture-ticket'), {
      code: 1,
      stderr: `curl: (28) requested imcodes_code=fixture-install-code\n${marker}\n`,
      stdout: 'IM.codes: downloading...\ntoken=fixture-download-token',
    });
    const { run } = recorder({ '/usr/bin/sudo true': 'ok', '/usr/bin/sudo /bin/sh': error });
    const log = { warn: vi.fn() };

    expect(await runControlledNodeInstallScriptAsAdmin('linux', '/tmp/install.sh', run, false, log)).toBe('failed');
    expect(log.warn.mock.calls).toEqual([[
      {
        platform: 'linux',
        elevation: 'sudo',
        exitCode: 1,
        errnoCode: null,
        signal: null,
        killed: false,
        installStage,
        failureCode,
        redeemHttpStatus: null,
      },
      'controlled-node install script failed',
    ]]);
  });

  it('logs download validation failure strictly via allowlisted fields without leaking installCode', async () => {
    const log = { warn: vi.fn() };
    const failure = await installControlledNodeHere({
      installCode: 'SECRET_INSTALL_CODE_XYZ',
      platform: 'linux',
      root: await root(),
      loadCredential: credential(),
      fetchImpl: serving('not-a-script', 502) as unknown as typeof fetch,
      runAsAdmin: async () => 'ok',
      log,
    });
    expect(failure).toBe(REMOTE_DESKTOP_LOGIN_SCREEN_ERROR.DOWNLOAD_FAILED);
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn.mock.calls[0]![0]).toEqual({
      platform: 'linux',
      installStage: 'script_download',
      failureCode: 'http_error',
      httpStatus: 502,
    });
    expect(JSON.stringify(log.warn.mock.calls[0])).not.toContain('SECRET_INSTALL_CODE_XYZ');
  });
});
