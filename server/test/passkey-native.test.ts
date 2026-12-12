import vm from 'node:vm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  generateRegistrationOptionsMock,
  generateAuthenticationOptionsMock,
} = vi.hoisted(() => ({
  generateRegistrationOptionsMock: vi.fn(async (opts: Record<string, unknown>) => ({
    challenge: 'reg-challenge-1',
    rp: { id: opts.rpID ?? 'localhost', name: 'IM.codes' },
    user: { id: 'dXNlcg', name: 'Mobile User', displayName: 'Mobile User' },
    pubKeyCredParams: [],
  })),
  generateAuthenticationOptionsMock: vi.fn(async (opts: Record<string, unknown>) => ({
    challenge: 'auth-challenge-default',
    rpId: opts.rpID ?? 'localhost',
  })),
}));

vi.mock('@simplewebauthn/server', () => ({
  generateRegistrationOptions: generateRegistrationOptionsMock,
  generateAuthenticationOptions: generateAuthenticationOptionsMock,
  verifyRegistrationResponse: vi.fn(),
  verifyAuthenticationResponse: vi.fn(),
}));

import { buildApp } from '../src/index.js';
import type { Env } from '../src/env.js';
import type { Database } from '../src/db/client.js';

interface MemChallenge {
  id: string;
  challenge: string;
  user_id: string | null;
  display_name: string;
  expires_at: number;
  created_at: number;
}

function makeNativeTestDb() {
  const settings = new Map<string, string>();
  const passkeyChallenges = new Map<string, MemChallenge>();
  const norm = (sql: string) => sql.toLowerCase().replace(/\s+/g, ' ').trim();

  const db: Database = {
    queryOne: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T | null> => {
      const s = norm(sql);
      if (s.includes('from settings where key = $1')) {
        const val = settings.get(String(params[0]));
        return val !== undefined ? ({ value: val } as T) : null;
      }
      if (s.includes('from passkey_challenges where id = $1')) {
        const row = passkeyChallenges.get(String(params[0]));
        return (row ? { ...row } : null) as T | null;
      }
      return null;
    },
    query: async <T = unknown>() => [] as T[],
    execute: async (sql: string, params: unknown[] = []): Promise<{ changes: number }> => {
      const s = norm(sql);
      if (s.startsWith('insert into passkey_challenges')) {
        passkeyChallenges.set(String(params[0]), {
          id: String(params[0]),
          challenge: String(params[1]),
          user_id: (params[2] as string | null) ?? null,
          display_name: String(params[3]),
          expires_at: Number(params[4]),
          created_at: Number(params[5]),
        });
        return { changes: 1 };
      }
      if (s.startsWith('delete from passkey_challenges where expires_at < $1')) {
        const cutoff = Number(params[0]);
        for (const [k, v] of passkeyChallenges) {
          if (v.expires_at < cutoff) passkeyChallenges.delete(k);
        }
        return { changes: 0 };
      }
      return { changes: 0 };
    },
    exec: async () => undefined,
    close: async () => undefined,
    transaction: async <T>(fn: (tx: Database) => Promise<T>): Promise<T> => fn(db),
  };

  return { db, settings, passkeyChallenges };
}

function makeEnv(db: Database): Env {
  return {
    DB: db,
    JWT_SIGNING_KEY: 'test-signing-key-32chars-padding!!',
    BOT_ENCRYPTION_KEY: 'abcdef0123456789'.repeat(2),
    SERVER_URL: 'https://app.im.codes',
    ALLOWED_ORIGINS: 'https://app.im.codes',
    TRUSTED_PROXIES: '',
    BIND_HOST: '127.0.0.1',
    PORT: '3000',
    NODE_ENV: 'production',
  } as Env;
}

interface MockElement {
  id: string;
  textContent: string;
  disabled: boolean;
  dataset: Record<string, string>;
  style: Record<string, string>;
  method: string;
  action: string;
  name: string;
  value: string;
  children: MockElement[];
  listeners: Record<string, Array<() => void>>;
  addEventListener: (event: string, fn: () => void) => void;
  appendChild: (el: MockElement) => void;
  submit: () => void;
  click: () => void;
}

function extractInlineScript(html: string, nonce: string): string {
  const open = `<script nonce="${nonce}">`;
  const start = html.indexOf(open);
  expect(start).toBeGreaterThan(-1);
  const end = html.indexOf('</script>', start);
  expect(end).toBeGreaterThan(start);
  return html.slice(start + open.length, end);
}

function runNativePageScript(
  html: string,
  nonce: string,
  opts: {
    language?: string;
    isSecureContext?: boolean;
    publicKeyCredentialDefined?: boolean;
    setTimeoutImpl?: (fn: () => void, ms: number) => number;
    clearTimeoutImpl?: (id: number) => void;
    nowImpl?: () => number;
    credentialsGet?: (arg: { publicKey: Record<string, unknown> }) => Promise<unknown>;
    credentialsCreate?: (arg: { publicKey: Record<string, unknown> }) => Promise<unknown>;
    fetchImpl?: (url: string, init?: RequestInit) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;
  },
) {
  const script = extractInlineScript(html, nonce);
  const elements = new Map<string, MockElement>();
  const submittedForms: Array<{ action: string; method: string; json: string }> = [];

  const makeEl = (id: string): MockElement => ({
    id,
    textContent: '',
    disabled: false,
    dataset: {},
    style: {},
    method: '',
    action: '',
    name: '',
    value: '',
    children: [],
    listeners: {},
    addEventListener(event, fn) {
      (this.listeners[event] ??= []).push(fn);
    },
    appendChild(child) {
      this.children.push(child);
    },
    submit() {
      const jsonInput = this.children.find((c) => c.name === 'json');
      submittedForms.push({
        action: this.action,
        method: this.method,
        json: jsonInput?.value ?? '',
      });
    },
    click() {
      if (this.disabled) return;
      for (const fn of this.listeners.click ?? []) fn();
    },
  });

  for (const id of ['sp', 'st', 'gd', 'er', 'rt']) {
    elements.set(id, makeEl(id));
  }
  const body = makeEl('body');

  const context: Record<string, unknown> = {
    document: {
      cookie: 'rcc_csrf=csrf-token-1',
      body,
      getElementById: (id: string) => elements.get(id) ?? null,
      createElement: (tag: string) => makeEl(tag),
    },
    navigator: {
      language: opts.language ?? 'zh-CN',
      credentials: {
        get: opts.credentialsGet ?? (async () => null),
        create: opts.credentialsCreate ?? (async () => null),
      },
    },
    fetch: opts.fetchImpl ?? (async () => ({ ok: false, status: 500, json: async () => null })),
    atob: (s: string) => Buffer.from(s, 'base64').toString('binary'),
    btoa: (s: string) => Buffer.from(s, 'binary').toString('base64'),
    Uint8Array,
    RegExp,
    JSON,
    Object,
    Array,
    String,
    Error,
    Promise,
    Date: opts.nowImpl ? { now: opts.nowImpl } : Date,
    encodeURIComponent,
    decodeURIComponent,
  };
  if (opts.isSecureContext !== undefined || opts.publicKeyCredentialDefined !== undefined) {
    context.window = {
      isSecureContext: opts.isSecureContext ?? true,
    };
    if (opts.publicKeyCredentialDefined ?? true) {
      context.PublicKeyCredential = function PublicKeyCredential() {};
    }
  }
  if (opts.setTimeoutImpl) context.setTimeout = opts.setTimeoutImpl;
  if (opts.clearTimeoutImpl) context.clearTimeout = opts.clearTimeoutImpl;

  vm.runInNewContext(script, context);
  return { elements, submittedForms };
}

async function flushMicrotasks(turns = 10) {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

describe('passkey native iOS ASWebAuthenticationSession flow', () => {
  beforeEach(() => {
    let seq = 0;
    generateAuthenticationOptionsMock.mockReset().mockImplementation(async (opts: Record<string, unknown>) => {
      seq += 1;
      return {
        challenge: Buffer.from(`auth-ch-${seq}`).toString('base64url'),
        rpId: opts.rpID ?? 'localhost',
      };
    });
    generateRegistrationOptionsMock.mockReset().mockImplementation(async (opts: Record<string, unknown>) => ({
      challenge: Buffer.from('reg-ch-1').toString('base64url'),
      rp: { id: opts.rpID ?? 'localhost', name: 'IM.codes' },
      user: { id: Buffer.from('user-1').toString('base64url'), name: 'Mobile User', displayName: 'Mobile User' },
      pubKeyCredParams: [],
    }));
  });

  it('pre-generates login options & persists single-use challenge on GET /native (while keeping register unseeded)', async () => {
    const store = makeNativeTestDb();
    const app = buildApp(makeEnv(store.db));

    const loginRes = await app.request('/api/auth/passkey/native?callback=imcodes%3A%2F%2Fauth', {
      headers: { host: 'hk.im.codes' },
    });
    expect(loginRes.status).toBe(200);
    expect(loginRes.headers.get('cache-control')).toBe('no-store');
    expect(store.passkeyChallenges.size).toBe(1);
    const saved = [...store.passkeyChallenges.values()][0]!;
    expect(saved.user_id).toBeNull();
    const loginHtml = await loginRes.text();
    expect(loginHtml).toContain(`"challengeId":"${saved.id}"`);
    expect(loginHtml).toContain(`"challenge":"${saved.challenge}"`);

    const regRes = await app.request('/api/auth/passkey/native?callback=imcodes%3A%2F%2Fauth&action=register');
    expect(regRes.status).toBe(200);
    expect(store.passkeyChallenges.size).toBe(1); // register GET does not pre-mint a challenge
    const regHtml = await regRes.text();
    expect(regHtml).toContain('var INITIAL_OPTS=null;');
  });

  it('invokes navigator.credentials.get synchronously inside user tap with ZERO preceding fetch after auto-start NotAllowedError', async () => {
    const store = makeNativeTestDb();
    const app = buildApp(makeEnv(store.db));
    const res = await app.request('/api/auth/passkey/native?callback=imcodes%3A%2F%2Fauth');
    const html = await res.text();
    const csp = res.headers.get('content-security-policy') ?? '';
    const nonce = csp.match(/script-src 'nonce-([a-f0-9]+)'/)![1]!;
    const initialChallengeId = [...store.passkeyChallenges.keys()][0]!;

    const events: string[] = [];
    const fetchSpy = vi.fn(async () => {
      events.push('fetch');
      return { ok: true, status: 200, json: async () => ({}) };
    });

    let getCount = 0;
    const credentialsGet = vi.fn((arg: { publicKey: Record<string, unknown> }) => {
      getCount += 1;
      events.push(`get:${getCount}`);
      expect(arg.publicKey.challenge).toBeInstanceOf(ArrayBuffer);
      if (getCount === 1) {
        const err = new Error('The operation is not allowed at this time because the page does not have focus or user activation.');
        err.name = 'NotAllowedError';
        return Promise.reject(err);
      }
      return Promise.resolve({
        id: 'cred-1',
        rawId: new Uint8Array([1, 2, 3]).buffer,
        type: 'public-key',
        response: {
          authenticatorData: new Uint8Array([4]).buffer,
          clientDataJSON: new Uint8Array([5]).buffer,
          signature: new Uint8Array([6]).buffer,
          userHandle: new Uint8Array([7]).buffer,
        },
        getClientExtensionResults: () => ({}),
      });
    });

    const { elements, submittedForms } = runNativePageScript(html, nonce, {
      language: 'zh-CN',
      credentialsGet,
      fetchImpl: fetchSpy,
    });
    await flushMicrotasks();

    // Auto-start blocked by iOS WebKit -> clean tap prompt with localized iCloud Keychain + alternate login guide, NEVER "Cancelled", zero network calls
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(elements.get('st')!.textContent).toBe('请轻触下方按钮以调起系统通行密钥弹窗');
    expect(elements.get('rt')!.style.display).toBe('inline-block');
    expect(elements.get('rt')!.textContent).toBe('使用通行密钥登录');
    expect(elements.get('gd')!.style.display).toBe('block');
    expect(elements.get('gd')!.textContent).toContain('密码与钥匙串');
    expect(elements.get('gd')!.textContent).toContain('使用密码');

    // User taps CTA button -> navigator.credentials.get MUST fire synchronously in the click call stack before any await/fetch
    elements.get('rt')!.click();
    expect(events).toEqual(['get:1', 'get:2']);
    expect(fetchSpy).not.toHaveBeenCalled();

    await flushMicrotasks();
    expect(submittedForms).toHaveLength(1);
    expect(submittedForms[0]!.action).toContain('/api/auth/passkey/login/complete?native=1');
    expect(JSON.parse(submittedForms[0]!.json)).toMatchObject({ challengeId: initialChallengeId });
  });

  it('shows localized iCloud Keychain guidance on user-tap NotAllowedError and fetches a fresh challenge for Retry', async () => {
    const store = makeNativeTestDb();
    const app = buildApp(makeEnv(store.db));
    const res = await app.request('/api/auth/passkey/native?callback=imcodes%3A%2F%2Fauth');
    const html = await res.text();
    const nonce = (res.headers.get('content-security-policy') ?? '').match(/script-src 'nonce-([a-f0-9]+)'/)![1]!;
    const initialChallengeId = [...store.passkeyChallenges.keys()][0]!;

    const fetchSpy = vi.fn(async (url: string) => {
      expect(url).toBe('/api/auth/passkey/login/begin');
      const beginRes = await app.request('/api/auth/passkey/login/begin', { method: 'POST' });
      const data = await beginRes.json();
      return { ok: true, status: 200, json: async () => data };
    });

    let call = 0;
    const credentialsGet = vi.fn(() => {
      call += 1;
      if (call <= 2) {
        const err = new Error('NotAllowedError');
        err.name = 'NotAllowedError';
        return Promise.reject(err);
      }
      return Promise.resolve({
        id: 'cred-2',
        rawId: new Uint8Array([9]).buffer,
        type: 'public-key',
        response: {
          authenticatorData: new Uint8Array([10]).buffer,
          clientDataJSON: new Uint8Array([11]).buffer,
          signature: new Uint8Array([12]).buffer,
          userHandle: null,
        },
        getClientExtensionResults: () => ({}),
      });
    });

    const { elements, submittedForms } = runNativePageScript(html, nonce, {
      language: 'zh-CN',
      credentialsGet,
      fetchImpl: fetchSpy,
    });
    await flushMicrotasks();

    // First tap fails with NotAllowedError (e.g. China Apple ID iCloud Keychain disabled)
    elements.get('rt')!.click();
    await vi.waitFor(() => {
      expect(elements.get('st')!.textContent).toBe('未能打开通行密钥弹窗');
      expect(elements.get('rt')!.disabled).toBe(false);
    });

    expect(elements.get('gd')!.style.display).toBe('block');
    expect(elements.get('gd')!.textContent).toContain('密码与钥匙串');
    expect(elements.get('gd')!.textContent).toContain('自动填充与密码');
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Retry uses the newly prefetched challengeId synchronously (no extra fetch on Retry click)
    const freshChallengeId = [...store.passkeyChallenges.keys()].find((id) => id !== initialChallengeId)!;
    expect(freshChallengeId).toBeTruthy();

    elements.get('rt')!.click();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(submittedForms).toHaveLength(1));
    expect(JSON.parse(submittedForms[0]!.json)).toMatchObject({ challengeId: freshChallengeId });
  });

  it('prefetches register options so action=register tap calls credentials.create synchronously without waiting on fetch', async () => {
    const store = makeNativeTestDb();
    const app = buildApp(makeEnv(store.db));
    const res = await app.request('/api/auth/passkey/native?callback=imcodes%3A%2F%2Fauth&action=register');
    const html = await res.text();
    const nonce = (res.headers.get('content-security-policy') ?? '').match(/script-src 'nonce-([a-f0-9]+)'/)![1]!;

    const fetchSpy = vi.fn(async (url: string) => {
      expect(url).toBe('/api/auth/passkey/register/begin');
      const beginRes = await app.request('/api/auth/passkey/register/begin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{"displayName":"Mobile User"}',
      });
      return { ok: beginRes.ok, status: beginRes.status, json: async () => beginRes.json() };
    });

    let createCall = 0;
    const credentialsCreate = vi.fn((arg: { publicKey: Record<string, unknown> }) => {
      createCall += 1;
      expect(arg.publicKey.challenge).toBeInstanceOf(ArrayBuffer);
      if (createCall === 1) {
        const err = new Error('NotAllowedError');
        err.name = 'NotAllowedError';
        return Promise.reject(err);
      }
      return Promise.resolve({
        id: 'new-cred-1',
        rawId: new Uint8Array([1]).buffer,
        type: 'public-key',
        response: {
          attestationObject: new Uint8Array([2]).buffer,
          clientDataJSON: new Uint8Array([3]).buffer,
        },
        getClientExtensionResults: () => ({}),
      });
    });

    const { elements, submittedForms } = runNativePageScript(html, nonce, {
      language: 'en-US',
      credentialsCreate,
      fetchImpl: fetchSpy,
    });
    await vi.waitFor(() => {
      expect(elements.get('st')!.textContent).toBe('Tap below to open the system Passkey prompt');
      expect(elements.get('rt')!.disabled).toBe(false);
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(elements.get('rt')!.textContent).toBe('Create Passkey');

    // User tap reuses the unconsumed prefetched register challenge synchronously (zero fetch before create)
    elements.get('rt')!.click();
    expect(createCall).toBe(2);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(submittedForms).toHaveLength(1));
    expect(submittedForms[0]!.action).toContain('/api/auth/passkey/register/complete?native=1');
  });

  it('prechecks isSecureContext=false and missing PublicKeyCredential without calling navigator.credentials', async () => {
    const store = makeNativeTestDb();
    const app = buildApp(makeEnv(store.db));
    const res = await app.request('/api/auth/passkey/native?callback=imcodes%3A%2F%2Fauth&action=login', {
      headers: { host: 'app.im.codes' },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    const csp = res.headers.get('content-security-policy') ?? '';
    const nonce = csp.match(/script-src 'nonce-([a-f0-9]+)'/)![1]!;

    const credsGet = vi.fn(async () => null);
    const { elements: insecureEls } = runNativePageScript(html, nonce, {
      language: 'zh-CN',
      isSecureContext: false,
      publicKeyCredentialDefined: true,
      credentialsGet: credsGet,
    });
    await flushMicrotasks();
    expect(credsGet).not.toHaveBeenCalled();
    expect(insecureEls.get('st')!.textContent).toBe('认证失败');
    expect(insecureEls.get('er')!.textContent).toContain('HTTPS');

    const { elements: unsupportedEls } = runNativePageScript(html, nonce, {
      language: 'en-US',
      isSecureContext: true,
      publicKeyCredentialDefined: false,
      credentialsGet: credsGet,
    });
    await flushMicrotasks();
    expect(credsGet).not.toHaveBeenCalled();
    expect(unsupportedEls.get('st')!.textContent).toBe('Authentication failed');
    expect(unsupportedEls.get('er')!.textContent).toContain('not supported');
  });

  it('classifies SecurityError, NotSupportedError, InvalidStateError, and manages the 7s slow-prompt watchdog timer', async () => {
    const store = makeNativeTestDb();
    const app = buildApp(makeEnv(store.db));
    const res = await app.request('/api/auth/passkey/native?callback=imcodes%3A%2F%2Fauth&action=login', {
      headers: { host: 'app.im.codes' },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    const csp = res.headers.get('content-security-policy') ?? '';
    const nonce = csp.match(/script-src 'nonce-([a-f0-9]+)'/)![1]!;

    let timerIdCounter = 0;
    const timers = new Map<number, () => void>();
    let resolveCreds!: (v: unknown) => void;
    let rejectCreds!: (e: Error) => void;

    const scheduledMs: number[] = [];
    const clearedIds: number[] = [];

    const { elements } = runNativePageScript(html, nonce, {
      language: 'zh-CN',
      isSecureContext: true,
      publicKeyCredentialDefined: true,
      setTimeoutImpl: (fn, ms) => {
        timerIdCounter += 1;
        scheduledMs.push(ms);
        timers.set(timerIdCounter, fn);
        return timerIdCounter;
      },
      clearTimeoutImpl: (id) => {
        clearedIds.push(id);
        timers.delete(id);
      },
      credentialsGet: () =>
        new Promise((resolve, reject) => {
          resolveCreds = resolve;
          rejectCreds = reject;
        }),
    });

    await flushMicrotasks();
    expect(scheduledMs).toEqual([7000]);
    expect(elements.get('gd')!.style.display).toBe('none');

    // Simulate slow iOS / iCloud prompt watchdog firing at 7s
    const watchdog = timers.get(1);
    expect(watchdog).toBeTypeOf('function');
    watchdog!();
    expect(elements.get('gd')!.style.display).toBe('block');
    expect(elements.get('gd')!.textContent).toContain('钥匙串');

    // Reject with SecurityError -> watchdog cleared and localized SecurityError message shown
    const secErr = new Error('The operation is insecure.');
    secErr.name = 'SecurityError';
    rejectCreds(secErr);
    await flushMicrotasks();
    expect(clearedIds).toContain(1);
    expect(elements.get('st')!.textContent).toBe('认证失败');
    expect(elements.get('er')!.textContent).toContain('RP ID');

    // NotSupportedError and InvalidStateError also map cleanly
    const notSup = new Error('Unsupported operation');
    notSup.name = 'NotSupportedError';
    const { elements: notSupEls } = runNativePageScript(html, nonce, {
      language: 'en-US',
      isSecureContext: true,
      publicKeyCredentialDefined: true,
      credentialsGet: async () => { throw notSup; },
    });
    await flushMicrotasks();
    expect(notSupEls.get('er')!.textContent).toContain('cannot complete the Passkey request');

    const invErr = new Error('Already registered');
    invErr.name = 'InvalidStateError';
    const { elements: invEls } = runNativePageScript(html, nonce, {
      language: 'zh-CN',
      isSecureContext: true,
      publicKeyCredentialDefined: true,
      credentialsGet: async () => { throw invErr; },
    });
    await flushMicrotasks();
    expect(invEls.get('er')!.textContent).toContain('已存在该账号的通行密钥');

    // Next tap resolves quickly and clears its slow timer before it ever fires
    const fetchOk = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ challengeId: 'c2', challenge: Buffer.from('abc').toString('base64url') }),
    }));
    const { elements: els2, submittedForms } = runNativePageScript(html, nonce, {
      language: 'en-US',
      isSecureContext: true,
      publicKeyCredentialDefined: true,
      fetchImpl: fetchOk,
      setTimeoutImpl: (fn, ms) => {
        timerIdCounter += 1;
        timers.set(timerIdCounter, fn);
        return timerIdCounter;
      },
      clearTimeoutImpl: (id) => {
        clearedIds.push(id);
        timers.delete(id);
      },
      credentialsGet: () =>
        new Promise((resolve) => {
          resolveCreds = resolve;
        }),
    });
    await flushMicrotasks();
    resolveCreds({
      id: 'cred-ok',
      rawId: new Uint8Array([1]).buffer,
      type: 'public-key',
      response: {
        authenticatorData: new Uint8Array([2]).buffer,
        clientDataJSON: new Uint8Array([3]).buffer,
        signature: new Uint8Array([4]).buffer,
        userHandle: null,
      },
      getClientExtensionResults: () => ({}),
    });
    await vi.waitFor(() => expect(submittedForms).toHaveLength(1));
    expect(els2.get('gd')!.textContent).toBe('');
    expect(clearedIds.length).toBeGreaterThanOrEqual(2);
  });

  it('preserves localized Keychain & alternate-login guide and clears timer on delayed auto NotAllowedError after watchdog (login & register)', async () => {
    const store = makeNativeTestDb();
    const app = buildApp(makeEnv(store.db));

    // 1. Login auto NotAllowedError AFTER 7s watchdog fires (en-US)
    const loginRes = await app.request('/api/auth/passkey/native?callback=imcodes%3A%2F%2Fauth&action=login');
    const loginHtml = await loginRes.text();
    const loginNonce = (loginRes.headers.get('content-security-policy') ?? '').match(/script-src 'nonce-([a-f0-9]+)'/)![1]!;

    let nowMs = 1_000_000;
    const timers = new Map<number, () => void>();
    const clearedIds: number[] = [];
    let tid = 0;
    let rejectLoginAuto!: (err: Error) => void;
    let getCalls = 0;

    const fetchLoginSpy = vi.fn(async () => {
      const beginRes = await app.request('/api/auth/passkey/login/begin', { method: 'POST' });
      const data = await beginRes.json();
      return { ok: true, status: 200, json: async () => data };
    });

    const { elements: loginEls, submittedForms: loginForms } = runNativePageScript(loginHtml, loginNonce, {
      language: 'en-US',
      isSecureContext: true,
      publicKeyCredentialDefined: true,
      nowImpl: () => nowMs,
      fetchImpl: fetchLoginSpy,
      setTimeoutImpl: (fn) => {
        tid += 1;
        timers.set(tid, fn);
        return tid;
      },
      clearTimeoutImpl: (id) => {
        clearedIds.push(id);
        timers.delete(id);
      },
      credentialsGet: () => {
        getCalls += 1;
        if (getCalls === 1) {
          return new Promise((_, reject) => { rejectLoginAuto = reject; });
        }
        return Promise.resolve({
          id: 'cred-after-delayed-auto',
          rawId: new Uint8Array([1]).buffer,
          type: 'public-key',
          response: {
            authenticatorData: new Uint8Array([2]).buffer,
            clientDataJSON: new Uint8Array([3]).buffer,
            signature: new Uint8Array([4]).buffer,
            userHandle: null,
          },
          getClientExtensionResults: () => ({}),
        });
      },
    });
    await flushMicrotasks();

    // Watchdog fires at 7s -> shows slow prompt guide
    nowMs += 7500;
    timers.get(1)?.();
    expect(loginEls.get('gd')!.style.display).toBe('block');
    expect(loginEls.get('gd')!.textContent).toContain('iCloud Keychain');

    // Delayed auto NotAllowedError -> timer cleared, Keychain + password guide STILL visible (not wiped to '')
    const naErr = new Error('Timed out');
    naErr.name = 'NotAllowedError';
    rejectLoginAuto(naErr);
    await flushMicrotasks();

    expect(clearedIds).toContain(1);
    expect(loginEls.get('st')!.textContent).toBe('Tap below to open the system Passkey prompt');
    expect(loginEls.get('gd')!.style.display).toBe('block');
    expect(loginEls.get('gd')!.textContent).toContain('Passwords & Keychain');
    expect(loginEls.get('gd')!.textContent).toContain('sign in with password');
    await vi.waitFor(() => expect(loginEls.get('rt')!.disabled).toBe(false));
    expect(loginEls.get('rt')!.textContent).toBe('Continue with Passkey');

    // Subsequent tap invokes credentials.get synchronously using prefetched challenge (no extra fetch on click)
    const fetchCountBeforeTap = fetchLoginSpy.mock.calls.length;
    loginEls.get('rt')!.click();
    expect(getCalls).toBe(2);
    expect(fetchLoginSpy).toHaveBeenCalledTimes(fetchCountBeforeTap);
    await vi.waitFor(() => expect(loginForms).toHaveLength(1));

    // 2. Register auto NotAllowedError immediate (<500ms) & tap (zh-CN) keeps #gd guide & challenge reuse
    const regRes = await app.request('/api/auth/passkey/native?callback=imcodes%3A%2F%2Fauth&action=register');
    const regHtml = await regRes.text();
    const regNonce = (regRes.headers.get('content-security-policy') ?? '').match(/script-src 'nonce-([a-f0-9]+)'/)![1]!;
    let createCalls = 0;
    const regFetch = vi.fn(async () => {
      const beginRes = await app.request('/api/auth/passkey/register/begin', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ displayName: 'Test User' }),
      });
      const data = await beginRes.json();
      return { ok: true, status: 200, json: async () => data };
    });

    const { elements: regEls, submittedForms: regForms } = runNativePageScript(regHtml, regNonce, {
      language: 'zh-CN',
      isSecureContext: true,
      publicKeyCredentialDefined: true,
      fetchImpl: regFetch,
      setTimeoutImpl: (fn) => { tid += 1; timers.set(tid, fn); return tid; },
      clearTimeoutImpl: (id) => { clearedIds.push(id); timers.delete(id); },
      credentialsCreate: () => {
        createCalls += 1;
        if (createCalls === 1) {
          const err = new Error('NotAllowedError');
          err.name = 'NotAllowedError';
          return Promise.reject(err);
        }
        return Promise.resolve({
          id: 'reg-cred-after-auto',
          rawId: new Uint8Array([1]).buffer,
          type: 'public-key',
          response: {
            attestationObject: new Uint8Array([2]).buffer,
            clientDataJSON: new Uint8Array([3]).buffer,
          },
          getClientExtensionResults: () => ({}),
        });
      },
    });
    await vi.waitFor(() => expect(regEls.get('rt')!.style.display).toBe('inline-block'));
    expect(regEls.get('st')!.textContent).toBe('请轻触下方按钮以调起系统通行密钥弹窗');
    expect(regEls.get('gd')!.style.display).toBe('block');
    expect(regEls.get('gd')!.textContent).toContain('密码与钥匙串');
    expect(regEls.get('gd')!.textContent).toContain('使用密码');

    regEls.get('rt')!.click();
    expect(createCalls).toBe(2);
    expect(regFetch).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(regForms).toHaveLength(1));
  });
});
