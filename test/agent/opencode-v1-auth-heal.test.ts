import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OpenCodeV1CliProvider, openCodeV1RuntimeHooks } from '../../src/agent/providers/opencode-v1-compat.js';
import { resetOpenCodeCliCache } from '../../src/agent/providers/opencode-cli.js';
import { DEFAULT_OPENCODE_MODEL_ID } from '../../src/shared/models/options.js';
import { PROVIDER_ERROR_CODES } from '../../src/agent/transport-provider.js';

function createAsyncQueue<T>() {
  const items: T[] = [];
  const waiters: Array<(value: IteratorResult<T>) => void> = [];
  let closed = false;
  return {
    push(item: T) {
      if (closed) return;
      const waiter = waiters.shift();
      if (waiter) waiter({ value: item, done: false });
      else items.push(item);
    },
    close() {
      closed = true;
      while (waiters.length > 0) waiters.shift()!({ value: undefined as any, done: true });
    },
    stream: {
      [Symbol.asyncIterator](): AsyncIterator<T> {
        return {
          next() {
            if (items.length > 0) return Promise.resolve({ value: items.shift()!, done: false });
            if (closed) return Promise.resolve({ value: undefined as any, done: true });
            return new Promise<IteratorResult<T>>((resolve) => waiters.push(resolve));
          },
          return() {
            closed = true;
            while (waiters.length > 0) waiters.shift()!({ value: undefined as any, done: true });
            return Promise.resolve({ value: undefined as any, done: true });
          },
        };
      },
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeFakeExecutable(dir: string, name: string, script = '#!/bin/sh\necho "1.18.4"\n'): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, script, 'utf8');
  chmodSync(file, 0o755);
  return file;
}

describe('OpenCodeV1CliProvider expired API key self-healing', () => {
  const tempDirs: string[] = [];
  const originalV1Start = openCodeV1RuntimeHooks.start;
  let savedXdg: string | undefined;
  let savedOpenCodeApiKey: string | undefined;

  function mkTemp(prefix = 'oc-v1-heal-'): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  function writeTempAuthStore(xdgDir: string, content: unknown): string {
    const storeDir = join(xdgDir, 'opencode');
    mkdirSync(storeDir, { recursive: true });
    const authPath = join(storeDir, 'auth.json');
    const serialized = typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`;
    writeFileSync(authPath, serialized, { encoding: 'utf8', mode: 0o600 });
    chmodSync(authPath, 0o600);
    return authPath;
  }

  function makeV1Harness(options?: {
    withInstanceDispose?: boolean;
    paidClaudeBeforeHeal?: boolean;
  }) {
    const queues: Array<ReturnType<typeof createAsyncQueue<Record<string, any>>>> = [];
    const promptCalls: Array<Record<string, any>> = [];
    let paidClaudeAvailable = options?.paidClaudeBeforeHeal ?? false;
    let sessionSeq = 0;

    const client: any = {
      session: {
        create: vi.fn(async () => ({ data: { id: `oc-v1-heal-ses-${++sessionSeq}`, title: 'heal-test' } })),
        get: vi.fn(async (opts?: { path?: { id?: string } }) => ({ data: { id: opts?.path?.id ?? 'oc-v1-heal-ses-1' } })),
        list: vi.fn(async () => ({ data: [] })),
        message: vi.fn(async () => ({ data: null })),
        messages: vi.fn(async () => ({ data: [] })),
        prompt: vi.fn(async () => ({ data: {} })),
        promptAsync: vi.fn(async (opts: Record<string, any>) => {
          promptCalls.push(opts);
          return { data: undefined };
        }),
        abort: vi.fn(async () => ({ data: true })),
      },
      provider: {
        list: vi.fn(async () => ({
          data: {
            connected: ['opencode', 'minimax'],
            default: { opencode: 'big-pickle', minimax: 'MiniMax-M2.5' },
            all: [
              {
                id: 'opencode',
                name: 'OpenCode Zen',
                models: {
                  ...(paidClaudeAvailable ? { 'paid-claude': { id: 'paid-claude', name: 'Paid Claude' } } : {}),
                  'big-pickle': { id: 'big-pickle', name: 'Big Pickle', limit: { context: 200_000 } },
                },
              },
              {
                id: 'minimax',
                name: 'MiniMax',
                models: {
                  'MiniMax-M2.5': { id: 'MiniMax-M2.5', name: 'MiniMax M2.5' },
                },
              },
            ],
          },
        })),
      },
      event: {
        subscribe: vi.fn(async () => {
          const q = createAsyncQueue<Record<string, any>>();
          queues.push(q);
          return { stream: q.stream };
        }),
      },
      postSessionIdPermissionsPermissionId: vi.fn(async () => ({ data: true })),
    };

    if (options?.withInstanceDispose) {
      let startCalls = 0;
      client.instance = {
        dispose: vi.fn(async () => ({ data: true })),
      };
      openCodeV1RuntimeHooks.start = vi.fn(async (opts) => {
        startCalls += 1;
        const myQueues: Array<ReturnType<typeof createAsyncQueue<Record<string, any>>>> = [];
        // On session runtime reconnect (#3+: connect=1, createSession=2, restartSessionRuntime=3),
        // simulate fresh server process reading the cleaned auth store (paid-claude gone, big-pickle intact).
        if (startCalls >= 3) {
          paidClaudeAvailable = false;
        }
        opts.signal.addEventListener('abort', () => {
          myQueues.forEach((q) => q.close());
        }, { once: true });
        const scopedClient = {
          ...client,
          event: {
            subscribe: vi.fn(async () => {
              const q = createAsyncQueue<Record<string, any>>();
              queues.push(q);
              myQueues.push(q);
              return { stream: q.stream };
            }),
          },
        };
        return {
          client: scopedClient,
          server: {
            url: `http://127.0.0.1:${42900 + startCalls}`,
            close: vi.fn(async () => {
              myQueues.forEach((q) => q.close());
            }),
          },
        };
      });
    } else {
      openCodeV1RuntimeHooks.start = vi.fn(async (opts) => {
        opts.signal.addEventListener('abort', () => {
          queues.forEach((q) => q.close());
        }, { once: true });
        return {
          client,
          server: {
            url: 'http://127.0.0.1:42900',
            close: vi.fn(async () => {
              queues.forEach((q) => q.close());
            }),
          },
        };
      });
    }

    return {
      client,
      promptCalls,
      getActiveQueue: () => queues.at(-1)!,
      getAllQueues: () => queues,
      setPaidClaudeAvailable: (val: boolean) => { paidClaudeAvailable = val; },
    };
  }

  beforeEach(() => {
    resetOpenCodeCliCache();
    savedXdg = process.env.XDG_DATA_HOME;
    savedOpenCodeApiKey = process.env.OPENCODE_API_KEY;
    delete process.env.OPENCODE_API_KEY;
  });

  afterEach(() => {
    openCodeV1RuntimeHooks.start = originalV1Start;
    if (savedXdg === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = savedXdg;
    if (savedOpenCodeApiKey === undefined) delete process.env.OPENCODE_API_KEY;
    else process.env.OPENCODE_API_KEY = savedOpenCodeApiKey;
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('auto-removes only stored opencode api credential on session.error 401 api_key_expired, preserves siblings & 0o600, disposes runtime, ignores stale events, and retries once', async () => {
    const root = mkTemp();
    const xdg = join(root, 'xdg');
    const authPath = writeTempAuthStore(xdg, {
      opencode: { type: 'api', key: 'sk-expired-v1-secret-111' },
      minimax: { type: 'api', key: 'sk-keep-minimax' },
      'minimax-coding-plan': { type: 'api', key: 'sk-keep-coding-plan' },
    });
    const v1Bin = makeFakeExecutable(join(root, 'bin'), 'opencode');
    const h = makeV1Harness({ withInstanceDispose: true, paidClaudeBeforeHeal: true });

    const provider = new OpenCodeV1CliProvider({
      binaryPath: v1Bin,
      env: { ...process.env, XDG_DATA_HOME: xdg },
    });
    const completes: string[] = [];
    const errors: any[] = [];
    const infos: any[] = [];
    const statuses: any[] = [];
    provider.onComplete((_sid, msg) => completes.push(msg.content));
    provider.onError((_sid, err) => errors.push(err));
    provider.onSessionInfo((_sid, info) => infos.push(info));
    provider.onStatus((_sid, st) => statuses.push(st));

    await provider.connect({ binaryPath: v1Bin });
    const routeId = await provider.createSession({
      sessionKey: 'v1-heal-ses-err',
      cwd: root,
      agentId: 'opencode/paid-claude',
    });
    await provider.send(routeId, 'hello v1 heal');

    const firstPromptId = h.promptCalls[0]!.body.messageID as string;
    const firstQueue = h.getActiveQueue();

    firstQueue.push({
      type: 'message.updated',
      properties: {
        info: {
          id: 'msg-asst-attempt1',
          sessionID: 'oc-v1-heal-ses-1',
          parentID: firstPromptId,
          role: 'assistant',
          providerID: 'opencode',
          modelID: 'paid-claude',
        },
      },
    });
    firstQueue.push({
      type: 'session.error',
      properties: {
        sessionID: 'oc-v1-heal-ses-1',
        error: {
          name: 'APIError',
          data: {
            message: 'API key expired',
            statusCode: 401,
            responseBody: '{"error":{"type":"api_key_expired","message":"API key expired"}}',
          },
        },
      },
    });
    // Back-to-back stale idle & duplicate error from attempt 1 must not corrupt healing
    firstQueue.push({ type: 'session.status', properties: { sessionID: 'oc-v1-heal-ses-1', status: { type: 'idle' } } });
    firstQueue.push({ type: 'session.idle', properties: { sessionID: 'oc-v1-heal-ses-1' } });

    await vi.waitFor(() => expect(h.promptCalls).toHaveLength(2));

    // Only opencode removed; sibling providers and 0o600 permissions preserved
    const updatedStore = JSON.parse(readFileSync(authPath, 'utf8'));
    expect(updatedStore).toEqual({
      minimax: { type: 'api', key: 'sk-keep-minimax' },
      'minimax-coding-plan': { type: 'api', key: 'sk-keep-coding-plan' },
    });
    expect(statSync(authPath).mode & 0o777).toBe(0o600);
    expect(openCodeV1RuntimeHooks.start).toHaveBeenCalledTimes(3);
    expect(statuses.some((s) => s.status === 'retrying' && /clearing credential/i.test(s.label ?? ''))).toBe(true);
    expect(infos.at(-1)?.model).toBe(DEFAULT_OPENCODE_MODEL_ID);
    expect(h.promptCalls[1]!.body.model).toEqual({ providerID: 'opencode', modelID: 'big-pickle' });
    expect(h.promptCalls[1]!.body.messageID).not.toBe(firstPromptId);

    // Late stale events from attempt 1 on the new stream must be ignored cleanly
    const retryQueue = h.getActiveQueue();
    retryQueue.push({
      type: 'message.updated',
      properties: {
        info: {
          id: 'msg-asst-attempt1',
          sessionID: 'oc-v1-heal-ses-1',
          parentID: firstPromptId,
          role: 'assistant',
          error: { name: 'APIError', data: { statusCode: 401, message: 'api_key_expired' } },
        },
      },
    });
    retryQueue.push({
      type: 'message.part.updated',
      properties: {
        part: { id: 'p-stale', sessionID: 'oc-v1-heal-ses-1', messageID: 'msg-asst-attempt1', type: 'text', text: 'STALE_TEXT' },
      },
    });

    // Attempt 2 completes cleanly
    const retryPromptId = h.promptCalls[1]!.body.messageID as string;
    retryQueue.push({
      type: 'message.updated',
      properties: {
        info: {
          id: 'msg-asst-attempt2',
          sessionID: 'oc-v1-heal-ses-1',
          parentID: retryPromptId,
          role: 'assistant',
          providerID: 'opencode',
          modelID: 'big-pickle',
          finish: 'stop',
        },
      },
    });
    retryQueue.push({
      type: 'message.part.updated',
      properties: {
        part: { id: 'p-healed', sessionID: 'oc-v1-heal-ses-1', messageID: 'msg-asst-attempt2', type: 'text', text: 'Healed cleanly' },
      },
    });
    retryQueue.push({ type: 'session.idle', properties: { sessionID: 'oc-v1-heal-ses-1' } });

    await vi.waitFor(() => expect(completes).toEqual(['Healed cleanly']));
    expect(errors).toEqual([]);
    await provider.disconnect();
  });

  it('heals via message.updated info.error and via synchronous/async promptAsync rejection', async () => {
    const root = mkTemp();
    const xdg = join(root, 'xdg');
    const authPath = writeTempAuthStore(xdg, {
      opencode: { type: 'api', key: 'sk-expired-msg-err' },
      minimax: { type: 'api', key: 'sk-keep-minimax' },
    });
    process.env.XDG_DATA_HOME = xdg;
    const v1Bin = makeFakeExecutable(join(root, 'bin'), 'opencode');
    const h = makeV1Harness({ withInstanceDispose: false, paidClaudeBeforeHeal: false });

    const provider = new OpenCodeV1CliProvider({ binaryPath: v1Bin });
    const completes: string[] = [];
    const errors: any[] = [];
    provider.onComplete((_sid, msg) => completes.push(msg.content));
    provider.onError((_sid, err) => errors.push(err));
    await provider.connect({ binaryPath: v1Bin });

    // Case 1: message.updated info.error (uses process.env.XDG_DATA_HOME fallback)
    const route1 = await provider.createSession({
      sessionKey: 'v1-heal-msg-err',
      cwd: root,
      agentId: DEFAULT_OPENCODE_MODEL_ID,
    });
    await provider.send(route1, 'trigger via message.updated');
    const firstMsgId = h.promptCalls[0]!.body.messageID as string;
    const q = h.getActiveQueue();
    q.push({
      type: 'message.updated',
      properties: {
        info: {
          id: 'msg-fail-msg-err',
          sessionID: 'oc-v1-heal-ses-1',
          parentID: firstMsgId,
          role: 'assistant',
          providerID: 'opencode',
          modelID: 'big-pickle',
          error: { status: 401, code: 'api_key_expired', message: 'API key expired' },
        },
      },
    });
    await vi.waitFor(() => expect(h.promptCalls).toHaveLength(2));
    expect(JSON.parse(readFileSync(authPath, 'utf8'))).toEqual({ minimax: { type: 'api', key: 'sk-keep-minimax' } });

    q.push({
      type: 'message.updated',
      properties: {
        info: {
          id: 'msg-ok-2',
          sessionID: 'oc-v1-heal-ses-1',
          parentID: h.promptCalls[1]!.body.messageID,
          role: 'assistant',
          providerID: 'opencode',
          modelID: 'big-pickle',
        },
      },
    });
    q.push({
      type: 'message.part.updated',
      properties: { part: { id: 'p-2', sessionID: 'oc-v1-heal-ses-1', messageID: 'msg-ok-2', type: 'text', text: 'Recovered via msg.updated' } },
    });
    q.push({ type: 'session.idle', properties: { sessionID: 'oc-v1-heal-ses-1' } });
    await vi.waitFor(() => expect(completes).toEqual(['Recovered via msg.updated']));

    // Case 2: promptAsync throws 401 api_key_expired directly during send()
    writeTempAuthStore(xdg, {
      opencode: { type: 'api', key: 'sk-expired-prompt-throw' },
      minimax: { type: 'api', key: 'sk-keep-minimax' },
    });
    let failFirstPrompt = true;
    h.client.session.promptAsync.mockImplementation(async (opts: Record<string, any>) => {
      h.promptCalls.push(opts);
      if (failFirstPrompt) {
        failFirstPrompt = false;
        throw { status: 401, code: 'api_key_expired', providerID: 'opencode', message: 'API key expired' };
      }
      return { data: undefined };
    });

    await provider.send(route1, 'trigger via prompt throw');
    expect(h.promptCalls).toHaveLength(4);
    expect(JSON.parse(readFileSync(authPath, 'utf8'))).toEqual({ minimax: { type: 'api', key: 'sk-keep-minimax' } });

    q.push({
      type: 'message.updated',
      properties: {
        info: {
          id: 'msg-ok-3',
          sessionID: 'oc-v1-heal-ses-1',
          parentID: h.promptCalls[3]!.body.messageID,
          role: 'assistant',
          providerID: 'opencode',
          modelID: 'big-pickle',
        },
      },
    });
    q.push({
      type: 'message.part.updated',
      properties: { part: { id: 'p-3', sessionID: 'oc-v1-heal-ses-1', messageID: 'msg-ok-3', type: 'text', text: 'Recovered prompt throw' } },
    });
    q.push({ type: 'session.idle', properties: { sessionID: 'oc-v1-heal-ses-1' } });
    await vi.waitFor(() => expect(completes).toEqual(['Recovered via msg.updated', 'Recovered prompt throw']));
    expect(errors).toEqual([]);
    await provider.disconnect();
  });

  it('preserves stored auth.json when OPENCODE_API_KEY env var is set, reports env error accurately, and redacts secret', async () => {
    const root = mkTemp();
    const xdg = join(root, 'xdg');
    const envSecret = 'sk-env-secret-should-never-leak-999';
    const initialStore = {
      opencode: { type: 'api', key: 'sk-stored-untouched-111' },
      minimax: { type: 'api', key: 'sk-keep-mm' },
    };
    const authPath = writeTempAuthStore(xdg, initialStore);
    const v1Bin = makeFakeExecutable(join(root, 'bin'), 'opencode');
    const h = makeV1Harness();

    const provider = new OpenCodeV1CliProvider({
      binaryPath: v1Bin,
      env: { ...process.env, XDG_DATA_HOME: xdg, OPENCODE_API_KEY: envSecret },
    });
    const errors: any[] = [];
    provider.onError((_sid, err) => errors.push(err));
    await provider.connect({ binaryPath: v1Bin });
    const routeId = await provider.createSession({ sessionKey: 'v1-env-set', cwd: root, agentId: DEFAULT_OPENCODE_MODEL_ID });
    await provider.send(routeId, 'hello env');

    h.getActiveQueue().push({
      type: 'session.error',
      properties: {
        sessionID: 'oc-v1-heal-ses-1',
        error: { status: 401, code: 'api_key_expired', message: `API key expired (${envSecret})` },
      },
    });

    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(errors[0].code).toBe(PROVIDER_ERROR_CODES.AUTH_FAILED);
    expect(errors[0].recoverable).toBe(false);
    expect(errors[0].message).toContain('OPENCODE_API_KEY');
    expect(errors[0].message).not.toContain(envSecret);
    expect(JSON.parse(readFileSync(authPath, 'utf8'))).toEqual(initialStore);
    expect(h.promptCalls).toHaveLength(1);
    await provider.disconnect();
  });

  it('never touches auth.json for third-party provider 401, oauth credentials, mid-turn updated keys, or partial assistant output', async () => {
    const root = mkTemp();
    const xdg = join(root, 'xdg');
    const v1Bin = makeFakeExecutable(join(root, 'bin'), 'opencode');

    // 1. Third-party provider (minimax)
    const store1 = { opencode: { type: 'api', key: 'sk-oc-keep' }, minimax: { type: 'api', key: 'sk-mm-exp' } };
    const authPath = writeTempAuthStore(xdg, store1);
    const h = makeV1Harness();
    const provider = new OpenCodeV1CliProvider({ binaryPath: v1Bin, env: { ...process.env, XDG_DATA_HOME: xdg } });
    const errors: any[] = [];
    provider.onError((_sid, err) => errors.push(err));
    await provider.connect({ binaryPath: v1Bin });

    const rMm = await provider.createSession({ sessionKey: 'v1-mm', cwd: root, agentId: 'minimax/MiniMax-M2.5' });
    await provider.send(rMm, 'hi minimax');
    h.getActiveQueue().push({
      type: 'session.error',
      properties: { sessionID: 'oc-v1-heal-ses-1', error: { status: 401, code: 'api_key_expired', message: 'API key expired' } },
    });
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(errors[0].code).toBe(PROVIDER_ERROR_CODES.AUTH_FAILED);
    expect(errors[0].message).not.toContain('OPENCODE_API_KEY');
    expect(JSON.parse(readFileSync(authPath, 'utf8'))).toEqual(store1);
    expect(h.promptCalls).toHaveLength(1);

    // 2. OAuth credential is never deleted & secrets stay redacted
    const oauthStore = {
      opencode: { type: 'oauth', refresh: 'rt-secret-keep-123', access: 'at-secret-keep-456' },
      minimax: { type: 'api', key: 'sk-mm' },
    };
    writeTempAuthStore(xdg, oauthStore);
    const rOauth = await provider.createSession({ sessionKey: 'v1-oauth', fresh: true, cwd: root, agentId: DEFAULT_OPENCODE_MODEL_ID });
    await provider.send(rOauth, 'hi oauth');
    h.getActiveQueue().push({
      type: 'session.error',
      properties: { sessionID: 'oc-v1-heal-ses-2', error: { status: 401, code: 'api_key_expired', message: 'oauth expired at-secret-keep-456' } },
    });
    await vi.waitFor(() => expect(errors).toHaveLength(2));
    expect(errors[1].code).toBe(PROVIDER_ERROR_CODES.AUTH_FAILED);
    expect(errors[1].message).toContain('oauth');
    expect(errors[1].message).not.toContain('at-secret-keep-456');
    expect(errors[1].message).not.toContain('rt-secret-keep-123');
    expect(JSON.parse(readFileSync(authPath, 'utf8'))).toEqual(oauthStore);
    expect(h.promptCalls).toHaveLength(2);

    // 3. Mid-turn updated api key in auth.json is preserved (never clobbered), then retried once cleanly
    writeTempAuthStore(xdg, { opencode: { type: 'api', key: 'sk-old-pre-turn' }, minimax: { type: 'api', key: 'sk-mm' } });
    const completes: string[] = [];
    provider.onComplete((_sid, msg) => completes.push(msg.content));
    const rUpdated = await provider.createSession({ sessionKey: 'v1-midturn', fresh: true, cwd: root, agentId: DEFAULT_OPENCODE_MODEL_ID });
    await provider.send(rUpdated, 'hi midturn');
    // Simulate user updating auth.json mid-turn before error lands
    writeTempAuthStore(xdg, { opencode: { type: 'api', key: 'sk-user-fresh-new-key' }, minimax: { type: 'api', key: 'sk-mm' } });
    h.getActiveQueue().push({
      type: 'session.error',
      properties: { sessionID: 'oc-v1-heal-ses-3', error: { status: 401, code: 'api_key_expired', message: 'API key expired' } },
    });
    await vi.waitFor(() => expect(h.promptCalls).toHaveLength(4));
    expect(JSON.parse(readFileSync(authPath, 'utf8'))).toEqual({
      opencode: { type: 'api', key: 'sk-user-fresh-new-key' },
      minimax: { type: 'api', key: 'sk-mm' },
    });
    h.getActiveQueue().push({
      type: 'message.updated',
      properties: { info: { id: 'm-fresh', sessionID: 'oc-v1-heal-ses-3', parentID: h.promptCalls[3]!.body.messageID, role: 'assistant' } },
    });
    h.getActiveQueue().push({
      type: 'message.part.updated',
      properties: { part: { id: 'p-fresh', sessionID: 'oc-v1-heal-ses-3', messageID: 'm-fresh', type: 'text', text: 'Used fresh key' } },
    });
    h.getActiveQueue().push({ type: 'session.idle', properties: { sessionID: 'oc-v1-heal-ses-3' } });
    await vi.waitFor(() => expect(completes).toEqual(['Used fresh key']));

    // 4. Partial assistant output already emitted -> does NOT delete cred or retry
    const storePartial = { opencode: { type: 'api', key: 'sk-partial-keep' }, minimax: { type: 'api', key: 'sk-mm' } };
    writeTempAuthStore(xdg, storePartial);
    await provider.send(rUpdated, 'hi partial');
    h.getActiveQueue().push({
      type: 'message.updated',
      properties: { info: { id: 'm-partial', sessionID: 'oc-v1-heal-ses-3', parentID: h.promptCalls[4]!.body.messageID, role: 'assistant' } },
    });
    h.getActiveQueue().push({
      type: 'message.part.updated',
      properties: { part: { id: 'p-part', sessionID: 'oc-v1-heal-ses-3', messageID: 'm-partial', type: 'text', text: 'Partial chunk' } },
    });
    h.getActiveQueue().push({
      type: 'session.error',
      properties: { sessionID: 'oc-v1-heal-ses-3', error: { status: 401, code: 'api_key_expired', message: 'API key expired' } },
    });
    await vi.waitFor(() => expect(errors).toHaveLength(3));
    expect(JSON.parse(readFileSync(authPath, 'utf8'))).toEqual(storePartial);
    expect(h.promptCalls).toHaveLength(5);

    await provider.disconnect();
  });

  it('caps auto-retry at 1 per turn, preserves malformed auth.json, and aborts mid-heal cancellation without orphan retry', async () => {
    const root = mkTemp();
    const xdg = join(root, 'xdg');
    const authPath = writeTempAuthStore(xdg, { opencode: { type: 'api', key: 'sk-cap-1' } });
    const v1Bin = makeFakeExecutable(join(root, 'bin'), 'opencode');
    const h = makeV1Harness();
    const provider = new OpenCodeV1CliProvider({ binaryPath: v1Bin, env: { ...process.env, XDG_DATA_HOME: xdg } });
    const errors: any[] = [];
    provider.onError((_sid, err) => errors.push(err));
    await provider.connect({ binaryPath: v1Bin });

    // 1. Retry also fails with 401 -> strictly 1 retry (2 prompt calls total) and actionable stored-auth message
    const r1 = await provider.createSession({ sessionKey: 'v1-cap', cwd: root, agentId: DEFAULT_OPENCODE_MODEL_ID });
    await provider.send(r1, 'cap check');
    h.getActiveQueue().push({
      type: 'session.error',
      properties: { sessionID: 'oc-v1-heal-ses-1', error: { status: 401, code: 'api_key_expired', message: 'api_key_expired sk-cap-1' } },
    });
    await vi.waitFor(() => expect(h.promptCalls).toHaveLength(2));
    h.getActiveQueue().push({
      type: 'session.error',
      properties: { sessionID: 'oc-v1-heal-ses-1', error: { status: 401, code: 'api_key_expired', message: 'api_key_expired still fails' } },
    });
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(errors[0].code).toBe(PROVIDER_ERROR_CODES.AUTH_FAILED);
    expect(errors[0].recoverable).toBe(false);
    expect(errors[0].message).toContain('auth.json');
    expect(errors[0].message).not.toContain('sk-cap-1');
    expect(h.promptCalls).toHaveLength(2);

    // 2. Malformed auth.json is preserved untouched without crashing
    const malformed = '{not-valid-json';
    writeTempAuthStore(xdg, malformed);
    await provider.send(r1, 'malformed check');
    h.getActiveQueue().push({
      type: 'session.error',
      properties: { sessionID: 'oc-v1-heal-ses-1', error: { status: 401, code: 'api_key_expired', message: 'api_key_expired' } },
    });
    await vi.waitFor(() => expect(errors).toHaveLength(2));
    expect(errors[1].code).toBe(PROVIDER_ERROR_CODES.AUTH_FAILED);
    expect(readFileSync(authPath, 'utf8')).toBe(malformed);
    expect(h.promptCalls).toHaveLength(3);

    // 3. Cancel mid-heal (while provider.list is pending) aborts cleanly without orphan retry
    writeTempAuthStore(xdg, { opencode: { type: 'api', key: 'sk-cancel-check' } });
    const listGate = deferred<any>();
    await provider.send(r1, 'cancel mid-heal');
    h.client.provider.list.mockImplementationOnce(() => listGate.promise);
    h.getActiveQueue().push({
      type: 'session.error',
      properties: { sessionID: 'oc-v1-heal-ses-1', error: { status: 401, code: 'api_key_expired', message: 'api_key_expired' } },
    });
    await vi.waitFor(() => expect(h.client.provider.list).toHaveBeenCalledTimes(3));
    await provider.cancel(r1);
    listGate.resolve({
      data: {
        connected: ['opencode'],
        default: { opencode: 'big-pickle' },
        all: [{ id: 'opencode', name: 'OpenCode', models: { 'big-pickle': { id: 'big-pickle', name: 'Big Pickle' } } }],
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(h.promptCalls).toHaveLength(4);
    expect(errors[2].code).toBe(PROVIDER_ERROR_CODES.CANCELLED);

    await provider.disconnect();
  });

  it('real opencode 1.18.4 CLI clears expired stored opencode key, reloads instance auth cache, and retries anonymously (zero LLM call)', async () => {
    const realBin = existsSync('/opt/homebrew/bin/opencode')
      ? '/opt/homebrew/bin/opencode'
      : '/home/dev/.opencode/bin/opencode';
    if (!existsSync(realBin)) return;

    const root = mkTemp('oc-v1-real-heal-');
    const xdg = join(root, 'xdg');
    const authPath = writeTempAuthStore(xdg, {
      opencode: { type: 'api', key: 'sk-expired-real-test-key' },
      minimax: { type: 'api', key: 'sk-keep-minimax-real' },
    });

    const seenReqs: Array<{ url: string; auth: string; snippet: string }> = [];
    const upstream = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { if (body.length < 400) body += c.toString(); });
      req.on('end', () => {
        seenReqs.push({ url: req.url ?? '', auth: req.headers.authorization ?? '', snippet: body.slice(0, 120) });
        if (seenReqs.length > 5) {
          res.statusCode = 500;
          res.end('loop-guard');
          return;
        }
        if (req.headers.authorization === 'Bearer sk-expired-real-test-key') {
          res.statusCode = 401;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ error: { type: 'api_key_expired', message: 'API key expired' } }));
          return;
        }
        if (req.url?.includes('/responses')) {
          res.statusCode = 200;
          res.setHeader('content-type', 'text/event-stream');
          res.end([
            `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_1', status: 'in_progress' } })}\n\n`,
            `event: response.output_item.added\ndata: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { id: 'item_1', type: 'message', role: 'assistant', status: 'in_progress', content: [] } })}\n\n`,
            `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', item_id: 'item_1', output_index: 0, content_index: 0, delta: 'REAL_V1_HEALED' })}\n\n`,
            `event: response.output_text.done\ndata: ${JSON.stringify({ type: 'response.output_text.done', item_id: 'item_1', output_index: 0, content_index: 0, text: 'REAL_V1_HEALED' })}\n\n`,
            `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_1', status: 'completed', usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 } } })}\n\n`,
          ].join(''));
          return;
        }
        res.statusCode = 200;
        res.setHeader('content-type', 'text/event-stream');
        res.end([
          `data: ${JSON.stringify({ id: 'chatcmpl_1', object: 'chat.completion.chunk', model: 'big-pickle', choices: [{ index: 0, delta: { role: 'assistant', content: 'REAL_V1_HEALED' }, finish_reason: null }] })}\n\n`,
          `data: ${JSON.stringify({ id: 'chatcmpl_1', object: 'chat.completion.chunk', model: 'big-pickle', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } })}\n\n`,
          'data: [DONE]\n\n',
        ].join(''));
      });
    });

    await new Promise<void>((res) => upstream.listen(0, '127.0.0.1', res));
    const port = (upstream.address() as { port: number }).port;

    writeFileSync(
      join(root, 'opencode.json'),
      JSON.stringify({
        $schema: 'https://opencode.ai/config.json',
        provider: { opencode: { options: { baseURL: `http://127.0.0.1:${port}/v1` } } },
      }),
      'utf8',
    );

    const provider = new OpenCodeV1CliProvider({
      binaryPath: realBin,
      env: {
        ...process.env,
        XDG_DATA_HOME: xdg,
        OPENCODE_API_KEY: '',
      },
    });
    const completes: string[] = [];
    const errors: any[] = [];
    provider.onComplete((_sid, msg) => completes.push(msg.content));
    provider.onError((_sid, err) => errors.push(err));

    try {
      await provider.connect({ binaryPath: realBin });
      const routeId = await provider.createSession({
        sessionKey: 'v1-real-1184-heal',
        cwd: root,
        agentId: DEFAULT_OPENCODE_MODEL_ID,
      });
      await provider.send(routeId, 'hello real heal');

      await vi.waitFor(() => expect(completes).toEqual(['REAL_V1_HEALED']), { timeout: 15_000 });
      expect(errors).toEqual([]);
      expect(seenReqs.some((r) => r.auth === 'Bearer sk-expired-real-test-key')).toBe(true);
      expect(seenReqs.at(-1)?.auth).toBe('Bearer public');
      expect(JSON.parse(readFileSync(authPath, 'utf8'))).toEqual({
        minimax: { type: 'api', key: 'sk-keep-minimax-real' },
      });
      expect(statSync(authPath).mode & 0o777).toBe(0o600);
    } finally {
      await provider.disconnect();
      await new Promise<void>((res) => upstream.close(() => res()));
    }
  }, 20_000);

  it('aborts cleanly on endSession/ownership transfer mid-heal and serializes concurrent auth.json cleanup without corrupting sibling credentials', async () => {
    const root = mkTemp('oc-v1-concurrent-');
    const xdg = join(root, 'xdg');
    const authPath = writeTempAuthStore(xdg, {
      opencode: { type: 'api', key: 'sk-concurrent-expired' },
      minimax: { type: 'api', key: 'sk-concurrent-mm' },
      'minimax-coding-plan': { type: 'api', key: 'sk-concurrent-mmcp' },
    });
    const v1Bin = makeFakeExecutable(join(root, 'bin'), 'opencode');

    // 1. Concurrent turns hitting 401 simultaneously serialize auth.json writes cleanly
    const h = makeV1Harness();
    const p1 = new OpenCodeV1CliProvider({ binaryPath: v1Bin, env: { ...process.env, XDG_DATA_HOME: xdg } });
    const p2 = new OpenCodeV1CliProvider({ binaryPath: v1Bin, env: { ...process.env, XDG_DATA_HOME: xdg } });
    const c1: string[] = [];
    const c2: string[] = [];
    p1.onComplete((_s, m) => c1.push(m.content));
    p2.onComplete((_s, m) => c2.push(m.content));

    await p1.connect({ binaryPath: v1Bin });
    const r1 = await p1.createSession({ sessionKey: 'conc-1', cwd: root, agentId: DEFAULT_OPENCODE_MODEL_ID });
    const q1 = h.getActiveQueue();
    await p2.connect({ binaryPath: v1Bin });
    const r2 = await p2.createSession({ sessionKey: 'conc-2', cwd: root, agentId: DEFAULT_OPENCODE_MODEL_ID });
    const q2 = h.getActiveQueue();

    await Promise.all([p1.send(r1, 'conc turn 1'), p2.send(r2, 'conc turn 2')]);
    q1.push({ type: 'session.error', properties: { sessionID: 'oc-v1-heal-ses-1', error: { status: 401, code: 'api_key_expired', message: 'api_key_expired' } } });
    q2.push({ type: 'session.error', properties: { sessionID: 'oc-v1-heal-ses-2', error: { status: 401, code: 'api_key_expired', message: 'api_key_expired' } } });

    await vi.waitFor(() => expect(h.promptCalls).toHaveLength(4));
    expect(JSON.parse(readFileSync(authPath, 'utf8'))).toEqual({
      minimax: { type: 'api', key: 'sk-concurrent-mm' },
      'minimax-coding-plan': { type: 'api', key: 'sk-concurrent-mmcp' },
    });
    expect(statSync(authPath).mode & 0o777).toBe(0o600);

    q1.push({ type: 'message.updated', properties: { info: { id: 'm-c1', sessionID: 'oc-v1-heal-ses-1', parentID: h.promptCalls[2]!.body.messageID, role: 'assistant' } } });
    q1.push({ type: 'message.part.updated', properties: { part: { id: 'p-c1', sessionID: 'oc-v1-heal-ses-1', messageID: 'm-c1', type: 'text', text: 'CONC_1' } } });
    q1.push({ type: 'session.idle', properties: { sessionID: 'oc-v1-heal-ses-1' } });
    q2.push({ type: 'message.updated', properties: { info: { id: 'm-c2', sessionID: 'oc-v1-heal-ses-2', parentID: h.promptCalls[3]!.body.messageID, role: 'assistant' } } });
    q2.push({ type: 'message.part.updated', properties: { part: { id: 'p-c2', sessionID: 'oc-v1-heal-ses-2', messageID: 'm-c2', type: 'text', text: 'CONC_2' } } });
    q2.push({ type: 'session.idle', properties: { sessionID: 'oc-v1-heal-ses-2' } });
    await vi.waitFor(() => expect([c1, c2]).toEqual([['CONC_1'], ['CONC_2']]));

    // 2. endSession mid-heal aborts cleanly without dispatching orphan retry
    writeTempAuthStore(xdg, { opencode: { type: 'api', key: 'sk-close-check' } });
    const gate = deferred<any>();
    await p1.send(r1, 'close mid-heal');
    h.client.provider.list.mockImplementationOnce(() => gate.promise);
    q1.push({ type: 'session.error', properties: { sessionID: 'oc-v1-heal-ses-1', error: { status: 401, code: 'api_key_expired', message: 'api_key_expired' } } });
    await vi.waitFor(() => expect(h.client.provider.list).toHaveBeenCalledTimes(4));
    await p1.endSession(r1);
    gate.resolve({ data: { connected: ['opencode'], default: { opencode: 'big-pickle' }, all: [{ id: 'opencode', name: 'OpenCode', models: { 'big-pickle': { id: 'big-pickle' } } }] } });
    await new Promise((r) => setTimeout(r, 20));
    expect(h.promptCalls).toHaveLength(5);

    await p1.disconnect();
    await p2.disconnect();
  });
});
