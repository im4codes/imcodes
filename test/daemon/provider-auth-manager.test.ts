import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import {
  CODEBUDDY_BROWSER_ENVIRONMENT_VARIABLE,
  CODEBUDDY_ENVIRONMENT_VARIABLE,
  CODEBUDDY_NOOP_BROWSER_VALUE,
  CODEBUDDY_PROVIDER_IDS,
  CODEBUDDY_REGIONS,
} from '../../shared/codebuddy.js';
import { DOUBAO_CLI_PROVIDER_ID } from '../../shared/doubao-cli.js';
import {
  PROVIDER_AUTH_MSG,
  PROVIDER_AUTH_STATUS,
  QODER_CLI_AUTH_PROVIDER_ID,
  validateProviderAuthCancelMessage,
  validateProviderAuthStartMessage,
  validateProviderAuthStateMessage,
  type ProviderAuthStateMessage,
} from '../../shared/provider-auth.js';
import { TRAE_AUTH_ACCOUNT_TYPES, TRAE_CLI_PROVIDER_ID } from '../../shared/trae-cli.js';
import { prepareSpawnCommand, type ResolvedExecutable } from '../../src/agent/transport-paths.js';
import { PROVIDER_ERROR_CODES } from '../../src/agent/transport-provider.js';
import {
  ProviderAuthManager,
  extractLabeledUserCode,
  isSafeTempPngPath,
  sanitizeAuthErrorMessage,
  type ProviderAuthSpawnChild,
} from '../../src/daemon/provider-auth-manager.js';

class FakeChildProcess extends EventEmitter implements ProviderAuthSpawnChild {
  pid = 4242;
  stdinChunks: string[] = [];
  stdin = {
    write: (chunk: string) => {
      this.stdinChunks.push(chunk);
      return true;
    },
    end: () => {},
  };
  stdout = new PassThrough();
  stderr = new PassThrough();
  killed = false;
  exitCode: number | null = null;
  kill = vi.fn(() => {
    this.killed = true;
    return true;
  }) as unknown as ProviderAuthSpawnChild['kill'];

  finish(code: number | null): void {
    this.exitCode = code;
    this.emit('close', code);
  }
}

const VALID_PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('fake-png-body'),
]);

describe('ProviderAuthManager', () => {
  it('runs CodeBuddy China and International ACP authenticate flows and triggers post-auth refresh', async () => {
    const emitted: ProviderAuthStateMessage[] = [];
    const refreshed: string[] = [];
    const killed: ProviderAuthSpawnChild[] = [];
    const spawnRecords: Array<{ command: string; args: readonly string[]; env: NodeJS.ProcessEnv | undefined }> = [];
    const children: FakeChildProcess[] = [];

    const manager = new ProviderAuthManager({
      platform: 'darwin',
      env: { HOME: '/tmp/fake-home', PATH: '/usr/bin', [CODEBUDDY_BROWSER_ENVIRONMENT_VARIABLE]: '/usr/bin/open' },
      resolveBinary: () => '/usr/local/bin/codebuddy',
      prepareCommand: (bin, args) => ({ command: bin, args: [...args] }),
      spawnProcess: (command, args, opts) => {
        const child = new FakeChildProcess();
        children.push(child);
        spawnRecords.push({ command, args, env: opts.env });
        return child;
      },
      killTree: async (child) => {
        killed.push(child);
        (child as FakeChildProcess).finish(0);
      },
      sendState: (msg) => emitted.push(msg),
      onAuthSucceeded: (agentId) => { refreshed.push(agentId); },
    });

    // China -> methodId: 'internal'
    const cnInitial = manager.startAuth({ type: PROVIDER_AUTH_MSG.START, agentId: CODEBUDDY_PROVIDER_IDS.CHINA });
    expect(cnInitial.status).toBe(PROVIDER_AUTH_STATUS.STARTING);
    expect(spawnRecords[0].env?.[CODEBUDDY_ENVIRONMENT_VARIABLE]).toBe(CODEBUDDY_REGIONS.CHINA);
    expect(spawnRecords[0].env?.[CODEBUDDY_BROWSER_ENVIRONMENT_VARIABLE]).toBe(CODEBUDDY_NOOP_BROWSER_VALUE);

    const cnChild = children[0];
    await vi.waitFor(() => expect(cnChild.stdinChunks.length).toBeGreaterThanOrEqual(1));
    const initReq = JSON.parse(cnChild.stdinChunks[0]);
    expect(initReq.method).toBe('initialize');
    cnChild.stdout.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: initReq.id,
      result: { authMethods: [{ id: 'internal' }, { id: 'external' }] },
    })}\n`);

    await vi.waitFor(() => expect(cnChild.stdinChunks.length).toBeGreaterThanOrEqual(2));
    const authReq = JSON.parse(cnChild.stdinChunks[1]);
    expect(authReq).toMatchObject({ method: 'authenticate', params: { methodId: 'internal' } });

    cnChild.stdout.write(`${JSON.stringify({
      jsonrpc: '2.0',
      method: '_codebuddy.ai/authUrl',
      params: { authUrl: 'https://copilot.tencent.com/login?platform=CLI&code=cn1' },
    })}\n`);

    await vi.waitFor(() => {
      expect(emitted.some((m) => (
        m.agentId === CODEBUDDY_PROVIDER_IDS.CHINA
        && m.status === PROVIDER_AUTH_STATUS.AWAITING_USER
        && m.authUrl === 'https://copilot.tencent.com/login?platform=CLI&code=cn1'
      ))).toBe(true);
    });

    cnChild.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: authReq.id, result: {} })}\n`);
    const finalCn = await manager.waitForFlow(cnInitial.flowId);
    expect(finalCn?.status).toBe(PROVIDER_AUTH_STATUS.SUCCEEDED);
    expect(refreshed).toEqual([CODEBUDDY_PROVIDER_IDS.CHINA]);
    expect(killed).toContain(cnChild);

    // International -> methodId: 'external'
    const intlInitial = manager.startAuth({ type: PROVIDER_AUTH_MSG.START, agentId: CODEBUDDY_PROVIDER_IDS.INTERNATIONAL });
    expect(spawnRecords[1].env?.[CODEBUDDY_ENVIRONMENT_VARIABLE]).toBe(CODEBUDDY_REGIONS.INTERNATIONAL);
    expect(spawnRecords[1].env?.[CODEBUDDY_BROWSER_ENVIRONMENT_VARIABLE]).toBe(CODEBUDDY_NOOP_BROWSER_VALUE);
    const intlChild = children[1];
    await vi.waitFor(() => expect(intlChild.stdinChunks.length).toBeGreaterThanOrEqual(1));
    intlChild.stdout.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      result: { authMethods: [{ id: 'external' }] },
    })}\n`);
    await vi.waitFor(() => expect(intlChild.stdinChunks.length).toBeGreaterThanOrEqual(2));
    expect(JSON.parse(intlChild.stdinChunks[1])).toMatchObject({
      method: 'authenticate',
      params: { methodId: 'external' },
    });
    intlChild.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, result: {} })}\n`);
    const finalIntl = await manager.waitForFlow(intlInitial.flowId);
    expect(finalIntl?.status).toBe(PROVIDER_AUTH_STATUS.SUCCEEDED);
  });

  it('strips case-variant BROWSER and region env duplicates on Windows and overrides inherited browser on Linux', async () => {
    const winEnvs: Array<NodeJS.ProcessEnv | undefined> = [];
    const winChildren: FakeChildProcess[] = [];
    const winManager = new ProviderAuthManager({
      platform: 'win32',
      env: {
        USERPROFILE: 'C:\\Users\\alice',
        ComSpec: 'C:\\Windows\\System32\\cmd.exe',
        browser: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        Browser: 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
        codebuddy_internet_environment: CODEBUDDY_REGIONS.CHINA,
      },
      resolveBinary: () => 'C:\\npm\\codebuddy.cmd',
      prepareCommand: (bin, args) => ({ command: bin, args: [...args] }),
      spawnProcess: (_cmd, _args, opts) => {
        const child = new FakeChildProcess();
        winChildren.push(child);
        winEnvs.push(opts.env);
        return child;
      },
      killTree: async (child) => {
        (child as FakeChildProcess).finish(0);
      },
      sendState: () => {},
    });

    const winFlow = winManager.startAuth({ type: PROVIDER_AUTH_MSG.START, agentId: CODEBUDDY_PROVIDER_IDS.INTERNATIONAL });
    const winEnv = winEnvs[0] ?? {};
    expect(winEnv[CODEBUDDY_BROWSER_ENVIRONMENT_VARIABLE]).toBe(CODEBUDDY_NOOP_BROWSER_VALUE);
    expect(winEnv[CODEBUDDY_ENVIRONMENT_VARIABLE]).toBe(CODEBUDDY_REGIONS.INTERNATIONAL);
    expect(Object.keys(winEnv).filter((k) => k.toLowerCase() === CODEBUDDY_BROWSER_ENVIRONMENT_VARIABLE.toLowerCase())).toEqual([
      CODEBUDDY_BROWSER_ENVIRONMENT_VARIABLE,
    ]);
    expect(Object.keys(winEnv).filter((k) => k.toLowerCase() === CODEBUDDY_ENVIRONMENT_VARIABLE.toLowerCase())).toEqual([
      CODEBUDDY_ENVIRONMENT_VARIABLE,
    ]);
    await winManager.cancelAuth({ type: PROVIDER_AUTH_MSG.CANCEL, flowId: winFlow.flowId });

    // Linux overrides inherited BROWSER=xdg-open for CodeBuddy CN without affecting case-sensitive POSIX keys.
    const linuxEnvs: Array<NodeJS.ProcessEnv | undefined> = [];
    const linuxManager = new ProviderAuthManager({
      platform: 'linux',
      env: {
        HOME: '/home/alice',
        PATH: '/usr/bin',
        [CODEBUDDY_BROWSER_ENVIRONMENT_VARIABLE]: '/usr/bin/xdg-open',
      },
      resolveBinary: () => '/usr/local/bin/codebuddy',
      prepareCommand: (bin, args) => ({ command: bin, args: [...args] }),
      spawnProcess: (_cmd, _args, opts) => {
        const child = new FakeChildProcess();
        linuxEnvs.push(opts.env);
        return child;
      },
      killTree: async (child) => {
        (child as FakeChildProcess).finish(0);
      },
      sendState: () => {},
    });
    const linuxFlow = linuxManager.startAuth({ type: PROVIDER_AUTH_MSG.START, agentId: CODEBUDDY_PROVIDER_IDS.CHINA });
    expect(linuxEnvs[0]?.[CODEBUDDY_BROWSER_ENVIRONMENT_VARIABLE]).toBe(CODEBUDDY_NOOP_BROWSER_VALUE);
    expect(linuxEnvs[0]?.[CODEBUDDY_ENVIRONMENT_VARIABLE]).toBe(CODEBUDDY_REGIONS.CHINA);
    await linuxManager.cancelAuth({ type: PROVIDER_AUTH_MSG.CANCEL, flowId: linuxFlow.flowId });
  });

  it('extracts Doubao QR PNG safely for both Windows temp paths and POSIX paths while rejecting unsafe paths', async () => {
    const emitted: ProviderAuthStateMessage[] = [];
    const winTemp = 'C:\\Users\\alice\\AppData\\Local\\Temp';
    const winQrPath = `${winTemp}\\doubao-qr-123.png`;
    const unsafePath = 'C:\\Users\\alice\\.ssh\\secret.png';
    let child!: FakeChildProcess;

    const readCalls: string[] = [];
    const manager = new ProviderAuthManager({
      platform: 'win32',
      env: {
        TEMP: winTemp,
        LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local',
        ComSpec: 'C:\\Windows\\System32\\cmd.exe',
      },
      extraSafeTempDirs: [winTemp],
      resolveBinary: () => 'C:\\npm\\doubao.cmd',
      prepareCommand: (_bin, args, env, platform) => (
        prepareSpawnCommand({ executable: 'C:\\npm\\doubao.cmd', prependArgs: [] } as ResolvedExecutable, args, env, platform)
      ),
      spawnProcess: (_cmd, _args, opts) => {
        expect(opts.shell).toBe(false);
        expect(opts.windowsHide).toBe(true);
        expect(opts.detached).toBe(false);
        expect(opts.windowsVerbatimArguments).toBe(true);
        child = new FakeChildProcess();
        return child;
      },
      statFile: async () => ({ size: VALID_PNG_BYTES.length, isFile: () => true }),
      readFile: async (filePath) => {
        readCalls.push(filePath);
        return VALID_PNG_BYTES;
      },
      sendState: (msg) => emitted.push(msg),
      onAuthSucceeded: () => {},
    });

    const initial = manager.startAuth({ type: PROVIDER_AUTH_MSG.START, agentId: DOUBAO_CLI_PROVIDER_ID });
    child.stdout.write(`\x1b[32mScan QR at "${unsafePath}"\r\nPNG saved to "${winQrPath}"\r\nOr visit https://www.doubao.com/login?code=12\x1b[0m\r\n`);

    await vi.waitFor(() => {
      expect(emitted.some((m) => (
        m.status === PROVIDER_AUTH_STATUS.AWAITING_USER
        && m.qrImageDataUrl === `data:image/png;base64,${VALID_PNG_BYTES.toString('base64')}`
        && m.authUrl === 'https://www.doubao.com/login?code=12'
      ))).toBe(true);
    });
    expect(readCalls).toEqual([winQrPath]);
    expect(readCalls).not.toContain(unsafePath);

    child.finish(0);
    const done = await manager.waitForFlow(initial.flowId);
    expect(done?.status).toBe(PROVIDER_AUTH_STATUS.SUCCEEDED);

    // Temp path containment checks across POSIX and Windows
    expect(isSafeTempPngPath('/tmp/doubao-qr.png', 'linux', { TMPDIR: '/tmp' })).toBe(true);
    expect(isSafeTempPngPath('/etc/shadow.png', 'linux', { TMPDIR: '/tmp' })).toBe(false);
    expect(isSafeTempPngPath('C:\\Users\\alice\\AppData\\Local\\Temp\\..\\.ssh\\id.png', 'win32', { TEMP: winTemp })).toBe(false);
  });

  it('drives TRAE CLI login with CRLF/ANSI cleaning, Windows .cmd shim support, code submission, and Qoder CLI login', async () => {
    const emitted: ProviderAuthStateMessage[] = [];
    const spawnCalls: Array<{ cmd: string; args: readonly string[]; opts: Record<string, unknown> }> = [];
    const children: FakeChildProcess[] = [];

    const manager = new ProviderAuthManager({
      platform: 'win32',
      env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe', PATH: 'C:\\npm' },
      resolveBinary: (agentId) => (
        agentId === TRAE_CLI_PROVIDER_ID ? 'C:\\npm\\traecli.cmd' : 'C:\\Users\\alice\\.qoder\\bin\\qodercli\\qodercli.exe'
      ),
      prepareCommand: (bin, args, env, platform) => (
        prepareSpawnCommand({ executable: bin, prependArgs: [] } as ResolvedExecutable, args, env, platform)
      ),
      spawnProcess: (cmd, args, opts) => {
        spawnCalls.push({ cmd, args, opts: opts as unknown as Record<string, unknown> });
        const child = new FakeChildProcess();
        children.push(child);
        return child;
      },
      sendState: (msg) => emitted.push(msg),
      onAuthSucceeded: () => {},
    });

    // 1. TRAE CLI waits for accountType selection, then routes cleanly through cmd.exe /d /s /c with --personal
    const traeWaiting = manager.startAuth({ type: PROVIDER_AUTH_MSG.START, agentId: TRAE_CLI_PROVIDER_ID });
    expect(spawnCalls).toHaveLength(0);
    await vi.waitFor(() => {
      expect(emitted.some((m) => (
        m.agentId === TRAE_CLI_PROVIDER_ID
        && m.status === PROVIDER_AUTH_STATUS.AWAITING_USER
        && m.needsAccountType === true
      ))).toBe(true);
    });
    const traeStart = manager.startAuth({
      type: PROVIDER_AUTH_MSG.START,
      agentId: TRAE_CLI_PROVIDER_ID,
      accountType: TRAE_AUTH_ACCOUNT_TYPES.PERSONAL,
    });
    expect(traeStart?.flowId).toBe(traeWaiting?.flowId);
    expect(traeStart?.accountType).toBe(TRAE_AUTH_ACCOUNT_TYPES.PERSONAL);
    expect(traeStart?.needsAccountType).toBeUndefined();
    expect(spawnCalls[0].cmd).toBe('C:\\Windows\\System32\\cmd.exe');
    expect(spawnCalls[0].args.slice(0, 3)).toEqual(['/d', '/s', '/c']);
    expect(spawnCalls[0].args.join(' ')).toContain('--personal');
    expect(spawnCalls[0].opts.windowsHide).toBe(true);
    expect(spawnCalls[0].opts.shell).toBe(false);
    expect(spawnCalls[0].opts.detached).toBe(false);
    expect(spawnCalls[0].opts.windowsVerbatimArguments).toBe(true);

    const traeChild = children[0];
    traeChild.stdout.write('\x1b[36mOpen: https://console.enterprise.trae.cn/authorization?state=abc\x1b[0m\r\nPaste authorization code or callback URL to verify automatically:\r\n');
    await vi.waitFor(() => {
      expect(emitted.some((m) => (
        m.agentId === TRAE_CLI_PROVIDER_ID
        && m.status === PROVIDER_AUTH_STATUS.AWAITING_USER
        && m.authUrl === 'https://console.enterprise.trae.cn/authorization?state=abc'
        && m.needsCodeInput === true
      ))).toBe(true);
    });

    expect(manager.submitCode({
      type: PROVIDER_AUTH_MSG.SUBMIT_CODE,
      flowId: traeStart!.flowId,
      input: 'https://localhost:12345/callback?code=secret_code',
    })).toBe(true);
    expect(traeChild.stdinChunks).toEqual(['https://localhost:12345/callback?code=secret_code\n']);
    expect(emitted.some((m) => m.status === PROVIDER_AUTH_STATUS.COMPLETING)).toBe(true);

    traeChild.finish(0);
    const traeDone = await manager.waitForFlow(traeStart!.flowId);
    expect(traeDone?.status).toBe(PROVIDER_AUTH_STATUS.SUCCEEDED);

    // 2. Qoder CLI runs direct .exe without cmd.exe wrapper
    const qoderStart = manager.startAuth({ type: PROVIDER_AUTH_MSG.START, agentId: QODER_CLI_AUTH_PROVIDER_ID });
    expect(spawnCalls[1].cmd).toBe('C:\\Users\\alice\\.qoder\\bin\\qodercli\\qodercli.exe');
    expect(spawnCalls[1].args).toEqual(['login']);
    const qoderChild = children[1];
    qoderChild.stdout.write('Please open:\r\n  https://qoder.com/device/selectAccounts?nonce=123\r\n');
    await vi.waitFor(() => {
      expect(emitted.some((m) => (
        m.agentId === QODER_CLI_AUTH_PROVIDER_ID
        && m.status === PROVIDER_AUTH_STATUS.AWAITING_USER
        && m.authUrl === 'https://qoder.com/device/selectAccounts?nonce=123'
      ))).toBe(true);
    });
    qoderChild.finish(0);
    const qoderDone = await manager.waitForFlow(qoderStart.flowId);
    expect(qoderDone?.status).toBe(PROVIDER_AUTH_STATUS.SUCCEEDED);
  });

  it('deduplicates active flows, enforces auto-trigger cooldown after cancel, and kills process tree on cancel/timeout', async () => {
    let nowMs = 1_000_000;
    const emitted: ProviderAuthStateMessage[] = [];
    const killTreeCalls: Array<{ ownsProcessGroup?: boolean }> = [];
    const children: FakeChildProcess[] = [];

    const manager = new ProviderAuthManager({
      platform: 'linux',
      now: () => nowMs,
      autoCooldownMs: 10_000,
      flowTimeoutMs: 50,
      resolveBinary: () => '/usr/bin/traecli',
      prepareCommand: (bin, args) => ({ command: bin, args: [...args] }),
      spawnProcess: () => {
        const c = new FakeChildProcess();
        children.push(c);
        return c;
      },
      killTree: async (child, opts) => {
        killTreeCalls.push(opts ?? {});
        (child as FakeChildProcess).finish(null);
      },
      sendState: (msg) => emitted.push(msg),
      onAuthSucceeded: () => {},
    });

    // Non-capable provider and non-AUTH_FAILED error never trigger auto auth
    expect(manager.maybeStartAutoAuth('codex-sdk', { code: PROVIDER_ERROR_CODES.AUTH_FAILED })).toBeNull();
    expect(manager.maybeStartAutoAuth(TRAE_CLI_PROVIDER_ID, { code: PROVIDER_ERROR_CODES.RATE_LIMITED })).toBeNull();
    expect(children).toHaveLength(0);

    // Rapid repeated AUTH_FAILED only starts one active flow (waiting for account type until user picks one)
    const first = manager.maybeStartAutoAuth(TRAE_CLI_PROVIDER_ID, { code: PROVIDER_ERROR_CODES.AUTH_FAILED }, 'deck_s1');
    const second = manager.maybeStartAutoAuth(TRAE_CLI_PROVIDER_ID, { code: PROVIDER_ERROR_CODES.AUTH_FAILED }, 'deck_s1');
    expect(first?.flowId).toBeTruthy();
    expect(second?.flowId).toBe(first?.flowId);
    expect(children).toHaveLength(0);
    // Picking accountType spawns exactly one child on the same flowId.
    const launched = manager.startAuth({
      type: PROVIDER_AUTH_MSG.START,
      agentId: TRAE_CLI_PROVIDER_ID,
      accountType: TRAE_AUTH_ACCOUNT_TYPES.PERSONAL,
    });
    expect(launched?.flowId).toBe(first?.flowId);
    expect(children).toHaveLength(1);

    // Cancel invokes killProcessTree with ownsProcessGroup=true on POSIX and activates cooldown
    expect(await manager.cancelAuth({ type: PROVIDER_AUTH_MSG.CANCEL, flowId: first!.flowId })).toBe(true);
    expect(killTreeCalls).toEqual([{ ownsProcessGroup: true }]);
    expect(emitted.at(-1)?.status).toBe(PROVIDER_AUTH_STATUS.CANCELLED);

    // Within cooldown window -> suppressed for auto-trigger
    nowMs += 5_000;
    expect(manager.maybeStartAutoAuth(TRAE_CLI_PROVIDER_ID, { code: PROVIDER_ERROR_CODES.AUTH_FAILED })).toBeNull();

    // Past cooldown -> allowed, and timeout after launch kills child tree cleanly
    nowMs += 6_000;
    const third = manager.maybeStartAutoAuth(TRAE_CLI_PROVIDER_ID, { code: PROVIDER_ERROR_CODES.AUTH_FAILED });
    expect(third?.flowId).toBeTruthy();
    expect(third?.flowId).not.toBe(first?.flowId);
    manager.startAuth({
      type: PROVIDER_AUTH_MSG.START,
      agentId: TRAE_CLI_PROVIDER_ID,
      accountType: TRAE_AUTH_ACCOUNT_TYPES.PERSONAL,
    });
    const timedOut = await manager.waitForFlow(third!.flowId);
    expect(timedOut?.status).toBe(PROVIDER_AUTH_STATUS.FAILED);
    expect(timedOut?.error).toContain('timed out');
    expect(killTreeCalls).toHaveLength(2);

    // Sanitizer redacts query secrets/tokens in error text
    expect(sanitizeAuthErrorMessage('failed at https://example.com/auth?token=abc&code=123 Bearer supersecret')).toBe(
      'failed at https://example.com/auth?[redacted] [REDACTED]',
    );
  });

  it('rejects malformed or mismatched CANCEL flowId/agentId without cancelling active flow', async () => {
    expect(validateProviderAuthCancelMessage({
      type: PROVIDER_AUTH_MSG.CANCEL,
      flowId: 'bad flow!',
      agentId: TRAE_CLI_PROVIDER_ID,
    })).toBeNull();
    expect(validateProviderAuthCancelMessage({
      type: PROVIDER_AUTH_MSG.CANCEL,
      flowId: 'flow_1',
      agentId: 'codex-sdk',
    })).toBeNull();
    expect(validateProviderAuthCancelMessage({
      type: PROVIDER_AUTH_MSG.CANCEL,
      agentId: TRAE_CLI_PROVIDER_ID,
    })).toEqual({
      type: PROVIDER_AUTH_MSG.CANCEL,
      agentId: TRAE_CLI_PROVIDER_ID,
    });

    const child = new FakeChildProcess();
    const emitted: ProviderAuthStateMessage[] = [];
    const manager = new ProviderAuthManager({
      platform: 'linux',
      resolveBinary: () => '/usr/bin/traecli',
      prepareCommand: (bin, args) => ({ command: bin, args: [...args] }),
      spawnProcess: () => child,
      killTree: async (target) => {
        (target as FakeChildProcess).finish(null);
      },
      sendState: (msg) => emitted.push(msg),
      onAuthSucceeded: () => {},
    });

    const started = manager.startAuth({ type: PROVIDER_AUTH_MSG.START, agentId: TRAE_CLI_PROVIDER_ID });
    expect(await manager.cancelAuth({
      type: PROVIDER_AUTH_MSG.CANCEL,
      flowId: 'flow_wrong_id',
      agentId: TRAE_CLI_PROVIDER_ID,
    })).toBe(false);
    expect(await manager.cancelAuth({
      type: PROVIDER_AUTH_MSG.CANCEL,
      flowId: started.flowId,
      agentId: CODEBUDDY_PROVIDER_IDS.CHINA,
    })).toBe(false);
    expect(manager.getActiveFlow(TRAE_CLI_PROVIDER_ID)?.flowId).toBe(started.flowId);

    expect(await manager.cancelAuth({
      type: PROVIDER_AUTH_MSG.CANCEL,
      flowId: started!.flowId,
      agentId: TRAE_CLI_PROVIDER_ID,
    })).toBe(true);
    expect(emitted.at(-1)?.status).toBe(PROVIDER_AUTH_STATUS.CANCELLED);
    expect(emitted.at(-1)?.needsAccountType).toBeUndefined();
  });

  it('handles TRAE account-type picker (auto -> personal/enterprise), traecli 0.226.0 stderr prompt, legacy unknown-flag fallback, timeout, and validator sanitization', async () => {
    // Validator sanitization: strip invalid/injected/non-TRAE accountType & needsAccountType
    expect(validateProviderAuthStartMessage({
      type: PROVIDER_AUTH_MSG.START,
      agentId: TRAE_CLI_PROVIDER_ID,
      accountType: 'personal',
    })?.accountType).toBe(TRAE_AUTH_ACCOUNT_TYPES.PERSONAL);
    expect(validateProviderAuthStartMessage({
      type: PROVIDER_AUTH_MSG.START,
      agentId: TRAE_CLI_PROVIDER_ID,
      accountType: 'enterprise',
    })?.accountType).toBe(TRAE_AUTH_ACCOUNT_TYPES.ENTERPRISE);
    for (const bad of ['--foo', 'personal; calc', 123, null]) {
      expect(validateProviderAuthStartMessage({
        type: PROVIDER_AUTH_MSG.START,
        agentId: TRAE_CLI_PROVIDER_ID,
        accountType: bad,
      })?.accountType).toBeUndefined();
    }
    expect(validateProviderAuthStartMessage({
      type: PROVIDER_AUTH_MSG.START,
      agentId: CODEBUDDY_PROVIDER_IDS.CHINA,
      accountType: 'personal',
    })?.accountType).toBeUndefined();
    expect(validateProviderAuthStateMessage({
      type: PROVIDER_AUTH_MSG.STATE,
      flowId: 'flow_1',
      agentId: CODEBUDDY_PROVIDER_IDS.CHINA,
      status: PROVIDER_AUTH_STATUS.AWAITING_USER,
      needsAccountType: true,
      accountType: 'personal',
      updatedAt: 1,
    })).not.toHaveProperty('needsAccountType');
    expect(validateProviderAuthStateMessage({
      type: PROVIDER_AUTH_MSG.STATE,
      flowId: 'flow_1',
      agentId: TRAE_CLI_PROVIDER_ID,
      status: PROVIDER_AUTH_STATUS.AWAITING_USER,
      needsAccountType: true,
      accountType: 'personal',
      updatedAt: 1,
    })).toMatchObject({ needsAccountType: true, accountType: 'personal' });

    const spawnArgs: string[][] = [];
    const children: FakeChildProcess[] = [];
    const emitted: ProviderAuthStateMessage[] = [];
    const manager = new ProviderAuthManager({
      platform: 'linux',
      resolveBinary: () => '/usr/bin/traecli',
      prepareCommand: (bin, args) => ({ command: bin, args: [...args] }),
      spawnProcess: (_bin, args) => {
        spawnArgs.push([...args]);
        const child = new FakeChildProcess();
        children.push(child);
        return child;
      },
      sendState: (msg) => emitted.push(msg),
      onAuthSucceeded: () => {},
      flowTimeoutMs: 120,
      autoCooldownMs: 60_000,
    });

    // 1. Auto-triggered TRAE auth enters needsAccountType with 0 spawns; manual selection transitions immediately despite auto-cooldown.
    const autoWait = manager.maybeStartAutoAuth(TRAE_CLI_PROVIDER_ID, { code: PROVIDER_ERROR_CODES.AUTH_FAILED }, 'deck_t_brain');
    expect(spawnArgs).toHaveLength(0);
    await vi.waitFor(() => {
      expect(emitted.some((m) => m.flowId === autoWait?.flowId && m.needsAccountType === true)).toBe(true);
    });
    const personalStart = manager.startAuth({
      type: PROVIDER_AUTH_MSG.START,
      agentId: TRAE_CLI_PROVIDER_ID,
      trigger: 'manual',
      accountType: TRAE_AUTH_ACCOUNT_TYPES.PERSONAL,
    });
    expect(personalStart?.flowId).toBe(autoWait?.flowId);
    expect(personalStart?.needsAccountType).toBeUndefined();
    expect(personalStart?.accountType).toBe(TRAE_AUTH_ACCOUNT_TYPES.PERSONAL);
    expect(spawnArgs[0]).toEqual(['login', '--personal']);

    // Exact traecli 0.226.0 stderr prompt triggers authUrl + needsCodeInput without needsAccountType.
    children[0]!.stderr.write(
      'Opening personal sign-in in your browser. If your browser did not open, visit:\n'
      + 'https://www.trae.cn/authorization?state=s1&auth_type=code\n'
      + 'After authenticating, copy the code displayed in the browser and paste it below. If typing manually, press Enter to verify.\n',
    );
    await vi.waitFor(() => {
      expect(emitted.some((m) => (
        m.flowId === personalStart?.flowId
        && m.status === PROVIDER_AUTH_STATUS.AWAITING_USER
        && m.authUrl === 'https://www.trae.cn/authorization?state=s1&auth_type=code'
        && m.needsCodeInput === true
        && m.needsAccountType === undefined
        && m.accountType === TRAE_AUTH_ACCOUNT_TYPES.PERSONAL
      ))).toBe(true);
    });
    expect(manager.submitCode({ type: PROVIDER_AUTH_MSG.SUBMIT_CODE, flowId: personalStart!.flowId, input: 'code123' })).toBe(true);
    expect(children[0]!.stdinChunks).toEqual(['code123\n']);
    children[0]!.finish(0);
    expect((await manager.waitForFlow(personalStart!.flowId))?.status).toBe(PROVIDER_AUTH_STATUS.SUCCEEDED);

    // 2. Enterprise edition launches ['login', '--enterprise'], and legacy unknown-flag error before URL retries once with ['login'].
    const entStart = manager.startAuth({
      type: PROVIDER_AUTH_MSG.START,
      agentId: TRAE_CLI_PROVIDER_ID,
      accountType: TRAE_AUTH_ACCOUNT_TYPES.ENTERPRISE,
    });
    expect(spawnArgs[1]).toEqual(['login', '--enterprise']);
    children[1]!.stderr.write('error: unknown flag: --enterprise\n');
    children[1]!.finish(2);
    await vi.waitFor(() => expect(spawnArgs).toHaveLength(3));
    expect(spawnArgs[2]).toEqual(['login']);
    children[2]!.stderr.write('error: unknown flag: --enterprise\n');
    children[2]!.finish(2);
    expect((await manager.waitForFlow(entStart!.flowId))?.status).toBe(PROVIDER_AUTH_STATUS.FAILED);
    expect(spawnArgs).toHaveLength(3); // single-shot fallback only; never loops.

    // 3. Timeout while awaiting account type settles FAILED cleanly with no child spawned.
    const timedWait = manager.startAuth({ type: PROVIDER_AUTH_MSG.START, agentId: TRAE_CLI_PROVIDER_ID });
    const timedDone = await manager.waitForFlow(timedWait!.flowId);
    expect(timedDone?.status).toBe(PROVIDER_AUTH_STATUS.FAILED);
    expect(timedDone?.needsAccountType).toBeUndefined();
    expect(spawnArgs).toHaveLength(3);
  });

  it('settles FAILED on sync spawn throws after account-type selection and during legacy fallback without unhandledRejection, and keeps TRAE code prompt isolated from Qoder', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      // 1. Wait -> select personal -> first spawn throws EINVAL -> settles FAILED cleanly & picker can reopen.
      let spawnCount = 0;
      const children: FakeChildProcess[] = [];
      const emitted: ProviderAuthStateMessage[] = [];
      const manager = new ProviderAuthManager({
        platform: 'linux',
        resolveBinary: (agentId) => (agentId === QODER_CLI_AUTH_PROVIDER_ID ? '/usr/bin/qodercli' : '/usr/bin/traecli'),
        prepareCommand: (bin, args) => ({ command: bin, args: [...args] }),
        spawnProcess: (_bin, args) => {
          spawnCount += 1;
          if (spawnCount === 1) {
            throw new Error('spawn EINVAL');
          }
          if (spawnCount === 3 && args.length === 1 && args[0] === 'login') {
            throw new Error('spawn EACCES');
          }
          const child = new FakeChildProcess();
          children.push(child);
          return child;
        },
        sendState: (msg) => emitted.push(msg),
        onAuthSucceeded: () => {},
      });

      const wait1 = manager.startAuth({ type: PROVIDER_AUTH_MSG.START, agentId: TRAE_CLI_PROVIDER_ID });
      await vi.waitFor(() => expect(emitted.some((m) => m.flowId === wait1?.flowId && m.needsAccountType === true)).toBe(true));
      manager.startAuth({
        type: PROVIDER_AUTH_MSG.START,
        agentId: TRAE_CLI_PROVIDER_ID,
        accountType: TRAE_AUTH_ACCOUNT_TYPES.PERSONAL,
      });
      const failed1 = await manager.waitForFlow(wait1!.flowId);
      expect(failed1?.status).toBe(PROVIDER_AUTH_STATUS.FAILED);
      expect(failed1?.error).toContain('spawn EINVAL');
      expect(manager.getActiveFlow(TRAE_CLI_PROVIDER_ID)).toBeNull();

      // Reopening picker works immediately, and legacy fallback spawn throw settles FAILED cleanly.
      const wait2 = manager.startAuth({ type: PROVIDER_AUTH_MSG.START, agentId: TRAE_CLI_PROVIDER_ID });
      expect(wait2?.flowId).not.toBe(wait1?.flowId);
      await vi.waitFor(() => expect(emitted.some((m) => m.flowId === wait2?.flowId && m.needsAccountType === true)).toBe(true));
      manager.startAuth({
        type: PROVIDER_AUTH_MSG.START,
        agentId: TRAE_CLI_PROVIDER_ID,
        accountType: TRAE_AUTH_ACCOUNT_TYPES.ENTERPRISE,
      });
      await vi.waitFor(() => expect(children).toHaveLength(1));
      children[0]!.stderr.write('unknown flag: --enterprise\n');
      children[0]!.finish(2);
      const failed2 = await manager.waitForFlow(wait2!.flowId);
      expect(failed2?.status).toBe(PROVIDER_AUTH_STATUS.FAILED);
      expect(failed2?.error).toContain('spawn EACCES');
      expect(manager.getActiveFlow(TRAE_CLI_PROVIDER_ID)).toBeNull();

      // 2. TRAE alone enables needsCodeInput on the new prompt even before any URL arrives.
      const wait3 = manager.startAuth({
        type: PROVIDER_AUTH_MSG.START,
        agentId: TRAE_CLI_PROVIDER_ID,
        accountType: TRAE_AUTH_ACCOUNT_TYPES.PERSONAL,
      });
      await vi.waitFor(() => expect(children).toHaveLength(2));
      children[1]!.stderr.write('After authenticating, copy the code displayed in the browser and paste it below.\n');
      await vi.waitFor(() => {
        expect(emitted.some((m) => m.flowId === wait3?.flowId && m.needsCodeInput === true)).toBe(true);
      });
      expect(manager.submitCode({ type: PROVIDER_AUTH_MSG.SUBMIT_CODE, flowId: wait3!.flowId, input: 'trae-only-code' })).toBe(true);
      children[1]!.finish(0);
      expect((await manager.waitForFlow(wait3!.flowId))?.status).toBe(PROVIDER_AUTH_STATUS.SUCCEEDED);

      // 3. Qoder MUST NOT turn browser-copy instructions into needsCodeInput or register sendCode.
      const qoderStart = manager.startAuth({ type: PROVIDER_AUTH_MSG.START, agentId: QODER_CLI_AUTH_PROVIDER_ID });
      await vi.waitFor(() => expect(children).toHaveLength(3));
      children[2]!.stderr.write('https://qoder.com/device\nCopy the code below into the browser to sign in\n');
      await vi.waitFor(() => {
        expect(emitted.some((m) => m.flowId === qoderStart?.flowId && m.authUrl === 'https://qoder.com/device')).toBe(true);
      });
      expect(emitted.some((m) => m.flowId === qoderStart?.flowId && m.needsCodeInput === true)).toBe(false);
      expect(manager.submitCode({ type: PROVIDER_AUTH_MSG.SUBMIT_CODE, flowId: qoderStart!.flowId, input: 'should-fail' })).toBe(false);
      children[2]!.finish(0);
      expect((await manager.waitForFlow(qoderStart!.flowId))?.status).toBe(PROVIDER_AUTH_STATUS.SUCCEEDED);

      await new Promise((r) => setImmediate(r));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('extracts Qoder device userCode, strips userCode on terminal state, awaits onAuthSucceeded before SUCCEEDED, and re-emits snapshot on manual reopen', async () => {
    const events: string[] = [];
    const emitted: ProviderAuthStateMessage[] = [];
    const child = new FakeChildProcess();
    let resolveHook!: () => void;
    const hookGate = new Promise<void>((res) => { resolveHook = res; });

    const manager = new ProviderAuthManager({
      platform: 'darwin',
      resolveBinary: () => '/usr/local/bin/qodercli',
      prepareCommand: (bin, args) => ({ command: bin, args: [...args] }),
      spawnProcess: () => child,
      sendState: (msg) => {
        emitted.push(msg);
        events.push(`emit:${msg.status}`);
      },
      onAuthSucceeded: async () => {
        events.push('hook:start');
        await hookGate;
        events.push('hook:end');
      },
    });

    const started = manager.startAuth({
      type: PROVIDER_AUTH_MSG.START,
      agentId: QODER_CLI_AUTH_PROVIDER_ID,
      trigger: 'auto',
    });
    child.stdout.write('Open: https://qoder.com/device?auth_code=IGNORE_QUERY\r\nUser code: ABCD-5678\r\n');

    await vi.waitFor(() => {
      expect(emitted.some((m) => m.status === PROVIDER_AUTH_STATUS.AWAITING_USER && m.userCode === 'ABCD-5678')).toBe(true);
    });
    const awaiting = emitted.find((m) => m.status === PROVIDER_AUTH_STATUS.AWAITING_USER)!;
    expect(awaiting.needsCodeInput).toBeUndefined();
    expect(extractLabeledUserCode('https://example.com/auth?auth_code=SECRET_ONLY')).toBeUndefined();

    // Manual reopen of existing active flow re-emits the snapshot with updated sessionName
    const reopened = manager.startAuth({
      type: PROVIDER_AUTH_MSG.START,
      agentId: QODER_CLI_AUTH_PROVIDER_ID,
      sessionName: 'deck_q_manual',
      trigger: 'manual',
    });
    expect(reopened.flowId).toBe(started.flowId);
    expect(emitted.at(-1)?.sessionName).toBe('deck_q_manual');
    expect(emitted.at(-1)?.userCode).toBe('ABCD-5678');

    child.finish(0);
    await vi.waitFor(() => expect(events).toContain('hook:start'));
    expect(events).not.toContain('emit:succeeded');

    resolveHook();
    const done = await manager.waitForFlow(started.flowId);
    expect(done?.status).toBe(PROVIDER_AUTH_STATUS.SUCCEEDED);
    expect(done?.userCode).toBeUndefined();
    expect(done?.authUrl).toBeUndefined();
    expect(events.indexOf('hook:end')).toBeLessThan(events.indexOf('emit:succeeded'));
  });

  it('spawns Windows .bat shims via cmd.exe and invokes win32 killProcessTree with ownsProcessGroup=false on cancel and timeout', async () => {
    const spawnCalls: Array<{ cmd: string; args: readonly string[]; opts: Record<string, unknown> }> = [];
    const killCalls: Array<{ ownsProcessGroup?: boolean }> = [];
    const children: FakeChildProcess[] = [];

    const manager = new ProviderAuthManager({
      platform: 'win32',
      flowTimeoutMs: 40,
      env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe', PATH: 'C:\\npm' },
      resolveBinary: () => 'C:\\npm\\traecli.bat',
      prepareCommand: (bin, args, env, platform) => (
        prepareSpawnCommand({ executable: bin, prependArgs: [] } as ResolvedExecutable, args, env, platform)
      ),
      spawnProcess: (cmd, args, opts) => {
        spawnCalls.push({ cmd, args, opts: opts as unknown as Record<string, unknown> });
        const child = new FakeChildProcess();
        children.push(child);
        return child;
      },
      killTree: async (child, opts) => {
        killCalls.push(opts ?? {});
        (child as FakeChildProcess).finish(null);
      },
      sendState: () => {},
      onAuthSucceeded: () => {},
    });

    const first = manager.startAuth({
      type: PROVIDER_AUTH_MSG.START,
      agentId: TRAE_CLI_PROVIDER_ID,
      accountType: TRAE_AUTH_ACCOUNT_TYPES.PERSONAL,
    });
    expect(spawnCalls[0].cmd).toBe('C:\\Windows\\System32\\cmd.exe');
    expect(spawnCalls[0].opts.detached).toBe(false);
    expect(spawnCalls[0].opts.windowsHide).toBe(true);
    expect(spawnCalls[0].opts.shell).toBe(false);
    expect(spawnCalls[0].opts.windowsVerbatimArguments).toBe(true);

    expect(await manager.cancelAuth({ type: PROVIDER_AUTH_MSG.CANCEL, flowId: first!.flowId })).toBe(true);
    expect(killCalls).toEqual([{ ownsProcessGroup: false }]);

    const second = manager.startAuth({
      type: PROVIDER_AUTH_MSG.START,
      agentId: TRAE_CLI_PROVIDER_ID,
      accountType: TRAE_AUTH_ACCOUNT_TYPES.ENTERPRISE,
    });
    const timedOut = await manager.waitForFlow(second!.flowId);
    expect(timedOut?.status).toBe(PROVIDER_AUTH_STATUS.FAILED);
    expect(killCalls).toEqual([{ ownsProcessGroup: false }, { ownsProcessGroup: false }]);
  });

  it('suppresses auto-triggered login for 60s after successful login while keeping manual start working', async () => {
    let clock = 100_000;
    const children: FakeChildProcess[] = [];
    const manager = new ProviderAuthManager({
      platform: 'linux',
      now: () => clock,
      autoCooldownMs: 15_000,
      postSuccessAutoCooldownMs: 60_000,
      resolveBinary: () => '/usr/bin/codebuddy',
      prepareCommand: (bin, args) => ({ command: bin, args: [...args] }),
      spawnProcess: () => {
        const child = new FakeChildProcess();
        children.push(child);
        return child;
      },
      killTree: async (child) => {
        (child as FakeChildProcess).finish(0);
      },
      sendState: () => {},
      onAuthSucceeded: () => {},
    });

    const first = manager.maybeStartAutoAuth(
      CODEBUDDY_PROVIDER_IDS.CHINA,
      { code: PROVIDER_ERROR_CODES.AUTH_FAILED },
      'deck_cb_1',
    );
    expect(first).not.toBeNull();
    const child0 = children[0]!;
    await vi.waitFor(() => expect(child0.stdinChunks.length).toBeGreaterThanOrEqual(1));
    child0.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { authMethods: [{ id: 'internal' }] } })}\n`);
    await vi.waitFor(() => expect(child0.stdinChunks.length).toBeGreaterThanOrEqual(2));
    child0.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, result: {} })}\n`);
    const done0 = await manager.waitForFlow(first!.flowId);
    expect(done0?.status).toBe(PROVIDER_AUTH_STATUS.SUCCEEDED);

    // 20s after login (exceeds old 15s auto cooldown, inside 60s post-success window) ->
    // BOTH maybeStartAutoAuth AND direct startAuth(trigger: 'auto') MUST be suppressed!
    clock += 20_000;
    expect(manager.maybeStartAutoAuth(
      CODEBUDDY_PROVIDER_IDS.CHINA,
      { code: PROVIDER_ERROR_CODES.AUTH_FAILED },
      'deck_cb_1',
    )).toBeNull();
    expect(manager.startAuth({
      type: PROVIDER_AUTH_MSG.START,
      agentId: CODEBUDDY_PROVIDER_IDS.CHINA,
      trigger: 'auto',
    })).toBeNull();
    expect(children).toHaveLength(1);

    // Explicit manual start STILL works inside the 60s window!
    const manual = manager.startAuth({
      type: PROVIDER_AUTH_MSG.START,
      agentId: CODEBUDDY_PROVIDER_IDS.CHINA,
      trigger: 'manual',
    });
    expect(manual?.status).toBe(PROVIDER_AUTH_STATUS.STARTING);
    expect(children).toHaveLength(2);
    const child1 = children[1]!;
    await vi.waitFor(() => expect(child1.stdinChunks.length).toBeGreaterThanOrEqual(1));
    child1.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { authMethods: [{ id: 'internal' }] } })}\n`);
    await vi.waitFor(() => expect(child1.stdinChunks.length).toBeGreaterThanOrEqual(2));
    child1.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, result: {} })}\n`);
    await manager.waitForFlow(manual!.flowId);

    // After 60s post-success window, auto-trigger works again.
    clock += 60_000;
    const afterCooldown = manager.maybeStartAutoAuth(
      CODEBUDDY_PROVIDER_IDS.CHINA,
      { code: PROVIDER_ERROR_CODES.AUTH_FAILED },
      'deck_cb_1',
    );
    expect(afterCooldown).not.toBeNull();
    expect(children).toHaveLength(3);
    await manager.cancelAuth({ type: PROVIDER_AUTH_MSG.CANCEL, flowId: afterCooldown!.flowId });
  });

  it('skips destructive CodeBuddy ACP authenticate on auto-triggered flows when initialize reports authenticated: true', async () => {
    const children: FakeChildProcess[] = [];
    const manager = new ProviderAuthManager({
      platform: 'linux',
      resolveBinary: () => '/usr/bin/codebuddy',
      prepareCommand: (bin, args) => ({ command: bin, args: [...args] }),
      spawnProcess: () => {
        const child = new FakeChildProcess();
        children.push(child);
        return child;
      },
      killTree: async (child) => {
        (child as FakeChildProcess).finish(0);
      },
      sendState: () => {},
      onAuthSucceeded: () => {},
    });

    const autoFlow = manager.startAuth({
      type: PROVIDER_AUTH_MSG.START,
      agentId: CODEBUDDY_PROVIDER_IDS.CHINA,
      trigger: 'auto',
    });
    const child = children[0]!;
    await vi.waitFor(() => expect(child.stdinChunks.length).toBeGreaterThanOrEqual(1));
    child.stdout.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      result: { authenticated: true, authMethods: [{ id: 'internal' }] },
    })}\n`);

    const finalState = await manager.waitForFlow(autoFlow!.flowId);
    expect(finalState?.status).toBe(PROVIDER_AUTH_STATUS.SUCCEEDED);
    // Must NEVER send `authenticate` RPC (which would log out the valid session on CodeBuddy).
    expect(child.stdinChunks).toHaveLength(1);
    expect(JSON.parse(child.stdinChunks[0]!).method).toBe('initialize');
  });
});
