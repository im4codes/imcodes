import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  OpenCodeV1CliProvider,
  __clearOpenCodeDeliveryMessageIdCacheForTests,
  openCodeAuthStoreHooks,
  openCodeV1RuntimeHooks,
} from '../../src/agent/providers/opencode-v1-compat.js';
import logger from '../../src/util/logger.js';
import { resetOpenCodeCliCache } from '../../src/agent/providers/opencode-cli.js';
import { DEFAULT_OPENCODE_MODEL_ID } from '../../src/shared/models/options.js';
import { PROVIDER_ERROR_CODES } from '../../src/agent/transport-provider.js';
import { dispatchSharedContextSend } from '../../src/agent/transport-runtime-assembly.js';
import { configureSharedContextRuntime } from '../../src/context/shared-context-runtime.js';
import {
  __clearCloudSkillDocsIndexCacheForTests,
  invalidateCloudSkillDocsIndexCache,
  readCloudSkillDocsCacheEpoch,
} from '../../src/daemon/cloud-docs-mcp-client.js';
import { resetTransportQueueStoreForTests } from '../../src/daemon/transport-queue-store.js';
import { buildCloudSkillDocsBinding } from '../../src/agent/runtime-context-bootstrap.js';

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
  const originalStoreHooks = { ...openCodeAuthStoreHooks };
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
    const queueBySessionId = new Map<string, ReturnType<typeof createAsyncQueue<Record<string, any>>>>();
    const promptCalls: Array<Record<string, any>> = [];
    const recoveryPromptCalls: Array<Record<string, any>> = [];
    let paidClaudeAvailable = options?.paidClaudeBeforeHeal ?? false;
    let sessionSeq = 0;
    let startCalls = 0;

    const baseSessionCreate = vi.fn(async () => ({ data: { id: `oc-v1-heal-ses-${++sessionSeq}`, title: 'heal-test' } }));
    const baseSessionGet = vi.fn(async (opts?: { path?: { id?: string } }) => ({ data: { id: opts?.path?.id ?? 'oc-v1-heal-ses-1' } }));
    const baseSessionMessages = vi.fn(async () => ({ data: [] }));
    const baseSessionPrompt = vi.fn(async (opts: Record<string, any>) => {
      recoveryPromptCalls.push(opts);
      return { data: {} };
    });
    const baseSessionPromptAsync = vi.fn(async (opts: Record<string, any>) => {
      promptCalls.push(opts);
      return { data: undefined };
    });
    const baseProviderList = vi.fn(async () => ({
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
    }));

    const client: any = {
      session: {
        create: baseSessionCreate,
        get: baseSessionGet,
        list: vi.fn(async () => ({ data: [] })),
        message: vi.fn(async () => ({ data: null })),
        messages: baseSessionMessages,
        prompt: baseSessionPrompt,
        promptAsync: baseSessionPromptAsync,
        abort: vi.fn(async () => ({ data: true })),
      },
      provider: {
        list: baseProviderList,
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
      client.instance = {
        dispose: vi.fn(async () => ({ data: true })),
      };
    }

    openCodeV1RuntimeHooks.start = vi.fn(async (opts) => {
      startCalls += 1;
      const myQueues: Array<ReturnType<typeof createAsyncQueue<Record<string, any>>>> = [];
      let myLastQueue: ReturnType<typeof createAsyncQueue<Record<string, any>>> | undefined;
      if (options?.withInstanceDispose && startCalls >= 3) {
        paidClaudeAvailable = false;
      }
      opts.signal.addEventListener('abort', () => {
        myQueues.forEach((q) => q.close());
      }, { once: true });
      const scopedSession = {
        ...client.session,
        create: async (...args: any[]) => {
          const res = await client.session.create(...args);
          const id = res?.data?.id;
          if (id && myLastQueue) queueBySessionId.set(id, myLastQueue);
          return res;
        },
        get: async (getOpts?: any, ...rest: any[]) => {
          const res = await client.session.get(getOpts, ...rest);
          const id = res?.data?.id ?? getOpts?.path?.id;
          if (id && myLastQueue) queueBySessionId.set(id, myLastQueue);
          return res;
        },
      };
      const scopedClient: any = {
        ...client,
        session: scopedSession,
        event: {
          subscribe: vi.fn(async () => {
            const q = createAsyncQueue<Record<string, any>>();
            queues.push(q);
            myQueues.push(q);
            myLastQueue = q;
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

    return {
      client,
      promptCalls,
      recoveryPromptCalls,
      getStartCalls: () => startCalls,
      getActiveQueue: () => queues.at(-1)!,
      getQueueForSession: (sessionId: string) => queueBySessionId.get(sessionId)!,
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
    Object.assign(openCodeAuthStoreHooks, originalStoreHooks);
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

    const q2 = h.getActiveQueue();
    q2.push({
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
    q2.push({
      type: 'message.part.updated',
      properties: { part: { id: 'p-2', sessionID: 'oc-v1-heal-ses-1', messageID: 'msg-ok-2', type: 'text', text: 'Recovered via msg.updated' } },
    });
    q2.push({ type: 'session.idle', properties: { sessionID: 'oc-v1-heal-ses-1' } });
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

    const q3 = h.getActiveQueue();
    q3.push({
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
    q3.push({
      type: 'message.part.updated',
      properties: { part: { id: 'p-3', sessionID: 'oc-v1-heal-ses-1', messageID: 'msg-ok-3', type: 'text', text: 'Recovered prompt throw' } },
    });
    q3.push({ type: 'session.idle', properties: { sessionID: 'oc-v1-heal-ses-1' } });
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
    h.getQueueForSession('oc-v1-heal-ses-1').push({
      type: 'session.error',
      properties: { sessionID: 'oc-v1-heal-ses-1', error: { status: 401, code: 'api_key_expired', message: 'api_key_expired sk-cap-1' } },
    });
    await vi.waitFor(() => expect(h.promptCalls).toHaveLength(2));
    h.getQueueForSession('oc-v1-heal-ses-1').push({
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
    h.getQueueForSession('oc-v1-heal-ses-1').push({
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
    h.getQueueForSession('oc-v1-heal-ses-1').push({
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
        XDG_CONFIG_HOME: join(root, 'xdg-cfg'),
        XDG_STATE_HOME: join(root, 'xdg-state'),
        XDG_CACHE_HOME: join(root, 'xdg-cache'),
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

      try {
        await vi.waitFor(() => expect(completes).toEqual(['REAL_V1_HEALED']), { timeout: 25_000 });
      } catch {
        throw new Error(`REAL_V1_HEAL timeout: completes=${JSON.stringify(completes)} errors=${JSON.stringify(errors)} seenReqs=${JSON.stringify(seenReqs)}`);
      }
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
  }, 35_000);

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
    await p2.connect({ binaryPath: v1Bin });
    const r2 = await p2.createSession({ sessionKey: 'conc-2', cwd: root, agentId: DEFAULT_OPENCODE_MODEL_ID });

    await Promise.all([p1.send(r1, 'conc turn 1'), p2.send(r2, 'conc turn 2')]);
    h.getQueueForSession('oc-v1-heal-ses-1').push({ type: 'session.error', properties: { sessionID: 'oc-v1-heal-ses-1', error: { status: 401, code: 'api_key_expired', message: 'api_key_expired' } } });
    h.getQueueForSession('oc-v1-heal-ses-2').push({ type: 'session.error', properties: { sessionID: 'oc-v1-heal-ses-2', error: { status: 401, code: 'api_key_expired', message: 'api_key_expired' } } });

    await vi.waitFor(() => expect(h.promptCalls).toHaveLength(4));
    expect(JSON.parse(readFileSync(authPath, 'utf8'))).toEqual({
      minimax: { type: 'api', key: 'sk-concurrent-mm' },
      'minimax-coding-plan': { type: 'api', key: 'sk-concurrent-mmcp' },
    });
    expect(statSync(authPath).mode & 0o777).toBe(0o600);

    const q1After = h.getQueueForSession('oc-v1-heal-ses-1');
    const q2After = h.getQueueForSession('oc-v1-heal-ses-2');
    q1After.push({ type: 'message.updated', properties: { info: { id: 'm-c1', sessionID: 'oc-v1-heal-ses-1', parentID: h.promptCalls[2]!.body.messageID, role: 'assistant' } } });
    q1After.push({ type: 'message.part.updated', properties: { part: { id: 'p-c1', sessionID: 'oc-v1-heal-ses-1', messageID: 'm-c1', type: 'text', text: 'CONC_1' } } });
    q1After.push({ type: 'session.idle', properties: { sessionID: 'oc-v1-heal-ses-1' } });
    q2After.push({ type: 'message.updated', properties: { info: { id: 'm-c2', sessionID: 'oc-v1-heal-ses-2', parentID: h.promptCalls[3]!.body.messageID, role: 'assistant' } } });
    q2After.push({ type: 'message.part.updated', properties: { part: { id: 'p-c2', sessionID: 'oc-v1-heal-ses-2', messageID: 'm-c2', type: 'text', text: 'CONC_2' } } });
    q2After.push({ type: 'session.idle', properties: { sessionID: 'oc-v1-heal-ses-2' } });
    await vi.waitFor(() => expect([c1, c2]).toEqual([['CONC_1'], ['CONC_2']]));

    // 2. endSession mid-heal aborts cleanly without dispatching orphan retry
    writeTempAuthStore(xdg, { opencode: { type: 'api', key: 'sk-close-check' } });
    const gate = deferred<any>();
    await p1.send(r1, 'close mid-heal');
    h.client.provider.list.mockImplementationOnce(() => gate.promise);
    h.getQueueForSession('oc-v1-heal-ses-1').push({ type: 'session.error', properties: { sessionID: 'oc-v1-heal-ses-1', error: { status: 401, code: 'api_key_expired', message: 'api_key_expired' } } });
    await vi.waitFor(() => expect(h.client.provider.list).toHaveBeenCalledTimes(4));
    await p1.endSession(r1);
    gate.resolve({ data: { connected: ['opencode'], default: { opencode: 'big-pickle' }, all: [{ id: 'opencode', name: 'OpenCode', models: { 'big-pickle': { id: 'big-pickle' } } }] } });
    await new Promise((r) => setTimeout(r, 20));
    expect(h.promptCalls).toHaveLength(5);

    await p1.disconnect();
    await p2.disconnect();
  });

  it('P0-1 counterexample: real opencode 1.18.4 CLI across 2 turns + bound runtime env never deletes newer B when runtime cached A', async () => {
    const realBin = existsSync('/opt/homebrew/bin/opencode')
      ? '/opt/homebrew/bin/opencode'
      : '/home/dev/.opencode/bin/opencode';
    if (existsSync(realBin)) {
      const root = mkTemp('oc-v1-real-2turn-');
      const xdg = join(root, 'xdg');
      const authPath = writeTempAuthStore(xdg, {
        opencode: { type: 'api', key: 'sk-turn1-cached-a' },
        minimax: { type: 'api', key: 'sk-keep-mm-2turn' },
      });

      const seenAuths: string[] = [];
      let rejectKeyA = false;
      const upstream = createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { if (body.length < 400) body += c.toString(); });
        req.on('end', () => {
          const auth = req.headers.authorization ?? '';
          seenAuths.push(auth);
          if (rejectKeyA && auth === 'Bearer sk-turn1-cached-a') {
            res.statusCode = 401;
            res.setHeader('content-type', 'application/json');
            res.end(JSON.stringify({ error: { type: 'api_key_expired', message: 'Key A expired' } }));
            return;
          }
          if (req.url?.includes('/responses')) {
            res.statusCode = 200;
            res.setHeader('content-type', 'text/event-stream');
            res.end([
              `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_2t', status: 'in_progress' } })}\n\n`,
              `event: response.output_item.added\ndata: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { id: 'item_2t', type: 'message', role: 'assistant', status: 'in_progress', content: [] } })}\n\n`,
              `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', item_id: 'item_2t', output_index: 0, content_index: 0, delta: `OK:${auth}` })}\n\n`,
              `event: response.output_text.done\ndata: ${JSON.stringify({ type: 'response.output_text.done', item_id: 'item_2t', output_index: 0, content_index: 0, text: `OK:${auth}` })}\n\n`,
              `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_2t', status: 'completed', usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 } } })}\n\n`,
            ].join(''));
            return;
          }
          res.statusCode = 200;
          res.setHeader('content-type', 'text/event-stream');
          res.end([
            `data: ${JSON.stringify({ id: 'chatcmpl_2t', object: 'chat.completion.chunk', model: 'big-pickle', choices: [{ index: 0, delta: { role: 'assistant', content: `OK:${auth}` }, finish_reason: null }] })}\n\n`,
            `data: ${JSON.stringify({ id: 'chatcmpl_2t', object: 'chat.completion.chunk', model: 'big-pickle', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } })}\n\n`,
            'data: [DONE]\n\n',
          ].join(''));
        });
      });
      await new Promise<void>((res) => upstream.listen(0, '127.0.0.1', () => res()));
      const addr = upstream.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      writeFileSync(join(root, 'opencode.json'), JSON.stringify({
        $schema: 'https://opencode.ai/config.json',
        provider: { opencode: { options: { baseURL: `http://127.0.0.1:${port}/v1` } } },
      }), 'utf8');

      const realProvider = new OpenCodeV1CliProvider({
        binaryPath: realBin,
        env: {
          ...process.env,
          XDG_DATA_HOME: xdg,
          XDG_CONFIG_HOME: join(root, 'xdg-cfg'),
          XDG_STATE_HOME: join(root, 'xdg-state'),
          XDG_CACHE_HOME: join(root, 'xdg-cache'),
        },
      });
      const completes: string[] = [];
      const errors: any[] = [];
      realProvider.onComplete((_sid, msg) => completes.push(msg.content));
      realProvider.onError((_sid, err) => errors.push(err));
      try {
        await realProvider.connect({ binaryPath: realBin });
        const route = await realProvider.createSession({ sessionKey: 'v1-real-2t', cwd: root, agentId: DEFAULT_OPENCODE_MODEL_ID });
        // Turn 1 runs and causes running opencode serve to cache Key A in memory
        await realProvider.send(route, 'turn 1 with A');
        await vi.waitFor(() => expect(completes).toHaveLength(1), { timeout: 15_000 });
        expect(seenAuths.at(-1)).toBe('Bearer sk-turn1-cached-a');

        // Between turns: A expires upstream and user replaces auth.json on disk with valid Key B
        rejectKeyA = true;
        writeTempAuthStore(xdg, {
          opencode: { type: 'api', key: 'sk-turn2-valid-b' },
          minimax: { type: 'api', key: 'sk-keep-mm-2turn' },
        });

        await realProvider.send(route, 'turn 2 with B');
        await vi.waitFor(() => expect(completes).toHaveLength(2), { timeout: 15_000 });
        expect(errors).toEqual([]);
        expect(seenAuths.at(-1)).toBe('Bearer sk-turn2-valid-b');
        expect(JSON.parse(readFileSync(authPath, 'utf8'))).toEqual({
          opencode: { type: 'api', key: 'sk-turn2-valid-b' },
          minimax: { type: 'api', key: 'sk-keep-mm-2turn' },
        });
      } finally {
        await realProvider.disconnect();
        await new Promise<void>((res) => upstream.close(() => res()));
      }
    }

    // Runtime-captured OPENCODE_API_KEY takes precedence over post-spawn mutations to process.env
    const root2 = mkTemp('oc-v1-env-bound-');
    const xdg2 = join(root2, 'xdg');
    const authPath2 = writeTempAuthStore(xdg2, { opencode: { type: 'api', key: 'sk-disk-keep-env' } });
    const v1Bin = makeFakeExecutable(join(root2, 'bin'), 'opencode');
    const h = makeV1Harness();
    process.env.XDG_DATA_HOME = xdg2;
    process.env.OPENCODE_API_KEY = 'sk-inherited-at-spawn';
    const provider2 = new OpenCodeV1CliProvider({ binaryPath: v1Bin });
    const errs2: any[] = [];
    provider2.onError((_sid, err) => errs2.push(err));
    await provider2.connect({ binaryPath: v1Bin });
    const rEnv = await provider2.createSession({ sessionKey: 'v1-env-bound', cwd: root2, agentId: DEFAULT_OPENCODE_MODEL_ID });
    // Mutate parent process.env AFTER child server already inherited OPENCODE_API_KEY
    delete process.env.OPENCODE_API_KEY;
    await provider2.send(rEnv, 'after parent env deleted');
    h.getQueueForSession('oc-v1-heal-ses-1').push({
      type: 'session.error',
      properties: { sessionID: 'oc-v1-heal-ses-1', error: { status: 401, code: 'api_key_expired', message: 'api_key_expired' } },
    });
    await vi.waitFor(() => expect(errs2).toHaveLength(1));
    expect(errs2[0].message).toContain('OPENCODE_API_KEY');
    expect(JSON.parse(readFileSync(authPath2, 'utf8'))).toEqual({ opencode: { type: 'api', key: 'sk-disk-keep-env' } });
    await provider2.disconnect();
  }, 25_000);

  it('P0-2 counterexample: aborts rename on cancel during temp write, preserves concurrent opencode+sibling edits, and rejects non-object snapshots', async () => {
    const root = mkTemp('oc-v1-toctou-');
    const xdg = join(root, 'xdg');
    const v1Bin = makeFakeExecutable(join(root, 'bin'), 'opencode');
    const h = makeV1Harness();
    const provider = new OpenCodeV1CliProvider({ binaryPath: v1Bin, env: { ...process.env, XDG_DATA_HOME: xdg } });
    const errors: any[] = [];
    const completes: string[] = [];
    provider.onError((_s, e) => errors.push(e));
    provider.onComplete((_s, m) => completes.push(m.content));
    await provider.connect({ binaryPath: v1Bin });

    // 1. Intercept writeFile during temp prep: update opencode & minimax AND cancel -> renameSync never called, updates preserved
    const authPath = writeTempAuthStore(xdg, {
      opencode: { type: 'api', key: 'sk-expired-race-1' },
      minimax: { type: 'api', key: 'sk-mm-v1' },
    });
    const r1 = await provider.createSession({ sessionKey: 'v1-race-cancel', cwd: root, agentId: DEFAULT_OPENCODE_MODEL_ID });
    await provider.send(r1, 'trigger temp write race cancel');

    let renameCallCount = 0;
    const origRenameSync = openCodeAuthStoreHooks.renameSync;
    const origWriteFile = openCodeAuthStoreHooks.writeFile;
    openCodeAuthStoreHooks.renameSync = (...args) => {
      renameCallCount += 1;
      return origRenameSync(...args);
    };
    const writeGate = deferred<void>();
    openCodeAuthStoreHooks.writeFile = async (path, data, opts) => {
      await origWriteFile(path, data, opts);
      if (path.includes('.auth.json.')) {
        writeTempAuthStore(xdg, {
          opencode: { type: 'api', key: 'sk-user-wrote-new' },
          minimax: { type: 'api', key: 'sk-mm-user-v2' },
        });
        await provider.cancel(r1);
        writeGate.resolve();
      }
    };

    h.getQueueForSession('oc-v1-heal-ses-1').push({
      type: 'session.error',
      properties: { sessionID: 'oc-v1-heal-ses-1', error: { status: 401, code: 'api_key_expired', message: 'api_key_expired' } },
    });
    await writeGate.promise;
    await vi.waitFor(() => expect(errors.some((e) => e.code === PROVIDER_ERROR_CODES.CANCELLED)).toBe(true));
    expect(renameCallCount).toBe(0);
    expect(JSON.parse(readFileSync(authPath, 'utf8'))).toEqual({
      opencode: { type: 'api', key: 'sk-user-wrote-new' },
      minimax: { type: 'api', key: 'sk-mm-user-v2' },
    });
    openCodeAuthStoreHooks.writeFile = origWriteFile;
    openCodeAuthStoreHooks.renameSync = origRenameSync;

    // 2. Sibling-only update during writeFile (without opencode changing) preserves sibling update via CAS retry
    writeTempAuthStore(xdg, {
      opencode: { type: 'api', key: 'sk-expired-sibling-cas' },
      minimax: { type: 'api', key: 'sk-mm-before-cas' },
    });
    const r2 = await provider.createSession({ sessionKey: 'v1-race-sibling', cwd: root, agentId: DEFAULT_OPENCODE_MODEL_ID });
    await provider.send(r2, 'trigger sibling CAS');
    let injectedSiblingUpdate = false;
    openCodeAuthStoreHooks.writeFile = async (path, data, opts) => {
      await origWriteFile(path, data, opts);
      if (!injectedSiblingUpdate && path.includes('.auth.json.')) {
        injectedSiblingUpdate = true;
        writeTempAuthStore(xdg, {
          opencode: { type: 'api', key: 'sk-expired-sibling-cas' },
          minimax: { type: 'api', key: 'sk-mm-updated-during-write' },
        });
      }
    };
    h.getQueueForSession('oc-v1-heal-ses-2').push({
      type: 'session.error',
      properties: { sessionID: 'oc-v1-heal-ses-2', error: { status: 401, code: 'api_key_expired', message: 'api_key_expired' } },
    });
    await vi.waitFor(() => expect(h.promptCalls).toHaveLength(3));
    expect(JSON.parse(readFileSync(authPath, 'utf8'))).toEqual({
      minimax: { type: 'api', key: 'sk-mm-updated-during-write' },
    });
    openCodeAuthStoreHooks.writeFile = origWriteFile;

    // 3. Prior non-object opencode entry -> replaced with { type: 'api' } mid-turn -> never deleted
    writeTempAuthStore(xdg, { opencode: 'corrupted-non-object-string', minimax: { type: 'api', key: 'sk-mm' } });
    const r3 = await provider.createSession({ sessionKey: 'v1-non-obj', cwd: root, agentId: DEFAULT_OPENCODE_MODEL_ID });
    await provider.send(r3, 'trigger non-object check');
    writeTempAuthStore(xdg, {
      opencode: { type: 'api', key: 'sk-written-after-non-object' },
      minimax: { type: 'api', key: 'sk-mm' },
    });
    h.getQueueForSession('oc-v1-heal-ses-3').push({
      type: 'session.error',
      properties: { sessionID: 'oc-v1-heal-ses-3', error: { status: 401, code: 'api_key_expired', message: 'api_key_expired' } },
    });
    await vi.waitFor(() => expect(h.promptCalls).toHaveLength(5));
    expect(JSON.parse(readFileSync(authPath, 'utf8'))).toEqual({
      opencode: { type: 'api', key: 'sk-written-after-non-object' },
      minimax: { type: 'api', key: 'sk-mm' },
    });

    await provider.disconnect();
  });

  it('P0-3 counterexample: isolates old SSE events & stop-proof even without instance.dispose, reconciles idle via messages, and never triggers missing-final after retry', async () => {
    const root = mkTemp('oc-v1-sse-iso-');
    const xdg = join(root, 'xdg');
    writeTempAuthStore(xdg, { opencode: { type: 'api', key: 'sk-sse-iso-1' } });
    const v1Bin = makeFakeExecutable(join(root, 'bin'), 'opencode');
    const h = makeV1Harness({ withInstanceDispose: false });
    const provider = new OpenCodeV1CliProvider({ binaryPath: v1Bin, env: { ...process.env, XDG_DATA_HOME: xdg } });
    const completes: string[] = [];
    const errors: any[] = [];
    provider.onComplete((_s, m) => completes.push(m.content));
    provider.onError((_s, e) => errors.push(e));
    await provider.connect({ binaryPath: v1Bin });

    const r1 = await provider.createSession({ sessionKey: 'v1-sse-iso', cwd: root, agentId: DEFAULT_OPENCODE_MODEL_ID });
    const q1 = h.getQueueForSession('oc-v1-heal-ses-1');
    await provider.send(r1, 'trigger sse isolation');
    const firstMsgId = h.promptCalls[0]!.body.messageID as string;

    // Hold Attempt-2 promptAsync so we can inject stale events before & after ACK
    const prompt2Gate = deferred<void>();
    h.client.session.promptAsync.mockImplementationOnce(async (opts: Record<string, any>) => {
      h.promptCalls.push(opts);
      await prompt2Gate.promise;
      return { data: undefined };
    });

    q1.push({
      type: 'session.error',
      properties: { sessionID: 'oc-v1-heal-ses-1', messageID: firstMsgId, error: { status: 401, code: 'api_key_expired', message: 'api_key_expired' } },
    });

    // Wait for Attempt 2 promptAsync to start (runtime already restarted onto a new SSE stream despite no instance.dispose)
    await vi.waitFor(() => expect(h.promptCalls).toHaveLength(2));
    expect(h.getStartCalls()).toBeGreaterThanOrEqual(3);
    const q2 = h.getQueueForSession('oc-v1-heal-ses-1');
    expect(q2).not.toBe(q1);

    // Push late stale events ONLY on OLD queue q1 during preparing -> must be dropped by streamSeq
    q1.push({ type: 'session.error', properties: { sessionID: 'oc-v1-heal-ses-1', error: { status: 500, message: 'late old stream error' } } });
    q1.push({ type: 'session.idle', properties: { sessionID: 'oc-v1-heal-ses-1' } });
    await new Promise((r) => setTimeout(r, 25));
    expect(errors).toEqual([]);
    expect(completes).toEqual([]);
    expect(h.recoveryPromptCalls).toEqual([]);

    // Resolve prompt2 -> enters retry-dispatched. Push stale session.idle BEFORE any Attempt-2 assistant message exists
    prompt2Gate.resolve();
    await new Promise((r) => setTimeout(r, 10));
    // Also verify late q1 event after ACK cannot disturb active retry on q2
    q1.push({ type: 'session.error', properties: { sessionID: 'oc-v1-heal-ses-1', error: { status: 500, message: 'late old stream error post-ack' } } });
    q2.push({ type: 'session.idle', properties: { sessionID: 'oc-v1-heal-ses-1' } });
    await vi.waitFor(() => expect(h.client.session.messages).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(completes).toEqual([]);
    expect(errors).toEqual([]);
    expect(h.recoveryPromptCalls).toEqual([]);

    // Now Attempt-2 assistant completes with empty content -> MUST fail cleanly WITHOUT sending missing-final recovery prompt
    const retryMsgId = h.promptCalls[1]!.body.messageID as string;
    q2.push({
      type: 'message.updated',
      properties: { info: { id: 'msg-retry-empty', sessionID: 'oc-v1-heal-ses-1', parentID: retryMsgId, role: 'assistant', finish: 'stop' } },
    });
    q2.push({ type: 'session.idle', properties: { sessionID: 'oc-v1-heal-ses-1' } });
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(errors[0].code).toBe(PROVIDER_ERROR_CODES.PROVIDER_ERROR);
    expect(h.recoveryPromptCalls).toEqual([]);

    await provider.disconnect();
  });

  it('P0-3b counterexample: buffers and replays real 401 + session.idle on new retry stream when emitted before promptAsync HTTP ACK (no assistant frame)', async () => {
    const root = mkTemp('oc-v1-preack-retry-');
    const xdg = join(root, 'xdg');
    writeTempAuthStore(xdg, { opencode: { type: 'api', key: 'sk-preack-1' } });
    const v1Bin = makeFakeExecutable(join(root, 'bin'), 'opencode');
    const h = makeV1Harness({ withInstanceDispose: false });
    const provider = new OpenCodeV1CliProvider({ binaryPath: v1Bin, env: { ...process.env, XDG_DATA_HOME: xdg } });
    const completes: string[] = [];
    const errors: any[] = [];
    provider.onComplete((_s, m) => completes.push(m.content));
    provider.onError((_s, e) => errors.push(e));
    await provider.connect({ binaryPath: v1Bin });

    const r1 = await provider.createSession({ sessionKey: 'v1-preack', cwd: root, agentId: DEFAULT_OPENCODE_MODEL_ID });
    const q1 = h.getQueueForSession('oc-v1-heal-ses-1');
    await provider.send(r1, 'trigger pre-ack terminal');
    const firstMsgId = h.promptCalls[0]!.body.messageID as string;

    const prompt2Gate = deferred<void>();
    h.client.session.promptAsync.mockImplementationOnce(async (opts: Record<string, any>) => {
      h.promptCalls.push(opts);
      await prompt2Gate.promise;
      return { data: undefined };
    });

    q1.push({
      type: 'session.error',
      properties: { sessionID: 'oc-v1-heal-ses-1', messageID: firstMsgId, error: { status: 401, code: 'api_key_expired', message: 'api_key_expired' } },
    });

    await vi.waitFor(() => expect(h.promptCalls).toHaveLength(2));
    const q2 = h.getQueueForSession('oc-v1-heal-ses-1');
    const state = (provider as any).sessions.get(r1);

    // Inject real 401 session.error + session.idle on the NEW streamSeq BEFORE promptAsync ACK (without assistant frame)
    q2.push({
      type: 'session.error',
      properties: {
        sessionID: 'oc-v1-heal-ses-1',
        error: { status: 401, code: 'api_key_expired', message: 'api_key_expired' },
      },
    });
    q2.push({
      type: 'session.idle',
      properties: { sessionID: 'oc-v1-heal-ses-1' },
    });
    // Also inject stale error on old q1 to confirm old stream remains ignored
    q1.push({ type: 'session.error', properties: { sessionID: 'oc-v1-heal-ses-1', error: { status: 500, message: 'old stream stale' } } });
    await new Promise((r) => setTimeout(r, 20));
    expect(errors).toEqual([]);
    expect(state.busy).toBe(true);
    expect(h.client.session.messages).not.toHaveBeenCalled();

    // Now simulate HTTP ACK resolving -> buffered real 401 replays cleanly, clears busy, emits 1 AUTH_FAILED, 0 3rd prompts
    prompt2Gate.resolve();
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(errors[0].code).toBe(PROVIDER_ERROR_CODES.AUTH_FAILED);
    expect(state.busy).toBe(false);
    expect(h.promptCalls).toHaveLength(2);
    expect(completes).toEqual([]);
    expect(h.recoveryPromptCalls).toEqual([]);

    await provider.disconnect();
  });

  it('Round2-P0-2 counterexample: failed pre-turn auth sync keeps old SSE alive for subsequent turns and delayed heal catch respects newer generation', async () => {
    const root = mkTemp('oc-v1-presync-fail-');
    const xdg = join(root, 'xdg');
    writeTempAuthStore(xdg, { opencode: { type: 'api', key: 'sk-initial-alive' } });
    const v1Bin = makeFakeExecutable(join(root, 'bin'), 'opencode');
    const h = makeV1Harness({ withInstanceDispose: false });
    const provider = new OpenCodeV1CliProvider({ binaryPath: v1Bin, env: { ...process.env, XDG_DATA_HOME: xdg } });
    const completes: string[] = [];
    const errors: any[] = [];
    provider.onComplete((_s, m) => completes.push(m.content));
    provider.onError((_s, e) => errors.push(e));
    await provider.connect({ binaryPath: v1Bin });

    const r1 = await provider.createSession({ sessionKey: 'v1-presync-fail', cwd: root, agentId: DEFAULT_OPENCODE_MODEL_ID });
    const q1 = h.getQueueForSession('oc-v1-heal-ses-1');
    await provider.send(r1, 'turn 1 works');
    q1.push({ type: 'message.updated', properties: { info: { id: 'm-ok1', sessionID: 'oc-v1-heal-ses-1', parentID: h.promptCalls[0]!.body.messageID, role: 'assistant' } } });
    q1.push({ type: 'message.part.updated', properties: { part: { id: 'p-ok1', sessionID: 'oc-v1-heal-ses-1', messageID: 'm-ok1', type: 'text', text: 'TURN1_OK' } } });
    q1.push({ type: 'session.idle', properties: { sessionID: 'oc-v1-heal-ses-1' } });
    await vi.waitFor(() => expect(completes).toEqual(['TURN1_OK']));

    // Swap auth.json between turns so next send triggers pre-turn sync, and fail replacement startup
    writeTempAuthStore(xdg, { opencode: { type: 'api', key: 'sk-swapped-trigger' } });
    const origStart = openCodeV1RuntimeHooks.start;
    openCodeV1RuntimeHooks.start = vi.fn(async () => {
      throw new Error('replacement runtime startup failed');
    });
    await expect(provider.send(r1, 'turn 2 sync fails')).rejects.toThrow();
    openCodeV1RuntimeHooks.start = origStart;

    // Revert auth.json (or switch provider) -> next send skips refresh and MUST still receive replies on surviving q1
    writeTempAuthStore(xdg, { opencode: { type: 'api', key: 'sk-initial-alive' } });
    await provider.send(r1, 'turn 3 after sync failure');
    q1.push({ type: 'message.updated', properties: { info: { id: 'm-ok3', sessionID: 'oc-v1-heal-ses-1', parentID: h.promptCalls[1]!.body.messageID, role: 'assistant' } } });
    q1.push({ type: 'message.part.updated', properties: { part: { id: 'p-ok3', sessionID: 'oc-v1-heal-ses-1', messageID: 'm-ok3', type: 'text', text: 'TURN3_ALIVE_OK' } } });
    q1.push({ type: 'session.idle', properties: { sessionID: 'oc-v1-heal-ses-1' } });
    await vi.waitFor(() => expect(completes).toEqual(['TURN1_OK', 'TURN3_ALIVE_OK']));

    // Delayed heal catch after superseding generation MUST NOT overwrite newer round state
    const state = (provider as any).sessions.get(r1);
    const listGate = deferred<any>();
    h.client.provider.list.mockImplementationOnce(() => listGate.promise);
    await provider.send(r1, 'turn 4 superseded heal');
    q1.push({
      type: 'session.error',
      properties: { sessionID: 'oc-v1-heal-ses-1', error: { status: 401, code: 'api_key_expired', message: 'api_key_expired' } },
    });
    await vi.waitFor(() => expect(h.client.provider.list).toHaveBeenCalledTimes(2));
    // Simulate turn cancelled + newer round advancing generation & heal phase before old catch runs
    state.generation += 1;
    state.authHealPhase = 'retry-dispatched';
    state.authHealInFlight = true;
    listGate.reject(new Error('delayed stale rejection'));
    await new Promise((r) => setTimeout(r, 20));
    expect(state.authHealPhase).toBe('retry-dispatched');
    expect(state.authHealInFlight).toBe(true);

    await provider.disconnect();
  });

  it('P0-4 counterexample: freezes opencode turn model/provider and cancels cleanly without sending prompt/attachments to switched provider', async () => {
    const root = mkTemp('oc-v1-model-freeze-');
    const xdg = join(root, 'xdg');
    writeTempAuthStore(xdg, { opencode: { type: 'api', key: 'sk-freeze-1' } });
    const v1Bin = makeFakeExecutable(join(root, 'bin'), 'opencode');
    const h = makeV1Harness({ paidClaudeBeforeHeal: true });
    const provider = new OpenCodeV1CliProvider({ binaryPath: v1Bin, env: { ...process.env, XDG_DATA_HOME: xdg } });
    const errors: any[] = [];
    const completes: string[] = [];
    provider.onError((_s, e) => errors.push(e));
    provider.onComplete((_s, m) => completes.push(m.content));
    await provider.connect({ binaryPath: v1Bin });

    const r1 = await provider.createSession({ sessionKey: 'v1-freeze', cwd: root, agentId: 'opencode/paid-claude' });
    const secretFile = join(root, 'secret.txt');
    writeFileSync(secretFile, 'top-secret', 'utf8');
    await provider.send(r1, 'sensitive opencode prompt', [{ type: 'file', mime: 'text/plain', daemonPath: secretFile, originalName: 'secret.txt' }]);

    const listGate = deferred<any>();
    h.client.provider.list.mockImplementationOnce(() => listGate.promise);
    h.getQueueForSession('oc-v1-heal-ses-1').push({
      type: 'session.error',
      properties: { sessionID: 'oc-v1-heal-ses-1', error: { status: 401, code: 'api_key_expired', message: 'api_key_expired' } },
    });

    await vi.waitFor(() => expect(h.client.provider.list).toHaveBeenCalledTimes(2));
    // Switch provider mid-heal while listModels(true) is hanging
    provider.setSessionAgentId(r1, 'minimax/MiniMax-M2.5');
    listGate.resolve({
      data: {
        connected: ['opencode', 'minimax'],
        default: { opencode: 'big-pickle', minimax: 'MiniMax-M2.5' },
        all: [
          { id: 'opencode', name: 'OpenCode', models: { 'big-pickle': { id: 'big-pickle', name: 'Big Pickle' } } },
          { id: 'minimax', name: 'MiniMax', models: { 'MiniMax-M2.5': { id: 'MiniMax-M2.5', name: 'MiniMax M2.5' } } },
        ],
      },
    });

    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(errors[0].code).toBe(PROVIDER_ERROR_CODES.CANCELLED);
    // ZERO prompts sent to minimax
    expect(h.promptCalls).toHaveLength(1);
    expect(h.promptCalls.some((c) => c.body?.model?.providerID === 'minimax')).toBe(false);

    // Next user turn uses newly selected minimax cleanly
    await provider.send(r1, 'explicit turn on minimax');
    expect(h.promptCalls[1]!.body.model).toEqual({ providerID: 'minimax', modelID: 'MiniMax-M2.5' });
    const qAfter = h.getQueueForSession('oc-v1-heal-ses-1');
    qAfter.push({ type: 'message.updated', properties: { info: { id: 'm-mm', sessionID: 'oc-v1-heal-ses-1', parentID: h.promptCalls[1]!.body.messageID, role: 'assistant' } } });
    qAfter.push({ type: 'message.part.updated', properties: { part: { id: 'p-mm', sessionID: 'oc-v1-heal-ses-1', messageID: 'm-mm', type: 'text', text: 'MINIMAX_OK' } } });
    qAfter.push({ type: 'session.idle', properties: { sessionID: 'oc-v1-heal-ses-1' } });
    await vi.waitFor(() => expect(completes).toEqual(['MINIMAX_OK']));

    await provider.disconnect();
  });

  it('P0-5 counterexample: zero leakage of short keys, escaped keys, rotated uncollected keys, or startup text in errors and logs', async () => {
    const root = mkTemp('oc-v1-zero-leak-');
    const xdg = join(root, 'xdg');
    const shortKey = 'k1';
    const escapedKey = 'a"b\\c';
    const escapedInJson = JSON.stringify(escapedKey).slice(1, -1); // a\"b\\c
    const uncollectedNewKey = 'sk-rotated-uncollected-xyz';
    writeTempAuthStore(xdg, { opencode: { type: 'api', key: shortKey } });
    const v1Bin = makeFakeExecutable(join(root, 'bin'), 'opencode');
    const h = makeV1Harness();
    const provider = new OpenCodeV1CliProvider({ binaryPath: v1Bin, env: { ...process.env, XDG_DATA_HOME: xdg } });
    const errors: any[] = [];
    const warnSpy = vi.spyOn(logger, 'warn');
    const errorSpy = vi.spyOn(logger, 'error');
    provider.onError((_s, e) => errors.push(e));

    try {
      await provider.connect({ binaryPath: v1Bin });
      const r1 = await provider.createSession({ sessionKey: 'v1-leak-check', cwd: root, agentId: DEFAULT_OPENCODE_MODEL_ID });
      await provider.send(r1, 'trigger leak check');

      // Rotate disk key AFTER preTurnAuthSnapshot was captured so uncollectedNewKey was never sampled
      writeTempAuthStore(xdg, { opencode: { type: 'api', key: uncollectedNewKey } });

      // Make replacement runtime startup fail with stderr containing shortKey, escapedKey, and uncollectedNewKey
      const origStart = openCodeV1RuntimeHooks.start;
      openCodeV1RuntimeHooks.start = vi.fn(async () => {
        throw new Error(`Server exited with code 1\nServer output: secret=${shortKey} esc=${escapedInJson} raw=${escapedKey} new=${uncollectedNewKey}`);
      });

      h.getQueueForSession('oc-v1-heal-ses-1').push({
        type: 'session.error',
        properties: {
          sessionID: 'oc-v1-heal-ses-1',
          error: {
            name: 'APIError',
            data: {
              statusCode: 401,
              message: `api_key_expired short=${shortKey} esc=${escapedInJson} new=${uncollectedNewKey}`,
              responseBody: `{"error":{"type":"api_key_expired","key":"${escapedInJson}","extra":"${shortKey}","rotated":"${uncollectedNewKey}"}}`,
            },
          },
        },
      });

      await vi.waitFor(() => expect(errors).toHaveLength(1));
      openCodeV1RuntimeHooks.start = origStart;

      const serializedErr = `${errors[0].message}\n${JSON.stringify(errors[0].details ?? {})}`;
      const serializedLogs = JSON.stringify([warnSpy.mock.calls, errorSpy.mock.calls]);
      for (const secretFragment of [shortKey, escapedKey, escapedInJson, uncollectedNewKey, 'Server output']) {
        expect(serializedErr).not.toContain(secretFragment);
        expect(serializedLogs).not.toContain(secretFragment);
      }
      expect(errors[0].code).toBe(PROVIDER_ERROR_CODES.AUTH_FAILED);
      expect(errors[0].message).toContain('HTTP 401');
      expect(errors[0].message).toContain('auth.json');
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
      await provider.disconnect();
    }
  });

  it('Round3-P0-1 counterexample: bounded idle reconciliation coalesces duplicate idles, fails safely when empty, and succeeds on delayed persistence', async () => {
    const root = mkTemp('oc-v1-r3-idle-');
    const xdg = join(root, 'xdg');
    writeTempAuthStore(xdg, { opencode: { type: 'api', key: 'sk-r3-idle-1' } });
    const v1Bin = makeFakeExecutable(join(root, 'bin'), 'opencode');
    const h = makeV1Harness({ withInstanceDispose: false });
    const provider = new OpenCodeV1CliProvider({ binaryPath: v1Bin, env: { ...process.env, XDG_DATA_HOME: xdg } });
    const completes: string[] = [];
    const errors: any[] = [];
    provider.onComplete((_s, m) => completes.push(m.content));
    provider.onError((_s, e) => errors.push(e));
    await provider.connect({ binaryPath: v1Bin });

    // 1. Idle-only with permanently empty messages & duplicate idle -> coalesces into bounded check, clears busy, emits 1 safe error, 0 3rd prompts
    const r1 = await provider.createSession({ sessionKey: 'v1-r3-idle-empty', cwd: root, agentId: DEFAULT_OPENCODE_MODEL_ID });
    const q1 = h.getQueueForSession('oc-v1-heal-ses-1');
    await provider.send(r1, 'trigger idle empty');
    q1.push({
      type: 'session.error',
      properties: { sessionID: 'oc-v1-heal-ses-1', error: { status: 401, code: 'api_key_expired', message: 'api_key_expired' } },
    });
    await vi.waitFor(() => expect(h.promptCalls).toHaveLength(2));
    const q2 = h.getQueueForSession('oc-v1-heal-ses-1');
    const state = (provider as any).sessions.get(r1);

    // Emit duplicate idle signals (session.status idle + session.idle) with empty messages permanently
    q2.push({ type: 'session.status', properties: { sessionID: 'oc-v1-heal-ses-1', status: { type: 'idle' } } });
    q2.push({ type: 'session.idle', properties: { sessionID: 'oc-v1-heal-ses-1' } });

    await vi.waitFor(() => expect(errors).toHaveLength(1), { timeout: 2_000 });
    expect(errors[0].code).toBe(PROVIDER_ERROR_CODES.PROVIDER_ERROR);
    expect(state.busy).toBe(false);
    expect(h.client.session.messages).toHaveBeenCalledTimes(3);
    expect(h.promptCalls).toHaveLength(2);
    expect(h.recoveryPromptCalls).toEqual([]);

    // 2. Delayed persistence: 1st messages() returns [], 2nd returns correlated terminal assistant -> succeeds cleanly
    writeTempAuthStore(xdg, { opencode: { type: 'api', key: 'sk-r3-idle-2' } });
    await provider.send(r1, 'trigger idle delayed persist');
    const q3 = h.getQueueForSession('oc-v1-heal-ses-1');
    q3.push({
      type: 'session.error',
      properties: { sessionID: 'oc-v1-heal-ses-1', error: { status: 401, code: 'api_key_expired', message: 'api_key_expired' } },
    });
    await vi.waitFor(() => expect(h.promptCalls).toHaveLength(4));
    const retryMsgId2 = h.promptCalls[3]!.body.messageID as string;
    let pollIdx = 0;
    h.client.session.messages.mockImplementation(async () => {
      pollIdx += 1;
      if (pollIdx === 1) return { data: [] };
      return {
        data: [
          {
            info: {
              id: 'msg-delayed-persist',
              sessionID: 'oc-v1-heal-ses-1',
              parentID: retryMsgId2,
              role: 'assistant',
              finish: 'stop',
            },
            parts: [
              { id: 'p-delayed', sessionID: 'oc-v1-heal-ses-1', messageID: 'msg-delayed-persist', type: 'text', text: 'DELAYED_PERSIST_OK' },
            ],
          },
        ],
      };
    });
    const q4 = h.getQueueForSession('oc-v1-heal-ses-1');
    q4.push({ type: 'session.idle', properties: { sessionID: 'oc-v1-heal-ses-1' } });
    await vi.waitFor(() => expect(completes).toEqual(['DELAYED_PERSIST_OK']), { timeout: 2_000 });
    expect(errors).toHaveLength(1);
    expect(state.busy).toBe(false);
    expect(pollIdx).toBe(2);

    await provider.disconnect();
  });

  it('Round3-P0-2 counterexample: old SSE EOF during pending pre-turn auth sync neither fails turn nor causes orphan prompt, and failed sync with dead SSE forces reconnect', async () => {
    const root = mkTemp('oc-v1-r3-eof-');
    const xdg = join(root, 'xdg');
    writeTempAuthStore(xdg, { opencode: { type: 'api', key: 'sk-eof-v1' } });
    const v1Bin = makeFakeExecutable(join(root, 'bin'), 'opencode');
    const h = makeV1Harness({ withInstanceDispose: false });
    const provider = new OpenCodeV1CliProvider({ binaryPath: v1Bin, env: { ...process.env, XDG_DATA_HOME: xdg } });
    const completes: string[] = [];
    const errors: any[] = [];
    provider.onComplete((_s, m) => completes.push(m.content));
    provider.onError((_s, e) => errors.push(e));
    await provider.connect({ binaryPath: v1Bin });

    const r1 = await provider.createSession({ sessionKey: 'v1-r3-eof', cwd: root, agentId: DEFAULT_OPENCODE_MODEL_ID });
    const q1 = h.getQueueForSession('oc-v1-heal-ses-1');
    await provider.send(r1, 'turn 1 ok');
    q1.push({ type: 'message.updated', properties: { info: { id: 'm-r3-1', sessionID: 'oc-v1-heal-ses-1', parentID: h.promptCalls[0]!.body.messageID, role: 'assistant' } } });
    q1.push({ type: 'message.part.updated', properties: { part: { id: 'p-r3-1', sessionID: 'oc-v1-heal-ses-1', messageID: 'm-r3-1', type: 'text', text: 'TURN1_OK' } } });
    q1.push({ type: 'session.idle', properties: { sessionID: 'oc-v1-heal-ses-1' } });
    await vi.waitFor(() => expect(completes).toEqual(['TURN1_OK']));

    // 1. Hold replacement start, close old SSE q1 while preTurnSync is pending, then release replacement start -> 1 prompt, 1 normal completion, 0 errors
    writeTempAuthStore(xdg, { opencode: { type: 'api', key: 'sk-eof-v2' } });
    const baseStart = openCodeV1RuntimeHooks.start;
    const startEntered = deferred<void>();
    const releaseStart = deferred<void>();
    let interceptedOnce = false;
    openCodeV1RuntimeHooks.start = vi.fn(async (opts) => {
      if (!interceptedOnce) {
        interceptedOnce = true;
        startEntered.resolve();
        await releaseStart.promise;
      }
      return baseStart(opts);
    });

    const send2Promise = provider.send(r1, 'turn 2 during old sse eof');
    await startEntered.promise;
    // Kill old SSE stream while replacement runtime is still booting!
    q1.close();
    await new Promise((r) => setTimeout(r, 20));
    const state = (provider as any).sessions.get(r1);
    expect(errors).toEqual([]);
    expect(state.terminalErrorEmitted).toBe(false);
    expect(state.busy).toBe(true);

    releaseStart.resolve();
    await send2Promise;
    openCodeV1RuntimeHooks.start = baseStart;
    expect(h.promptCalls).toHaveLength(2);
    expect(errors).toEqual([]);

    const q2 = h.getQueueForSession('oc-v1-heal-ses-1');
    q2.push({ type: 'message.updated', properties: { info: { id: 'm-r3-2', sessionID: 'oc-v1-heal-ses-1', parentID: h.promptCalls[1]!.body.messageID, role: 'assistant' } } });
    q2.push({ type: 'message.part.updated', properties: { part: { id: 'p-r3-2', sessionID: 'oc-v1-heal-ses-1', messageID: 'm-r3-2', type: 'text', text: 'TURN2_AFTER_EOF' } } });
    q2.push({ type: 'session.idle', properties: { sessionID: 'oc-v1-heal-ses-1' } });
    await vi.waitFor(() => expect(completes).toEqual(['TURN1_OK', 'TURN2_AFTER_EOF']));

    // 2. If replacement fails AND old SSE died during sync, streamDisconnected triggers reconnect on next send even if auth reverted
    writeTempAuthStore(xdg, { opencode: { type: 'api', key: 'sk-eof-v3' } });
    const startEntered2 = deferred<void>();
    const failStart2 = deferred<void>();
    openCodeV1RuntimeHooks.start = vi.fn(async () => {
      startEntered2.resolve();
      await failStart2.promise;
      throw new Error('replacement failed after old EOF');
    });
    const send3Promise = provider.send(r1, 'turn 3 fails after eof');
    await startEntered2.promise;
    q2.close();
    await new Promise((r) => setTimeout(r, 15));
    failStart2.reject(new Error('replacement failed after old EOF'));
    await expect(send3Promise).rejects.toThrow();
    openCodeV1RuntimeHooks.start = baseStart;
    expect(state.streamDisconnected).toBe(true);
    expect(h.promptCalls).toHaveLength(2);

    // Revert auth.json back to v2 and send turn 4 -> streamDisconnected MUST reconnect onto fresh q3 and succeed!
    writeTempAuthStore(xdg, { opencode: { type: 'api', key: 'sk-eof-v2' } });
    const prevStarts = h.getStartCalls();
    await provider.send(r1, 'turn 4 reconnects dead stream');
    expect(h.getStartCalls()).toBeGreaterThan(prevStarts);
    expect(state.streamDisconnected).toBe(false);
    const q3 = h.getQueueForSession('oc-v1-heal-ses-1');
    q3.push({ type: 'message.updated', properties: { info: { id: 'm-r3-4', sessionID: 'oc-v1-heal-ses-1', parentID: h.promptCalls[2]!.body.messageID, role: 'assistant' } } });
    q3.push({ type: 'message.part.updated', properties: { part: { id: 'p-r3-4', sessionID: 'oc-v1-heal-ses-1', messageID: 'm-r3-4', type: 'text', text: 'TURN4_RECONNECTED' } } });
    q3.push({ type: 'session.idle', properties: { sessionID: 'oc-v1-heal-ses-1' } });
    await vi.waitFor(() => expect(completes).toEqual(['TURN1_OK', 'TURN2_AFTER_EOF', 'TURN4_RECONNECTED']));

    await provider.disconnect();
  });

  it('Round4-R3-P0-4 counterexample: OpenCodeV1CliProvider rematerializes inside withProviderSessionLock right before promptAsync on initial send and expired-auth retry', async () => {
    const root = mkTemp('oc-v1-r4-remat-');
    const xdg = join(root, 'xdg');
    writeTempAuthStore(xdg, { opencode: { type: 'api', key: 'sk-expired-remat' } });
    const v1Bin = makeFakeExecutable(join(root, 'bin'), 'opencode');
    const h = makeV1Harness({ withInstanceDispose: true });

    let pauseLockCount = 0;
    const lock1Entered = deferred<void>();
    const lock1Release = deferred<void>();
    const origMessage = h.client.session.message;
    h.client.session.message = vi.fn(async (...args: any[]) => {
      pauseLockCount += 1;
      if (pauseLockCount === 1) {
        // Acquire the provider session lock right before returning from hasAcceptedPrompt
        // so the initial send waits inside submitPromptWithAcceptanceCheck for lock release.
        void (provider as any).withProviderSessionLock('oc-v1-heal-ses-1', async () => {
          lock1Entered.resolve();
          await lock1Release.promise;
        });
        await lock1Entered.promise;
      }
      return origMessage(...args);
    });

    const provider = new OpenCodeV1CliProvider({ binaryPath: v1Bin, env: { ...process.env, XDG_DATA_HOME: xdg } });
    const completes: string[] = [];
    const errors: any[] = [];
    provider.onComplete((_s, m) => completes.push(m.content));
    provider.onError((_s, e) => errors.push(e));
    await provider.connect({ binaryPath: v1Bin });

    const r1 = await provider.createSession({ sessionKey: 'v1-r4-remat', cwd: root, agentId: DEFAULT_OPENCODE_MODEL_ID });
    const serverId = 'srv-v1-remat';
    configureSharedContextRuntime({ workerUrl: 'http://127.0.0.1:1', serverId, token: 'tok-v1' });
    invalidateCloudSkillDocsIndexCache(serverId);
    const epoch1 = readCloudSkillDocsCacheEpoch(serverId);

    try {
      const dispatch1Promise = dispatchSharedContextSend(provider, r1, {
        userMessage: 'Initial send waiting on provider lock',
        deliveryId: 'd-v1-1',
        authority: {
          namespace: { scope: 'personal', projectId: 'p1', userId: 'u1' },
          authoritySource: 'processed_local',
          freshness: 'fresh',
          fallbackMode: 'none',
          providerId: 'opencode',
        },
        startupMemory: {
          reason: 'startup',
          runtimeFamily: 'transport',
          authoritySource: 'processed_local',
          sourceKind: 'local_processed',
          injectionSurface: 'message-preamble',
          items: [],
          startupBaseText: '',
          injectedText: '<cloud-skill-docs>\nV1_STALE_LOCK_SKILL\n</cloud-skill-docs>',
          managedSkillsOnly: true,
          cloudSkillDocsIndex: {
            docs: [{ id: 'd1', name: 'd1.md', folderId: null, folderPath: null, summary: 'V1_STALE_LOCK_SKILL', aiIndexMode: 'pin', shared: false, updatedAt: 1 }],
            foldedFolders: [],
            totalMatched: 1,
            truncated: false,
            visibility: 'actor_private',
          },
          cloudSkillDocsBinding: buildCloudSkillDocsBinding({ serverId, token: 'tok-v1', epoch: epoch1 }),
        },
        expectedCloudSkillDocsBinding: buildCloudSkillDocsBinding({ serverId, token: 'tok-v1', epoch: epoch1 }),
      }, {
        resolveCloudSkillDocsBeforeSend: () => {
          const liveEpoch = readCloudSkillDocsCacheEpoch(serverId);
          return {
            valid: liveEpoch === epoch1,
            expectedBinding: buildCloudSkillDocsBinding({ serverId, token: 'tok-v1', epoch: liveEpoch }),
          };
        },
      });

      await lock1Entered.promise;
      // Bump Cloud Skill Docs epoch while submitPromptWithAcceptanceCheck is blocked waiting for withProviderSessionLock
      invalidateCloudSkillDocsIndexCache(serverId);
      lock1Release.resolve();

      const res1 = await dispatch1Promise;
      expect(h.promptCalls).toHaveLength(1);
      const sent1Text = String(h.promptCalls[0]!.body.parts[0]?.text ?? '');
      expect(sent1Text).not.toContain('V1_STALE_LOCK_SKILL');
      expect(String(h.promptCalls[0]!.body.system ?? '')).not.toContain('V1_STALE_LOCK_SKILL');
      expect(res1.payload.startupMemory?.cloudSkillDocsIndex).toBeUndefined();

      const q1 = h.getQueueForSession('oc-v1-heal-ses-1');
      q1.push({ type: 'message.updated', properties: { info: { id: 'm-r4-1', sessionID: 'oc-v1-heal-ses-1', parentID: h.promptCalls[0]!.body.messageID, role: 'assistant' } } });
      q1.push({ type: 'message.part.updated', properties: { part: { id: 'p-r4-1', sessionID: 'oc-v1-heal-ses-1', messageID: 'm-r4-1', type: 'text', text: 'R4_T1_OK' } } });
      q1.push({ type: 'session.idle', properties: { sessionID: 'oc-v1-heal-ses-1' } });
      await vi.waitFor(() => expect(completes).toEqual(['R4_T1_OK']));

      // Turn 2: fresh skill index arrives, hits 401 api_key_expired, and while auth-heal waits for lock,
      // epoch invalidates AGAIN -> the retry promptAsync MUST rematerialize inside lock and strip V1_HEAL_LOCK_SKILL!
      invalidateCloudSkillDocsIndexCache(serverId);
      const epoch2 = readCloudSkillDocsCacheEpoch(serverId);
      const healLockEntered = deferred<void>();
      const healLockRelease = deferred<void>();
      const origDispose = h.client.instance.dispose;
      h.client.instance.dispose = vi.fn(async (...args: any[]) => {
        const res = await origDispose(...args);
        void (provider as any).withProviderSessionLock('oc-v1-heal-ses-1', async () => {
          healLockEntered.resolve();
          await healLockRelease.promise;
        });
        await healLockEntered.promise;
        return res;
      });

      const dispatch2Promise = dispatchSharedContextSend(provider, r1, {
        userMessage: 'Turn 2 hits 401 then invalidates before retry promptAsync',
        deliveryId: 'd-v1-2',
        authority: {
          namespace: { scope: 'personal', projectId: 'p1', userId: 'u1' },
          authoritySource: 'processed_local',
          freshness: 'fresh',
          fallbackMode: 'none',
          providerId: 'opencode',
        },
        startupMemory: {
          reason: 'startup',
          runtimeFamily: 'transport',
          authoritySource: 'processed_local',
          sourceKind: 'local_processed',
          injectionSurface: 'message-preamble',
          items: [],
          startupBaseText: '',
          injectedText: '<cloud-skill-docs>\nV1_HEAL_LOCK_SKILL\n</cloud-skill-docs>',
          managedSkillsOnly: true,
          cloudSkillDocsIndex: {
            docs: [{ id: 'd2', name: 'd2.md', folderId: null, folderPath: null, summary: 'V1_HEAL_LOCK_SKILL', aiIndexMode: 'pin', shared: false, updatedAt: 2 }],
            foldedFolders: [],
            totalMatched: 1,
            truncated: false,
            visibility: 'actor_private',
          },
          cloudSkillDocsBinding: buildCloudSkillDocsBinding({ serverId, token: 'tok-v1', epoch: epoch2 }),
        },
        expectedCloudSkillDocsBinding: buildCloudSkillDocsBinding({ serverId, token: 'tok-v1', epoch: epoch2 }),
      }, {
        resolveCloudSkillDocsBeforeSend: () => {
          const liveEpoch = readCloudSkillDocsCacheEpoch(serverId);
          return {
            valid: liveEpoch === epoch2,
            expectedBinding: buildCloudSkillDocsBinding({ serverId, token: 'tok-v1', epoch: liveEpoch }),
          };
        },
      });
      await dispatch2Promise;
      expect(h.promptCalls).toHaveLength(2);
      expect(String(h.promptCalls[1]!.body.parts[0]?.text ?? '')).toContain('V1_HEAL_LOCK_SKILL');

      const q2 = h.getQueueForSession('oc-v1-heal-ses-1');
      q2.push({
        type: 'message.updated',
        properties: {
          info: {
            id: 'm-r4-asst-2',
            sessionID: 'oc-v1-heal-ses-1',
            parentID: h.promptCalls[1]!.body.messageID,
            role: 'assistant',
            providerID: 'opencode',
            modelID: 'big-pickle',
          },
        },
      });
      q2.push({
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

      await healLockEntered.promise;
      invalidateCloudSkillDocsIndexCache(serverId);
      healLockRelease.resolve();

      await vi.waitFor(() => expect(h.promptCalls).toHaveLength(3), { timeout: 5_000 });
      expect(String(h.promptCalls[2]!.body.parts[0]?.text ?? '')).not.toContain('V1_HEAL_LOCK_SKILL');
      expect(String(h.promptCalls[2]!.body.system ?? '')).not.toContain('V1_HEAL_LOCK_SKILL');
      expect(errors).toEqual([]);

      const q3 = h.getQueueForSession('oc-v1-heal-ses-1');
      q3.push({ type: 'message.updated', properties: { info: { id: 'm-r4-3', sessionID: 'oc-v1-heal-ses-1', parentID: h.promptCalls[2]!.body.messageID, role: 'assistant' } } });
      q3.push({ type: 'message.part.updated', properties: { part: { id: 'p-r4-3', sessionID: 'oc-v1-heal-ses-1', messageID: 'm-r4-3', type: 'text', text: 'R4_T2_HEALED_OK' } } });
      q3.push({ type: 'session.idle', properties: { sessionID: 'oc-v1-heal-ses-1' } });
      await vi.waitFor(() => expect(completes).toEqual(['R4_T1_OK', 'R4_T2_HEALED_OK']));
    } finally {
      __clearCloudSkillDocsIndexCacheForTests();
      await provider.disconnect();
    }
  });

  it('counterexample (tsk_81b5c23108): emits ascending 48-bit OpenCode messageIDs (< assistant counter=1, retry > initial, stable deliveryId)', async () => {
    const root = mkTemp('oc-v1-msg-order-');
    const xdg = join(root, 'xdg');
    writeTempAuthStore(xdg, { opencode: { type: 'api', key: 'sk-order-expired' } });
    const v1Bin = makeFakeExecutable(join(root, 'bin'), 'opencode');
    const prevQueueDbPath = process.env.IMCODES_TRANSPORT_QUEUE_DB_PATH;
    process.env.IMCODES_TRANSPORT_QUEUE_DB_PATH = join(root, 'transport-queue.sqlite');
    resetTransportQueueStoreForTests();
    const h = makeV1Harness();
    const provider = new OpenCodeV1CliProvider({ binaryPath: v1Bin, env: { ...process.env, XDG_DATA_HOME: xdg } });
    const completes: string[] = [];
    provider.onComplete((_s, m) => completes.push(m.content));

    let provider2: OpenCodeV1CliProvider | null = null;
    let provider3: OpenCodeV1CliProvider | null = null;
    let provider4: OpenCodeV1CliProvider | null = null;
    let provider5: OpenCodeV1CliProvider | null = null;
    try {
      await provider.connect({ binaryPath: v1Bin });
      const r1 = await provider.createSession({ sessionKey: 'order-1', cwd: root, agentId: DEFAULT_OPENCODE_MODEL_ID });

      const payload = {
        userMessage: 'first attempt',
        assembledMessage: 'first attempt',
        deliveryId: 'order-delivery-1',
        attachments: [],
        authority: {
          namespace: { scope: 'personal' as const, projectId: 'p1', userId: 'u1' },
          authoritySource: 'processed_local' as const,
          freshness: 'fresh' as const,
          fallbackMode: 'none' as const,
          providerId: 'opencode',
        },
        context: {
          requiredAuthoredContext: [],
          advisoryAuthoredContext: [],
          appliedDocumentVersionIds: [],
          diagnostics: [],
        },
      };
      const beforeOrderKey = ((BigInt(Date.now()) * 0x1000n) & 0xffffffffffffn).toString(16).padStart(12, '0');
      await provider.send(r1, payload);
      const afterOrderKey = ((BigInt(Date.now()) * 0x1000n) & 0xffffffffffffn).toString(16).padStart(12, '0');
      const firstMsgId = h.promptCalls[0]!.body.messageID as string;
      expect(firstMsgId).toMatch(/^msg_[0-9a-f]{26}$/);
      const firstPrefix = firstMsgId.slice(4, 16);
      expect(firstPrefix >= beforeOrderKey).toBe(true);
      expect(firstPrefix <= afterOrderKey).toBe(true);
      // OpenCode's Identifier.ascending starts at counter=1 within the ms -> strictly greater than counter=0 prompt.
      const sameMsAssistantId = `msg_${firstPrefix.slice(0, 9)}001aaaaaaaaaaaaaa`;
      expect(sameMsAssistantId > firstMsgId).toBe(true);

      h.getQueueForSession('oc-v1-heal-ses-1').push({
        type: 'session.error',
        properties: { sessionID: 'oc-v1-heal-ses-1', messageID: firstMsgId, error: { status: 401, code: 'api_key_expired', message: 'api_key_expired' } },
      });
      await vi.waitFor(() => expect(h.promptCalls).toHaveLength(2));
      const retryMsgId = h.promptCalls[1]!.body.messageID as string;
      expect(retryMsgId).toMatch(/^msg_[0-9a-f]{26}$/);
      expect(retryMsgId > firstMsgId).toBe(true);

      const q2 = h.getQueueForSession('oc-v1-heal-ses-1');
      q2.push({ type: 'message.updated', properties: { info: { id: 'm-ord-ok', sessionID: 'oc-v1-heal-ses-1', parentID: retryMsgId, role: 'assistant' } } });
      q2.push({ type: 'message.part.updated', properties: { part: { id: 'p-ord-ok', sessionID: 'oc-v1-heal-ses-1', messageID: 'm-ord-ok', type: 'text', text: 'ORDER_OK' } } });
      q2.push({ type: 'session.idle', properties: { sessionID: 'oc-v1-heal-ses-1' } });
      await vi.waitFor(() => expect(completes).toEqual(['ORDER_OK']));

      // 1. Cold restart WITH durable SQLite binding + >150 later messages: resolves firstMsgId in O(1) via session.message without history scan.
      await new Promise((r) => setTimeout(r, 5));
      __clearOpenCodeDeliveryMessageIdCacheForTests();
      resetTransportQueueStoreForTests();
      h.client.session.messages.mockClear();
      h.client.session.message.mockImplementation(async (req: any) => {
        if (req?.path?.messageID === firstMsgId) {
          return { data: { info: { id: firstMsgId, role: 'user' } } };
        }
        return { data: null };
      });
      provider2 = new OpenCodeV1CliProvider({ binaryPath: v1Bin, env: { ...process.env, XDG_DATA_HOME: xdg } });
      await provider2.connect({ binaryPath: v1Bin });
      const r2 = await provider2.createSession({ sessionKey: 'order-1', cwd: root, skipCreate: true, resumeId: 'oc-v1-heal-ses-1' });
      await provider2.send(r2, payload);
      expect((h.client.session.message.mock.calls.at(-1)?.[0] as { path?: { messageID?: string } })?.path?.messageID).toBe(firstMsgId);
      expect(h.client.session.messages).not.toHaveBeenCalled();
      expect(h.promptCalls).toHaveLength(2);
      expect((provider2 as any).sessions.get(r2)?.deliveryMessageId).toBe(firstMsgId);

      // 2. Cold restart WITHOUT durable binding when session history exceeds old 100-message window (>150 later messages):
      // full provider history query finds accepted record at index 0 and does NOT re-issue promptAsync.
      __clearOpenCodeDeliveryMessageIdCacheForTests();
      const overflowDeliveryId = 'window-overflow-1';
      const overflowSuffix = createHash('sha256')
        .update('oc-v1-heal-ses-1')
        .update('\0')
        .update(overflowDeliveryId)
        .digest('hex')
        .slice(0, 14);
      const olderTsPrefix = ((BigInt(Date.now() - 60_000) * 0x1000n) & 0xffffffffffffn).toString(16).padStart(12, '0');
      const overflowAcceptedId = `msg_${olderTsPrefix}${overflowSuffix}`;
      const overflowHistory = [
        { info: { id: overflowAcceptedId, role: 'user' } },
        ...Array.from({ length: 150 }, (_, idx) => ({
          info: { id: `msg_later_${idx}`, role: idx % 2 === 0 ? 'assistant' : 'user' },
        })),
      ];
      h.client.session.message.mockResolvedValue({ data: null });
      h.client.session.messages.mockClear();
      h.client.session.messages.mockImplementation(async (req: any) => {
        if (typeof req?.query?.limit === 'number') {
          return { data: overflowHistory.slice(-req.query.limit) };
        }
        return { data: overflowHistory };
      });
      provider3 = new OpenCodeV1CliProvider({ binaryPath: v1Bin, env: { ...process.env, XDG_DATA_HOME: xdg } });
      await provider3.connect({ binaryPath: v1Bin });
      const r3 = await provider3.createSession({ sessionKey: 'order-overflow', cwd: root, skipCreate: true, resumeId: 'oc-v1-heal-ses-1' });
      await provider3.send(r3, { ...payload, deliveryId: overflowDeliveryId });
      expect(h.client.session.messages).toHaveBeenCalledTimes(1);
      expect((h.client.session.messages.mock.calls[0]?.[0] as { query?: { limit?: unknown } })?.query?.limit).toBeUndefined();
      expect(h.promptCalls).toHaveLength(2);
      expect((provider3 as any).sessions.get(r3)?.deliveryMessageId).toBe(overflowAcceptedId);

      // 3. Direct exact lookup of pre-upgrade legacy full-SHA256 messageID at arbitrary depth (>150 messages): resolves via session.message without history scan.
      __clearOpenCodeDeliveryMessageIdCacheForTests();
      const legacyDigest = createHash('sha256')
        .update('oc-v1-heal-ses-1')
        .update('\0')
        .update('legacy-delivery-1')
        .digest('hex')
        .slice(0, 26);
      const legacyId = `msg_${legacyDigest}`;
      h.client.session.messages.mockClear();
      h.client.session.message.mockImplementation(async (req: any) => {
        if (req?.path?.messageID === legacyId) {
          return { data: { info: { id: legacyId, role: 'user' } } };
        }
        return { data: null };
      });
      provider4 = new OpenCodeV1CliProvider({ binaryPath: v1Bin, env: { ...process.env, XDG_DATA_HOME: xdg } });
      await provider4.connect({ binaryPath: v1Bin });
      const r4 = await provider4.createSession({ sessionKey: 'order-legacy', cwd: root, skipCreate: true, resumeId: 'oc-v1-heal-ses-1' });
      await provider4.send(r4, { ...payload, deliveryId: 'legacy-delivery-1' });
      expect((h.client.session.message.mock.calls.at(-1)?.[0] as { path?: { messageID?: string } })?.path?.messageID).toBe(legacyId);
      expect(h.client.session.messages).not.toHaveBeenCalled();
      expect(h.promptCalls).toHaveLength(2);
      expect((provider4 as any).sessions.get(r4)?.deliveryMessageId).toBe(legacyId);

      // 4. Incomplete / truncated session.messages response MUST NOT be treated as unaccepted (never re-submits promptAsync).
      __clearOpenCodeDeliveryMessageIdCacheForTests();
      h.client.session.message.mockResolvedValue({ data: null });
      h.client.session.messages.mockResolvedValueOnce({
        data: overflowHistory.slice(-100),
        truncated: true,
      } as any);
      provider5 = new OpenCodeV1CliProvider({ binaryPath: v1Bin, env: { ...process.env, XDG_DATA_HOME: xdg } });
      await provider5.connect({ binaryPath: v1Bin });
      const r5 = await provider5.createSession({ sessionKey: 'order-incomplete', cwd: root, skipCreate: true, resumeId: 'oc-v1-heal-ses-1' });
      await expect(provider5.send(r5, { ...payload, deliveryId: 'incomplete-history-1' })).rejects.toThrow();
      expect(h.promptCalls).toHaveLength(2);
    } finally {
      await provider5?.disconnect();
      await provider4?.disconnect();
      await provider3?.disconnect();
      await provider2?.disconnect();
      await provider.disconnect();
      if (prevQueueDbPath === undefined) {
        delete process.env.IMCODES_TRANSPORT_QUEUE_DB_PATH;
      } else {
        process.env.IMCODES_TRANSPORT_QUEUE_DB_PATH = prevQueueDbPath;
      }
      resetTransportQueueStoreForTests();
    }
  });
});
