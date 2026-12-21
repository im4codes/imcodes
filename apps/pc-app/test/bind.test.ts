import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { csrfMiddleware } from '../../../server/src/security/csrf.js';
import type { Env } from '../../../server/src/env.js';
import {
  COOKIE_CSRF as SHARED_COOKIE_CSRF,
  COOKIE_SESSION as SHARED_COOKIE_SESSION,
  HEADER_CSRF as SHARED_HEADER_CSRF,
} from '../../../shared/cookie-names.js';
import {
  API_KEY_SCOPE_BIND_ONLY as SHARED_API_KEY_SCOPE_BIND_ONLY,
  EPHEMERAL_BIND_TOKEN_ROUTE as SHARED_EPHEMERAL_BIND_TOKEN_ROUTE,
  USER_API_KEYS_ROUTE as SHARED_USER_API_KEYS_ROUTE,
} from '../../../shared/api-key-bind.js';
// @ts-expect-error ESM script module
import { writePcAppBuildConfig } from '../scripts/write-build-config.mjs';
import {
  BindCoordinator,
  COOKIE_CSRF,
  COOKIE_SESSION,
  DEFAULT_TRANSIENT_SPAWN_RETRY_DELAYS_MS,
  HEADER_CSRF,
  defaultRunCli,
  ensureBundledTmuxEnv,
  inspectMacosLaunchAgentPlist,
  parseLaunchAgentPlistPaths,
  readServerJsonOrNull,
  resolveImcodesBinPath,
  sameOriginCookie,
  sameOriginNamedCookie,
  type BindMessageBoxOptions,
  type CliRunResult,
  type CookieLike,
  type CookiesChangeEventLike,
} from '../src/bind.js';
import {
  getApiKeyScopeBindOnly,
  getEphemeralBindTokenRoute,
  getUserApiKeysRoute,
  loadSharedApiKeyBindFromSharedTs,
  resetSharedApiKeyBindCacheForTests,
} from '../src/shared-api-key-bind.js';
import {
  BIND_FAILURE_PROMPT_ORIGIN,
  buildBindFailurePromptDataUrl,
  openBindFailurePrompt,
} from '../src/bind-failure-prompt.js';
import type { MenuItemOptionsLike } from '../src/menu.js';
import { MAIN_WINDOW_WEB_PREFERENCES } from '../src/security.js';
import type { PromptWindowFactory, PromptWindowLike } from '../src/server-prompt.js';
import { createPcAppShell, type ShellWindowLike } from '../src/shell.js';

function wrapLegacyMintFetch(
  handler: (url: string, init?: RequestInit) => Promise<Response> | Response,
): typeof globalThis.fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    const pathname = new URL(url).pathname;
    if (
      pathname === SHARED_EPHEMERAL_BIND_TOKEN_ROUTE ||
      (pathname === SHARED_USER_API_KEYS_ROUTE && method === 'GET')
    ) {
      return new Response(null, { status: 404 });
    }
    return await handler(url, init);
  }) as typeof globalThis.fetch;
}

function createFakeCookies(initial: Record<string, CookieLike[]> = {}): CookiesChangeEventLike & {
  emitChanged: (cookie: CookieLike, removed: boolean, cause?: unknown) => void;
  setCookie: (url: string, cookie: CookieLike | null) => void;
  setCookies: (url: string, cookies: CookieLike[]) => void;
  getCalls: Array<{ url: string; name: string }>;
} {
  const emitter = new EventEmitter();
  const byUrl = new Map<string, CookieLike[]>(Object.entries(initial));
  const getCalls: Array<{ url: string; name: string }> = [];

  return {
    getCalls,
    on: (event, listener) => emitter.on(event, listener),
    get: async (filter) => {
      getCalls.push(filter);
      const list = byUrl.get(filter.url) ?? [];
      return list.filter((c) => c.name === filter.name);
    },
    emitChanged: (cookie, removed, cause = 'explicit') => {
      emitter.emit('changed', {}, cookie, cause, removed);
    },
    setCookie: (url, cookie) => {
      if (cookie === null) {
        byUrl.delete(url);
      } else {
        byUrl.set(url, [cookie]);
      }
    },
    setCookies: (url, cookies) => {
      byUrl.set(url, cookies);
    },
  };
}

function createFakeShellWindow(opts: {
  webPreferences: typeof MAIN_WINDOW_WEB_PREFERENCES & { backgroundThrottling?: boolean };
  cookies: CookiesChangeEventLike;
}): ShellWindowLike & {
  webContentsEmitter: EventEmitter;
  setUrlForTest: (u: string) => void;
} {
  const emitter = new EventEmitter();
  const webContentsEmitter = new EventEmitter();
  let url = '';
  const destroyed = false;

  const session = Object.assign(new EventEmitter(), {
    cookies: opts.cookies,
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
    clearStorageData: vi.fn(async () => {}),
  });

  const webContents = Object.assign(webContentsEmitter, {
    getURL: () => url,
    setWindowOpenHandler: vi.fn(),
    reload: vi.fn(),
    reloadIgnoringCache: vi.fn(),
    toggleDevTools: vi.fn(),
    session,
  });

  return {
    webContentsEmitter,
    setUrlForTest: (u: string) => {
      url = u;
    },
    isDestroyed: () => destroyed,
    on: (event: 'closed', listener: () => void) => emitter.on(event, listener),
    loadURL: async (nextUrl: string) => {
      url = nextUrl;
    },
    webContents,
  };
}

function findMenuItem(items: MenuItemOptionsLike[], id: string): MenuItemOptionsLike | undefined {
  for (const item of items) {
    if (item.id === id) return item;
    if (item.submenu) {
      const found = findMenuItem(item.submenu, id);
      if (found) return found;
    }
  }
  return undefined;
}

describe('PC App V1 Phase B: bind flow, replace prompt, bundled tmux, and LaunchAgent checks', () => {
  let tempRoot: string;
  let userDataDir: string;
  let imcodesHome: string;
  let resourcesPath: string;
  let plistPath: string;

  beforeEach(() => {
    tempRoot = mkdtempSync(path.join(os.tmpdir(), 'imcodes-pc-app-phase-b-'));
    userDataDir = path.join(tempRoot, 'userData');
    imcodesHome = path.join(tempRoot, '.imcodes');
    resourcesPath = path.join(tempRoot, 'Resources');
    plistPath = path.join(tempRoot, 'imcodes.daemon.plist');
    mkdirSync(userDataDir, { recursive: true });
    mkdirSync(imcodesHome, { recursive: true });
    mkdirSync(resourcesPath, { recursive: true });
  });

  afterEach(() => {
    rmSync(tempRoot, { recursive: true, force: true });
  });

  it('matches shared COOKIE_SESSION/COOKIE_CSRF/HEADER_CSRF/API_KEY_SCOPE_BIND_ONLY without duplicating bind_only in pc-app runtime source', () => {
    expect(COOKIE_SESSION).toBe(SHARED_COOKIE_SESSION);
    expect(COOKIE_SESSION).toBe('rcc_session');
    expect(COOKIE_CSRF).toBe(SHARED_COOKIE_CSRF);
    expect(COOKIE_CSRF).toBe('rcc_csrf');
    expect(HEADER_CSRF).toBe(SHARED_HEADER_CSRF);
    expect(HEADER_CSRF).toBe('X-CSRF-Token');

    resetSharedApiKeyBindCacheForTests();
    expect(getApiKeyScopeBindOnly()).toBe(SHARED_API_KEY_SCOPE_BIND_ONLY);
    expect(getEphemeralBindTokenRoute()).toBe(SHARED_EPHEMERAL_BIND_TOKEN_ROUTE);
    expect(getUserApiKeysRoute()).toBe(SHARED_USER_API_KEYS_ROUTE);

    const bindSource = readFileSync(path.resolve(import.meta.dirname, '../src/bind.ts'), 'utf8');
    const sharedLoaderSource = readFileSync(
      path.resolve(import.meta.dirname, '../src/shared-api-key-bind.ts'),
      'utf8',
    );
    for (const secretLiteral of [
      SHARED_API_KEY_SCOPE_BIND_ONLY,
      SHARED_EPHEMERAL_BIND_TOKEN_ROUTE,
      SHARED_USER_API_KEYS_ROUTE,
    ]) {
      expect(bindSource).not.toContain(`'${secretLiteral}'`);
      expect(bindSource).not.toContain(`"${secretLiteral}"`);
      expect(sharedLoaderSource).not.toContain(`'${secretLiteral}'`);
      expect(sharedLoaderSource).not.toContain(`"${secretLiteral}"`);
    }

    const buildRoot = mkdtempSync(path.join(os.tmpdir(), 'imcodes-pc-bind-artifact-'));
    try {
      const outBuildConfig = path.join(buildRoot, 'dist', 'build-config.json');
      writePcAppBuildConfig({ env: {}, outFile: outBuildConfig });
      const generatedJsonPath = path.join(buildRoot, 'dist', 'src', 'shared-api-key-bind.json');
      expect(existsSync(generatedJsonPath)).toBe(true);
      expect(JSON.parse(readFileSync(generatedJsonPath, 'utf8'))).toEqual({
        API_KEY_SCOPE_BIND_ONLY: SHARED_API_KEY_SCOPE_BIND_ONLY,
        EPHEMERAL_BIND_TOKEN_ROUTE: SHARED_EPHEMERAL_BIND_TOKEN_ROUTE,
        USER_API_KEYS_ROUTE: SHARED_USER_API_KEYS_ROUTE,
      });
      // Packaged Electron ASAR has no shared/ directory — verify standalone resolution from the generated artifact.
      expect(
        getApiKeyScopeBindOnly({
          generatedJsonPath,
          sharedSourcePath: path.join(buildRoot, 'nonexistent', 'shared', 'api-key-bind.ts'),
        }),
      ).toBe(SHARED_API_KEY_SCOPE_BIND_ONLY);
      expect(() =>
        getApiKeyScopeBindOnly({
          generatedJsonPath: path.join(buildRoot, 'missing.json'),
          sharedSourcePath: path.join(buildRoot, 'missing.ts'),
        }),
      ).toThrow(/Unable to locate shared\/api-key-bind\.ts/);
    } finally {
      rmSync(buildRoot, { recursive: true, force: true });
    }

    expect(
      sameOriginCookie({ name: 'rcc_session', domain: 'app.im.codes', path: '/', secure: true }, 'https://app.im.codes'),
    ).toBe(true);
    expect(
      sameOriginCookie({ name: 'rcc_session', domain: '.im.codes', path: '/' }, 'https://app.im.codes'),
    ).toBe(true);

    // sameOriginCookie stays scoped to COOKIE_SESSION; sameOriginNamedCookie checks COOKIE_CSRF
    expect(
      sameOriginCookie({ name: 'rcc_csrf', domain: 'app.im.codes', path: '/' }, 'https://app.im.codes'),
    ).toBe(false);
    expect(
      sameOriginNamedCookie({ name: 'rcc_csrf', domain: 'app.im.codes', path: '/' }, 'https://app.im.codes', COOKIE_CSRF),
    ).toBe(true);
    // Sibling / unrelated domain
    expect(
      sameOriginCookie({ name: 'rcc_session', domain: 'other.im.codes', path: '/' }, 'https://app.im.codes'),
    ).toBe(false);
    expect(
      sameOriginCookie({ name: 'rcc_session', domain: 'evil.example', path: '/' }, 'https://app.im.codes'),
    ).toBe(false);
    // Path restriction mismatch
    expect(
      sameOriginCookie({ name: 'rcc_session', domain: 'app.im.codes', path: '/admin' }, 'https://app.im.codes'),
    ).toBe(false);
    // Secure cookie must not match plain http loopback
    expect(
      sameOriginCookie({ name: 'rcc_session', domain: 'localhost', path: '/', secure: true }, 'http://localhost:3000'),
    ).toBe(false);
  });

  it('auto-binds unbound machine via cookies.on("changed") without prompting, uses authoritative cookies + CSRF headers, emits notification, and updates menu', async () => {
    const cookies = createFakeCookies({
      'https://app.im.codes': [
        { name: COOKIE_SESSION, value: 'authoritative-jwt-1' },
        { name: COOKIE_CSRF, value: 'authoritative-csrf-1' },
      ],
    });
    const notifications: Array<{ title: string; body: string }> = [];
    const messageBoxes: BindMessageBoxOptions[] = [];
    const fetchCalls: Array<{ url: string; init?: RequestInit }> = [];
    const cliCalls: Array<{ cmd: string; args: string[]; env: NodeJS.ProcessEnv }> = [];
    let latestMenu: MenuItemOptionsLike[] = [];

    const shell = createPcAppShell({
      platform: 'darwin',
      appName: 'IM.codes',
      userDataDir,
      createMainWindow: (opts) => createFakeShellWindow({ webPreferences: opts.webPreferences, cookies }),
      createPromptWindow: () => {
        throw new Error('unused');
      },
      setApplicationMenu: (t) => {
        latestMenu = t;
      },
      openExternal: () => {},
      showSaveDialogSync: () => undefined,
      showMessageBox: async (_win, opts) => {
        messageBoxes.push(opts);
        return { response: 0 };
      },
      showNotification: (n) => notifications.push(n),
      bindDeps: {
        imcodesHome,
        resourcesPath,
        plistPath,
        hostname: () => 'studio-mac',
        env: { PATH: '/usr/bin:/bin' },
        probeSystemTmux: () => true,
        fetch: wrapLegacyMintFetch(async (url: string, init?: RequestInit) => {
          fetchCalls.push({ url, init });
          return new Response(JSON.stringify({ id: 'key_123', apiKey: 'deck_secret_abc' }), {
            status: 201,
            headers: { 'content-type': 'application/json' },
          });
        }),
        runCli: async (cmd, args, opts): Promise<CliRunResult> => {
          cliCalls.push({ cmd, args, env: opts.env });
          writeFileSync(
            path.join(imcodesHome, 'server.json'),
            JSON.stringify({
              serverId: 'srv_1',
              token: 'tok_1',
              workerUrl: 'https://app.im.codes',
              serverName: 'studio-mac',
              boundAt: Date.now(),
            }),
          );
          return { status: 0, signal: null, timedOut: false, stdout: 'Bound', stderr: '' };
        },
      },
    });

    await shell.addAndSelectServer('https://app.im.codes', 'Prod');
    expect(findMenuItem(latestMenu, 'server:bind-fallback')?.label).toBe('Bind This Machine…');

    // Cookie event has stale value in payload; main must re-read authoritative cookie instead.
    cookies.emitChanged(
      { name: COOKIE_SESSION, value: 'untrusted-event-payload', domain: 'app.im.codes', path: '/' },
      false,
    );

    await vi.waitFor(() => {
      expect(notifications).toHaveLength(1);
    });

    expect(messageBoxes).toHaveLength(0);
    expect(fetchCalls).toHaveLength(2);
    expect(fetchCalls[0]?.url).toBe('https://app.im.codes/api/auth/user/me/keys');
    const sentHeaders = fetchCalls[0]?.init?.headers as Record<string, string>;
    expect(sentHeaders.origin).toBe('https://app.im.codes');
    expect(sentHeaders.cookie).toBe('rcc_session=authoritative-jwt-1; rcc_csrf=authoritative-csrf-1');
    expect(sentHeaders[HEADER_CSRF]).toBe('authoritative-csrf-1');
    expect(JSON.parse(String(fetchCalls[0]?.init?.body))).toEqual({
      label: 'PC App · studio-mac',
      scope: SHARED_API_KEY_SCOPE_BIND_ONLY,
    });
    expect(fetchCalls[1]?.url).toBe('https://app.im.codes/api/auth/user/me/keys/key_123');
    expect(fetchCalls[1]?.init?.method).toBe('DELETE');
    expect(cliCalls).toHaveLength(1);
    expect(cliCalls[0]?.args).toEqual([
      'bind',
      'https://app.im.codes/bind/deck_secret_abc',
      'studio-mac',
      '--skip-controlled-node',
    ]);
    expect(notifications[0]?.body).toContain('studio-mac');
    expect(notifications[0]?.body.toLowerCase()).toContain('auto-start on login');
    expect(findMenuItem(latestMenu, 'server:bind-fallback')?.label).toBe(
      'Rebind Machine (studio-mac · https://app.im.codes)…',
    );
  });

  it('ignores untrusted/mismatched origin cookie events completely', async () => {
    const cookies = createFakeCookies({
      'https://app.im.codes': [{ name: COOKIE_SESSION, value: 'jwt' }],
    });
    const fetchSpy = vi.fn();
    let fakeWin!: ReturnType<typeof createFakeShellWindow>;

    const shell = createPcAppShell({
      platform: 'darwin',
      appName: 'IM.codes',
      userDataDir,
      createMainWindow: (opts) => {
        fakeWin = createFakeShellWindow({ webPreferences: opts.webPreferences, cookies });
        return fakeWin;
      },
      createPromptWindow: () => {
        throw new Error('unused');
      },
      setApplicationMenu: () => {},
      openExternal: () => {},
      showSaveDialogSync: () => undefined,
      showMessageBox: async () => ({ response: 0 }),
      bindDeps: {
        imcodesHome,
        resourcesPath,
        plistPath,
        fetch: wrapLegacyMintFetch(fetchSpy),
      },
    });

    await shell.ensureWindow();
    // 1. activeOrigin is null (welcome page)
    cookies.emitChanged({ name: COOKIE_SESSION, domain: 'app.im.codes', path: '/' }, false);
    // 2. activeOrigin selected, but window URL spoofed to another origin
    await shell.addAndSelectServer('https://app.im.codes');
    fakeWin.setUrlForTest('https://attacker.example');
    cookies.emitChanged({ name: COOKIE_SESSION, domain: 'attacker.example', path: '/' }, false);
    // 3. trusted origin active, but cookie belongs to another host
    fakeWin.setUrlForTest('https://app.im.codes');
    cookies.emitChanged({ name: COOKIE_SESSION, domain: 'other.im.codes', path: '/' }, false);

    await new Promise((r) => setTimeout(r, 20));
    expect(cookies.getCalls).toHaveLength(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('acquires single-flight lock synchronously before await cookies.get across concurrent cookie + did-navigate races', async () => {
    let resolveCookiesGet!: (cookies: CookieLike[]) => void;
    const delayedCookies: CookiesChangeEventLike = {
      on: () => {},
      get: vi.fn((filter: { url: string; name: string }) => {
        if (filter.name === COOKIE_CSRF) {
          return Promise.resolve([{ name: COOKIE_CSRF, value: 'csrf-race' }]);
        }
        return new Promise<CookieLike[]>((resolve) => {
          resolveCookiesGet = resolve;
        });
      }),
    };
    const fetchSpy = vi.fn(
      async () =>
        new Response(JSON.stringify({ id: 'key_single', apiKey: 'deck_single_1' }), { status: 201 }),
    );
    const cliSpy = vi.fn(async (): Promise<CliRunResult> => ({
      status: 0,
      signal: null,
      timedOut: false,
      stdout: '',
      stderr: '',
    }));

    let navListener: ((origin: string) => void) | null = null;
    const coord = new BindCoordinator({
      platform: 'darwin',
      imcodesHome,
      resourcesPath,
      plistPath,
      hostname: () => 'mac-race',
      getCurrentTrustedOrigin: () => 'https://race.im.codes',
      onDidNavigateTrustedOrigin: (listener) => {
        navListener = listener;
        return () => {};
      },
      showMessageBox: async () => ({ response: 0 }),
      showNotification: () => {},
      probeSystemTmux: () => true,
      fetch: wrapLegacyMintFetch(fetchSpy),
      runCli: cliSpy,
    });
    coord.attachCookies(delayedCookies);

    // Fire 3 triggers synchronously before cookies.get resolves!
    const p1 = coord.maybeBind('https://race.im.codes');
    const p2 = coord.maybeBind('https://race.im.codes');
    navListener!('https://race.im.codes');

    expect(coord.isInFlight('https://race.im.codes')).toBe(true);
    // Only ONE cookies.get call must have been dispatched because inFlight was locked synchronously!
    expect(delayedCookies.get).toHaveBeenCalledTimes(1);

    resolveCookiesGet([{ name: COOKIE_SESSION, value: 'jwt-race' }]);
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.status).toBe('bound');
    expect(r2.status).toBe('in_flight');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(cliSpy).toHaveBeenCalledTimes(1);
    expect(coord.isInFlight('https://race.im.codes')).toBe(false);
  });

  it('triggers persistent-cookie bind check on did-navigate after startup', async () => {
    const cookies = createFakeCookies({
      'https://app.im.codes': [
        { name: COOKIE_SESSION, value: 'persistent-jwt' },
        { name: COOKIE_CSRF, value: 'persistent-csrf' },
      ],
    });
    const notifications: Array<{ title: string; body: string }> = [];
    const cliSpy = vi.fn(async (): Promise<CliRunResult> => ({
      status: 0,
      signal: null,
      timedOut: false,
      stdout: '',
      stderr: '',
    }));
    let fakeWin!: ReturnType<typeof createFakeShellWindow>;

    const shell = createPcAppShell({
      platform: 'darwin',
      appName: 'IM.codes',
      userDataDir,
      createMainWindow: (opts) => {
        fakeWin = createFakeShellWindow({ webPreferences: opts.webPreferences, cookies });
        return fakeWin;
      },
      createPromptWindow: () => {
        throw new Error('unused');
      },
      setApplicationMenu: () => {},
      openExternal: () => {},
      showSaveDialogSync: () => undefined,
      showMessageBox: async () => ({ response: 0 }),
      showNotification: (n) => notifications.push(n),
      bindDeps: {
        imcodesHome,
        resourcesPath,
        plistPath,
        hostname: () => 'mac-nav',
        probeSystemTmux: () => true,
        fetch: wrapLegacyMintFetch(async () =>
          new Response(JSON.stringify({ id: 'k_nav', apiKey: 'deck_nav' }), {
            status: 201,
          })),
        runCli: cliSpy,
      },
    });

    await shell.addAndSelectServer('https://app.im.codes');
    fakeWin.webContentsEmitter.emit('did-navigate');

    await vi.waitFor(() => {
      expect(cliSpy).toHaveBeenCalledTimes(1);
    });
    expect(notifications).toHaveLength(1);
  });

  it('prompts once per login when bound, keeps existing binding untouched unless Replace chosen, resets asked state on removed cookie, and allows explicit menu rebind', async () => {
    const serverJsonPath = path.join(imcodesHome, 'server.json');
    writeFileSync(
      serverJsonPath,
      JSON.stringify({
        serverId: 'srv_old',
        token: 'tok_old',
        workerUrl: 'https://old.im.codes',
        serverName: 'OldBox',
        boundAt: 1000,
      }),
    );

    const cookies = createFakeCookies({
      'https://new.im.codes': [
        { name: COOKIE_SESSION, value: 'jwt-new' },
        { name: COOKIE_CSRF, value: 'csrf-new' },
      ],
    });
    const prompts: BindMessageBoxOptions[] = [];
    let nextResponse = 0; // Keep Existing
    const fetchSpy = vi.fn(
      async () =>
        new Response(JSON.stringify({ id: 'k_rep', apiKey: 'deck_rep' }), { status: 201 }),
    );
    const cliSpy = vi.fn(async (): Promise<CliRunResult> => ({
      status: 0,
      signal: null,
      timedOut: false,
      stdout: '',
      stderr: '',
    }));

    const shell = createPcAppShell({
      platform: 'darwin',
      appName: 'IM.codes',
      userDataDir,
      createMainWindow: (opts) => createFakeShellWindow({ webPreferences: opts.webPreferences, cookies }),
      createPromptWindow: () => {
        throw new Error('unused');
      },
      setApplicationMenu: () => {},
      openExternal: () => {},
      showSaveDialogSync: () => undefined,
      showMessageBox: async (_win, opts) => {
        prompts.push(opts);
        return { response: nextResponse };
      },
      bindDeps: {
        imcodesHome,
        resourcesPath,
        plistPath,
        hostname: () => 'NewBox',
        env: { PATH: '/usr/bin:/bin' },
        probeSystemTmux: () => false, // Also verify bundled tmux runs on Replace path!
        fetch: wrapLegacyMintFetch(fetchSpy),
        runCli: cliSpy,
      },
    });

    // Install bundled tmux + terminfo to verify Replace also passes through ensureBundledTmuxEnv
    mkdirSync(path.join(resourcesPath, 'bin'), { recursive: true });
    mkdirSync(path.join(resourcesPath, 'terminfo'), { recursive: true });
    writeFileSync(path.join(resourcesPath, 'bin', 'tmux'), '#!/bin/sh\n');

    await shell.addAndSelectServer('https://new.im.codes');

    // First auto cookie trigger -> prompts once showing BOTH existing & target servers, Keep Existing does nothing.
    cookies.emitChanged({ name: COOKIE_SESSION, domain: 'new.im.codes', path: '/' }, false);
    await vi.waitFor(() => {
      expect(prompts).toHaveLength(1);
    });
    expect(prompts[0]?.detail).toContain('OldBox · https://old.im.codes');
    expect(prompts[0]?.detail).toContain('https://new.im.codes');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(cliSpy).not.toHaveBeenCalled();

    // Second cookie change during same login -> does NOT re-prompt ("askedThisLogin")
    const secondOutcome = await shell.bind.maybeBind('https://new.im.codes');
    expect(secondOutcome.status).toBe('already_asked');
    expect(prompts).toHaveLength(1);

    // Cookie removed -> clears askedThisLogin -> fresh login prompts again
    cookies.emitChanged({ name: COOKIE_SESSION, domain: 'new.im.codes', path: '/' }, true);
    expect(shell.bind.hasAskedThisLogin('https://new.im.codes')).toBe(false);

    // Next cookie event prompts again; still Keep Existing
    const thirdOutcome = await shell.bind.maybeBind('https://new.im.codes');
    expect(thirdOutcome.status).toBe('kept_existing');
    expect(prompts).toHaveLength(2);

    // Explicit menu fallback ALWAYS prompts even though askedThisLogin is true, and choosing Replace runs unified performBind()
    nextResponse = 1; // Replace
    const manualOutcome = await shell.bind.triggerManualBind();
    expect(manualOutcome.status).toBe('bound');
    expect(prompts).toHaveLength(3);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(cliSpy).toHaveBeenCalledTimes(1);
    const cliEnv = cliSpy.mock.calls[0]?.[2]?.env;
    expect(cliEnv?.PATH?.startsWith(`${path.join(resourcesPath, 'bin')}:`)).toBe(true);
    expect(cliEnv?.TERMINFO_DIRS).toBe(`${path.join(resourcesPath, 'terminfo')}:/usr/share/terminfo`);
  });

  it('strictly separates deterministic key revoke from uncertain post-mint states without retrying', async () => {
    const cookies = createFakeCookies({
      'https://err.im.codes': [
        { name: COOKIE_SESSION, value: 'jwt-err' },
        { name: COOKIE_CSRF, value: 'csrf-err' },
      ],
    });

    const createCoord = (opts: {
      fetchImpl: typeof globalThis.fetch;
      runCli?: BindCoordinator['performBind'] extends never ? never : (cmd: string, args: string[], o: { env: NodeJS.ProcessEnv; timeoutMs: number }) => Promise<CliRunResult>;
      shownBoxes: BindMessageBoxOptions[];
      env?: NodeJS.ProcessEnv;
    }) =>
      new BindCoordinator({
        platform: 'darwin',
        imcodesHome,
        resourcesPath,
        plistPath,
        ...(opts.env ? { env: opts.env } : {}),
        hostname: () => 'host-err',
        getCurrentTrustedOrigin: () => 'https://err.im.codes',
        onDidNavigateTrustedOrigin: () => () => {},
        showMessageBox: async (box) => {
          opts.shownBoxes.push(box);
          return { response: 0 };
        },
        showNotification: () => {},
        probeSystemTmux: () => true,
        fetch: opts.fetchImpl,
        runCli: opts.runCli,
      });

    // Case 1: Deterministic revoke (valid id + deck_ key, normal non-0 exit, server.json absent)
    {
      const shownBoxes: BindMessageBoxOptions[] = [];
      const calls: Array<{ method: string; url: string }> = [];
      const coord = createCoord({
        shownBoxes,
        env: { PATH: '' },
        fetchImpl: wrapLegacyMintFetch(async (url: string, init?: RequestInit) => {
          const method = init?.method ?? 'GET';
          calls.push({ method, url });
          if (method === 'POST') {
            return new Response(JSON.stringify({ id: 'key_revoke_1', apiKey: 'deck_ok_1' }), { status: 201 });
          }
          return new Response(null, { status: 204 });
        }),
        runCli: async () => ({
          status: 1,
          signal: null,
          timedOut: false,
          stdout: '',
          stderr: 'permission denied writing plist',
        }),
      });
      const out = await coord.maybeBind('https://err.im.codes', cookies);
      expect(out.status).toBe('failed');
      expect(out.error?.kind).toBe('cli_failed_revoked');
      expect(calls).toEqual([
        { method: 'POST', url: 'https://err.im.codes/api/auth/user/me/keys' },
        { method: 'DELETE', url: 'https://err.im.codes/api/auth/user/me/keys/key_revoke_1' },
      ]);
      expect(shownBoxes[0]?.detail).toContain('permission denied writing plist');
      expect(shownBoxes[0]?.detail).toContain('Retry Bind');
      expect(shownBoxes[0]?.detail).not.toContain('<api-key>');
      expect(shownBoxes[0]?.detail).not.toContain('deck_ok_1');
    }

    // Case 2: Uncertain (mint_key_unknown on thrown network error AND malformed 201) -> NO DELETE, NO retry
    for (const mode of ['throw', 'bad201'] as const) {
      const shownBoxes: BindMessageBoxOptions[] = [];
      const calls: Array<{ method: string; url: string }> = [];
      const coord = createCoord({
        shownBoxes,
        env: { PATH: '' },
        fetchImpl: wrapLegacyMintFetch(async (url: string, init?: RequestInit) => {
          calls.push({ method: init?.method ?? 'GET', url });
          if (mode === 'throw') throw new Error('socket hang up');
          return new Response(JSON.stringify({ id: '', apiKey: 'bad_prefix' }), { status: 201 });
        }),
      });
      const out = await coord.maybeBind('https://err.im.codes', cookies);
      expect(out.status).toBe('failed');
      expect(out.error?.kind).toBe('mint_key_unknown');
      expect(calls).toHaveLength(1);
      expect(shownBoxes[0]?.title).toContain('Uncertain');
    }

    // Case 3: Definite rejection (non-201 HTTP 401) -> mint_key_rejected, NO DELETE
    {
      const shownBoxes: BindMessageBoxOptions[] = [];
      const calls: Array<{ method: string; url: string }> = [];
      const coord = createCoord({
        shownBoxes,
        env: { PATH: '' },
        fetchImpl: wrapLegacyMintFetch(async (url: string, init?: RequestInit) => {
          calls.push({ method: init?.method ?? 'GET', url });
          return new Response('unauthorized', { status: 401 });
        }),
      });
      const out = await coord.maybeBind('https://err.im.codes', cookies);
      expect(out.status).toBe('failed');
      expect(out.error?.kind).toBe('mint_key_rejected');
      expect(calls).toHaveLength(1);
    }

    // Case 4: CLI timeout WITH resolvable manualCommand -> NO DELETE (retain key for manual recovery!)
    {
      const shownBoxes: BindMessageBoxOptions[] = [];
      const calls: Array<{ method: string; url: string }> = [];
      const coord = new BindCoordinator({
        platform: 'darwin',
        imcodesHome,
        resourcesPath,
        plistPath,
        imcodesBinPath: '/mock/bin/imcodes',
        env: { PATH: '' },
        hostname: () => 'host-err',
        getCurrentTrustedOrigin: () => 'https://err.im.codes',
        onDidNavigateTrustedOrigin: () => () => {},
        showMessageBox: async (box) => {
          shownBoxes.push(box);
          return { response: 0 };
        },
        showNotification: () => {},
        probeSystemTmux: () => true,
        fetch: wrapLegacyMintFetch(async (url: string, init?: RequestInit) => {
          calls.push({ method: init?.method ?? 'GET', url });
          return new Response(JSON.stringify({ id: 'key_timeout', apiKey: 'deck_t1' }), { status: 201 });
        }),
        runCli: async () => ({
          status: null,
          signal: 'SIGTERM',
          timedOut: true,
          stdout: '',
          stderr: 'timed out',
        }),
      });
      const out = await coord.maybeBind('https://err.im.codes', cookies);
      expect(out.status).toBe('failed');
      expect(out.error?.kind).toBe('cli_failed_uncertain');
      expect(calls).toHaveLength(1); // Retained because manualCommand is available!
      expect(shownBoxes[0]?.title).toContain('Uncertain');
      expect(shownBoxes[0]?.detail).toContain('Manual command');
    }

    // Case 5: CLI non-0 exit AFTER server.json appeared WITH resolvable manualCommand -> NO DELETE (retain key!)
    {
      const shownBoxes: BindMessageBoxOptions[] = [];
      const calls: Array<{ method: string; url: string }> = [];
      const coord = new BindCoordinator({
        platform: 'darwin',
        imcodesHome,
        resourcesPath,
        plistPath,
        imcodesBinPath: '/mock/bin/imcodes',
        env: { PATH: '' },
        hostname: () => 'host-err',
        getCurrentTrustedOrigin: () => 'https://err.im.codes',
        onDidNavigateTrustedOrigin: () => () => {},
        showMessageBox: async (box) => {
          shownBoxes.push(box);
          return { response: 0 };
        },
        showNotification: () => {},
        probeSystemTmux: () => true,
        fetch: wrapLegacyMintFetch(async (url: string, init?: RequestInit) => {
          calls.push({ method: init?.method ?? 'GET', url });
          return new Response(JSON.stringify({ id: 'key_present', apiKey: 'deck_p1' }), { status: 201 });
        }),
        runCli: async () => {
          writeFileSync(
            path.join(imcodesHome, 'server.json'),
            JSON.stringify({
              serverId: 'srv_partial',
              token: 'tok_partial',
              workerUrl: 'https://err.im.codes',
              serverName: 'host-err',
              boundAt: Date.now(),
            }),
          );
          return { status: 1, signal: null, timedOut: false, stdout: '', stderr: 'launchctl load failed' };
        },
      });
      const out = await coord.maybeBind('https://err.im.codes', cookies);
      expect(out.status).toBe('failed');
      expect(out.error?.kind).toBe('cli_failed_uncertain');
      expect(calls).toHaveLength(1); // Retained because manualCommand is available!
      expect(shownBoxes[0]?.detail).toContain('launchctl load failed');
    }

    // Case 6: Confirmed pre-launch CLI spawn error (ENOENT) without manualCommand when user closes dialog -> revokes key on exit!
    rmSync(path.join(imcodesHome, 'server.json'), { force: true });
    {
      const shownBoxes: BindMessageBoxOptions[] = [];
      const calls: Array<{ method: string; url: string }> = [];
      const coord = createCoord({
        shownBoxes,
        env: { PATH: '' },
        fetchImpl: wrapLegacyMintFetch(async (url: string, init?: RequestInit) => {
          calls.push({ method: init?.method ?? 'GET', url });
          return new Response(JSON.stringify({ id: 'key_enoent', apiKey: 'deck_enoent_1' }), { status: 201 });
        }),
        runCli: async () => ({
          status: null,
          signal: null,
          timedOut: false,
          spawned: false,
          stdout: '',
          stderr: '',
          error: Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }),
        }),
      });
      const out = await coord.maybeBind('https://err.im.codes', cookies);
      expect(out.status).toBe('failed');
      expect(out.error?.kind).toBe('cli_failed_uncertain');
      expect(calls).toEqual([
        { method: 'POST', url: 'https://err.im.codes/api/auth/user/me/keys' },
        { method: 'DELETE', url: 'https://err.im.codes/api/auth/user/me/keys/key_enoent' },
      ]);
      expect(shownBoxes[0]?.title).toContain('Uncertain');
      expect(shownBoxes[0]?.detail).toContain('spawn ENOENT');
      expect(shownBoxes[0]?.detail).not.toContain('<api-key>');
      expect(shownBoxes[0]?.detail).toContain('Retry Bind');
    }

    // Case 7: Non-reusable status null without manualCommand -> revokes owned minted key so nothing is leaked!
    {
      const shownBoxes: BindMessageBoxOptions[] = [];
      const calls: Array<{ method: string; url: string }> = [];
      const coord = createCoord({
        shownBoxes,
        env: { PATH: '' },
        fetchImpl: wrapLegacyMintFetch(async (url: string, init?: RequestInit) => {
          calls.push({ method: init?.method ?? 'GET', url });
          return new Response(JSON.stringify({ id: 'key_null_status', apiKey: 'deck_null_1' }), { status: 201 });
        }),
        runCli: async () => ({
          status: null,
          signal: null,
          timedOut: false,
          stdout: '',
          stderr: '',
        }),
      });
      const out = await coord.maybeBind('https://err.im.codes', cookies);
      expect(out.status).toBe('failed');
      expect(out.error?.kind).toBe('cli_failed_uncertain');
      expect(calls).toEqual([
        { method: 'POST', url: 'https://err.im.codes/api/auth/user/me/keys' },
        { method: 'DELETE', url: 'https://err.im.codes/api/auth/user/me/keys/key_null_status' },
      ]);
    }
  });

  it('ensureBundledTmuxEnv leaves PATH untouched when system tmux -V passes and injects bin + TERMINFO_DIRS when missing', async () => {
    const untouched = await ensureBundledTmuxEnv({
      platform: 'darwin',
      env: { PATH: '/opt/homebrew/bin:/usr/bin:/bin', FOO: '1' },
      resourcesPath,
      probeSystemTmux: () => true,
    });
    expect(untouched.usedBundledTmux).toBe(false);
    expect(untouched.env.PATH).toBe('/opt/homebrew/bin:/usr/bin:/bin');
    expect(untouched.env.TERMINFO_DIRS).toBeUndefined();

    mkdirSync(path.join(resourcesPath, 'bin'), { recursive: true });
    mkdirSync(path.join(resourcesPath, 'terminfo'), { recursive: true });
    writeFileSync(path.join(resourcesPath, 'bin', 'tmux'), '');

    const bundled = await ensureBundledTmuxEnv({
      platform: 'darwin',
      env: { PATH: '/usr/bin:/bin' },
      resourcesPath,
      probeSystemTmux: () => false,
    });
    expect(bundled.usedBundledTmux).toBe(true);
    expect(bundled.env.PATH).toBe(`${path.join(resourcesPath, 'bin')}:/usr/bin:/bin`);
    expect(bundled.env.TERMINFO_DIRS).toBe(`${path.join(resourcesPath, 'terminfo')}:/usr/share/terminfo`);

    // Resolve imcodes binary across IMCODES_BIN_PATH and packaged resource paths
    expect(
      resolveImcodesBinPath({
        platform: 'darwin',
        env: { IMCODES_BIN_PATH: '/custom/imcodes' },
        resourcesPath,
      }),
    ).toBe('/custom/imcodes');

    writeFileSync(path.join(resourcesPath, 'imcodes'), '');
    expect(
      resolveImcodesBinPath({
        platform: 'darwin',
        env: {},
        resourcesPath,
      }),
    ).toBe(path.join(resourcesPath, 'imcodes'));

    expect(
      resolveImcodesBinPath({
        platform: 'win32',
        env: {},
        resourcesPath,
        existsSync: (p) => p === path.join(resourcesPath, 'imcodes.exe'),
      }),
    ).toBe(path.join(resourcesPath, 'imcodes.exe'));

    // Bundled daemon-runtime CLI wrappers take priority over fallback imcodes[.exe] across win32, darwin, and linux
    expect(
      resolveImcodesBinPath({
        platform: 'win32',
        env: {},
        resourcesPath,
        existsSync: (p) =>
          p === path.join(resourcesPath, 'daemon-runtime', 'bin', 'imcodes.cmd') ||
          p === path.join(resourcesPath, 'imcodes.exe'),
      }),
    ).toBe(path.join(resourcesPath, 'daemon-runtime', 'bin', 'imcodes.cmd'));

    expect(
      resolveImcodesBinPath({
        platform: 'darwin',
        env: {},
        resourcesPath,
        existsSync: (p) =>
          p === path.join(resourcesPath, 'daemon-runtime', 'bin', 'imcodes') ||
          p === path.join(resourcesPath, 'imcodes'),
      }),
    ).toBe(path.join(resourcesPath, 'daemon-runtime', 'bin', 'imcodes'));

    expect(
      resolveImcodesBinPath({
        platform: 'linux',
        env: {},
        resourcesPath,
        existsSync: (p) =>
          p === path.join(resourcesPath, 'daemon-runtime', 'bin', 'imcodes') ||
          p === path.join(resourcesPath, 'imcodes'),
      }),
    ).toBe(path.join(resourcesPath, 'daemon-runtime', 'bin', 'imcodes'));
  });

  it('inspects macOS LaunchAgent ProgramArguments and EnvironmentVariables.PATH with distinct warnings and triggers Rebind Now without editing plist', async () => {
    const validNode = path.join(tempRoot, 'node');
    const validScript = path.join(tempRoot, 'imcodes-launch.mjs');
    const validBundledBin = path.join(tempRoot, 'IM.codes.app', 'Contents', 'Resources', 'bin');
    writeFileSync(validNode, '');
    writeFileSync(validScript, '');
    mkdirSync(validBundledBin, { recursive: true });

    const renderPlist = (nodePath: string, scriptPath: string, pathEnv: string) => `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>imcodes.daemon</string>
  <key>ProgramArguments</key>
  <array>
    <string>${nodePath}</string>
    <string>${scriptPath}</string>
    <string>start</string>
    <string>--foreground</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${pathEnv}</string>
  </dict>
</dict>
</plist>`;

    // 1. Valid plist -> ok
    const okXml = renderPlist(validNode, validScript, `${validBundledBin}:/usr/bin:/bin`);
    writeFileSync(plistPath, okXml);
    expect(parseLaunchAgentPlistPaths(okXml)).toEqual({
      programArguments: [validNode, validScript, 'start', '--foreground'],
      pathEnv: `${validBundledBin}:/usr/bin:/bin`,
    });
    expect(inspectMacosLaunchAgentPlist({ platform: 'darwin', plistPath }).status).toBe('ok');

    // 2. ProgramArguments missing -> warns daemon cannot start
    const missingProg = path.join(tempRoot, 'gone-node');
    const badProgXml = renderPlist(missingProg, validScript, `${validBundledBin}:/usr/bin:/bin`);
    writeFileSync(plistPath, badProgXml);
    const progIssue = inspectMacosLaunchAgentPlist({ platform: 'darwin', plistPath });
    expect(progIssue.status).toBe('missing_paths');
    expect(progIssue.missingPrograms).toEqual([missingProg]);
    expect(progIssue.missingBundledPaths).toEqual([]);
    expect(progIssue.warningMessage).toContain('cannot start');

    // 3. Only bundled Contents/Resources/bin missing in PATH -> distinct bundled tmux warning
    const missingBundledBin = path.join(tempRoot, 'Moved.app', 'Contents', 'Resources', 'bin');
    const badPathXml = renderPlist(validNode, validScript, `${missingBundledBin}:/usr/bin:/bin`);
    writeFileSync(plistPath, badPathXml);
    const pathIssue = inspectMacosLaunchAgentPlist({ platform: 'darwin', plistPath });
    expect(pathIssue.status).toBe('missing_paths');
    expect(pathIssue.missingPrograms).toEqual([]);
    expect(pathIssue.missingBundledPaths).toEqual([missingBundledBin]);
    expect(pathIssue.warningMessage).toContain('cannot find bundled tmux');

    // 4. Clicking "Rebind Now" never edits plist directly and routes into performBind()
    const cookies = createFakeCookies({
      'https://rebind.im.codes': [
        { name: COOKIE_SESSION, value: 'jwt-rebind' },
        { name: COOKIE_CSRF, value: 'csrf-rebind' },
      ],
    });
    const fetchSpy = vi.fn(
      async () =>
        new Response(JSON.stringify({ id: 'k_rebind', apiKey: 'deck_rebind_1' }), { status: 201 }),
    );
    const cliSpy = vi.fn(async (): Promise<CliRunResult> => ({
      status: 0,
      signal: null,
      timedOut: false,
      stdout: '',
      stderr: '',
    }));
    const shownBoxes: BindMessageBoxOptions[] = [];

    const coord = new BindCoordinator({
      platform: 'darwin',
      imcodesHome,
      resourcesPath,
      plistPath,
      hostname: () => 'rebind-mac',
      getCurrentTrustedOrigin: () => 'https://rebind.im.codes',
      onDidNavigateTrustedOrigin: () => () => {},
      showMessageBox: async (box) => {
        shownBoxes.push(box);
        return { response: 1 }; // Click Rebind Now
      },
      showNotification: () => {},
      probeSystemTmux: () => true,
      fetch: wrapLegacyMintFetch(fetchSpy),
      runCli: cliSpy,
    });
    coord.attachCookies(cookies);

    const checkResult = await coord.checkLaunchAgentOnStartup();
    expect(checkResult.rebindRequested).toBe(true);
    expect(readFileSync(plistPath, 'utf8')).toBe(badPathXml); // Plist never directly modified by shell!
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(cliSpy).toHaveBeenCalledTimes(1);
    expect(shownBoxes[0]?.buttons).toEqual(['Later', 'Rebind Now']);

    // Read server.json helper returns null cleanly when missing or malformed
    expect(readServerJsonOrNull(imcodesHome)).toBeNull();
    writeFileSync(path.join(imcodesHome, 'server.json'), '{bad json');
    expect(readServerJsonOrNull(imcodesHome)).toBeNull();
    expect(existsSync(plistPath)).toBe(true);
  });

  it('exercises real defaultRunCli child spawn (stderr + non-0 revoke and 0 exit) and handles logout while prompt is open', async () => {
    const scriptBin = path.join(tempRoot, 'fake-imcodes-cli.mjs');
    writeFileSync(
      scriptBin,
      [
        '#!/usr/bin/env node',
        'if (process.env.FAKE_CLI_FAIL === "1") {',
        '  process.stderr.write("real spawn failure\\n");',
        '  process.exit(2);',
        '}',
        'process.stdout.write("bound ok\\n");',
        'process.exit(0);',
      ].join('\n'),
      { mode: 0o755 },
    );

    const cookies = createFakeCookies({
      'https://spawn.im.codes': [
        { name: COOKIE_SESSION, value: 'jwt-spawn' },
        { name: COOKIE_CSRF, value: 'csrf-spawn' },
      ],
    });
    const fetchCalls: Array<{ method: string; url: string }> = [];
    const notifications: Array<{ title: string; body: string }> = [];
    const shownBoxes: BindMessageBoxOptions[] = [];

    // 1. Real spawn non-0 exit -> deterministic DELETE
    const coordFail = new BindCoordinator({
      platform: 'darwin',
      imcodesHome,
      resourcesPath,
      plistPath,
      imcodesBinPath: scriptBin,
      env: { ...process.env, FAKE_CLI_FAIL: '1' },
      hostname: () => 'spawn-mac',
      getCurrentTrustedOrigin: () => 'https://spawn.im.codes',
      onDidNavigateTrustedOrigin: () => () => {},
      showMessageBox: async (b) => {
        shownBoxes.push(b);
        return { response: 0 };
      },
      showNotification: (n) => notifications.push(n),
      probeSystemTmux: () => true,
      fetch: wrapLegacyMintFetch(async (url: string, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        fetchCalls.push({ method, url });
        if (method === 'POST') {
          return new Response(JSON.stringify({ id: 'k_spawn', apiKey: 'deck_spawn_1' }), { status: 201 });
        }
        return new Response(null, { status: 204 });
      }),
    });
    const failOutcome = await coordFail.maybeBind('https://spawn.im.codes', cookies);
    expect(failOutcome.status).toBe('failed');
    expect(failOutcome.error?.kind).toBe('cli_failed_revoked');
    expect(shownBoxes[0]?.detail).toContain('real spawn failure');
    expect(fetchCalls).toEqual([
      { method: 'POST', url: 'https://spawn.im.codes/api/auth/user/me/keys' },
      { method: 'DELETE', url: 'https://spawn.im.codes/api/auth/user/me/keys/k_spawn' },
    ]);

    // 2. Real spawn exit 0 -> bound notification
    const coordOk = new BindCoordinator({
      platform: 'darwin',
      imcodesHome,
      resourcesPath,
      plistPath,
      imcodesBinPath: scriptBin,
      env: { ...process.env, FAKE_CLI_FAIL: '0' },
      hostname: () => 'spawn-mac',
      getCurrentTrustedOrigin: () => 'https://spawn.im.codes',
      onDidNavigateTrustedOrigin: () => () => {},
      showMessageBox: async () => ({ response: 0 }),
      showNotification: (n) => notifications.push(n),
      probeSystemTmux: () => true,
      fetch: wrapLegacyMintFetch(async () =>
        new Response(JSON.stringify({ id: 'k_spawn_ok', apiKey: 'deck_spawn_ok' }), { status: 201 })),
    });
    const okOutcome = await coordOk.maybeBind('https://spawn.im.codes', cookies);
    expect(okOutcome.status).toBe('bound');
    expect(notifications).toHaveLength(1);

    // 3. Logout (removed: true) while replace dialog is open does not stick askedThisLogin
    writeFileSync(
      path.join(imcodesHome, 'server.json'),
      JSON.stringify({
        serverId: 'srv_cur',
        token: 'tok_cur',
        workerUrl: 'https://other.im.codes',
        serverName: 'Cur',
        boundAt: 1000,
      }),
    );
    let resolveDialog!: (res: { response: number }) => void;
    const coordLogoutRace = new BindCoordinator({
      platform: 'darwin',
      imcodesHome,
      resourcesPath,
      plistPath,
      hostname: () => 'spawn-mac',
      getCurrentTrustedOrigin: () => 'https://spawn.im.codes',
      onDidNavigateTrustedOrigin: () => () => {},
      showMessageBox: () =>
        new Promise((resolve) => {
          resolveDialog = resolve;
        }),
      showNotification: () => {},
      probeSystemTmux: () => true,
    });
    coordLogoutRace.attachCookies(cookies);
    const pendingPrompt = coordLogoutRace.maybeBind('https://spawn.im.codes', cookies);
    await vi.waitFor(() => {
      expect(resolveDialog).toBeTypeOf('function');
    });
    cookies.emitChanged({ name: COOKIE_SESSION, domain: 'spawn.im.codes', path: '/' }, true);
    resolveDialog({ response: 0 });
    const raceOutcome = await pendingPrompt;
    expect(raceOutcome.status).toBe('kept_existing');
    expect(coordLogoutRace.hasAskedThisLogin('https://spawn.im.codes')).toBe(false);
  });

  it('never prompts automatically when already bound to the same normalized origin, while still allowing manual rebind', async () => {
    const serverJsonPath = path.join(imcodesHome, 'server.json');
    writeFileSync(
      serverJsonPath,
      JSON.stringify({
        serverId: 'srv_same',
        token: 'tok_same',
        workerUrl: 'https://deck.example.com/',
        serverName: 'M3',
        boundAt: 1000,
      }),
    );

    const cookies = createFakeCookies({
      'https://deck.example.com': [
        { name: COOKIE_SESSION, value: 'jwt-same' },
        { name: COOKIE_CSRF, value: 'csrf-same' },
      ],
    });
    const prompts: BindMessageBoxOptions[] = [];
    const fetchSpy = vi.fn(
      async () =>
        new Response(JSON.stringify({ id: 'k_same', apiKey: 'deck_same_1' }), { status: 201 }),
    );
    const cliSpy = vi.fn(async (): Promise<CliRunResult> => ({
      status: 0,
      signal: null,
      timedOut: false,
      stdout: '',
      stderr: '',
    }));

    const shell = createPcAppShell({
      platform: 'darwin',
      appName: 'IM.codes',
      userDataDir,
      createMainWindow: (opts) => createFakeShellWindow({ webPreferences: opts.webPreferences, cookies }),
      createPromptWindow: () => {
        throw new Error('unused');
      },
      setApplicationMenu: () => {},
      openExternal: () => {},
      showSaveDialogSync: () => undefined,
      showMessageBox: async (_win, opts) => {
        prompts.push(opts);
        return { response: 1 };
      },
      bindDeps: {
        imcodesHome,
        resourcesPath,
        plistPath,
        hostname: () => 'M3',
        probeSystemTmux: () => true,
        fetch: wrapLegacyMintFetch(fetchSpy),
        runCli: cliSpy,
      },
    });

    await shell.addAndSelectServer('https://deck.example.com:443');

    // Auto cookie event & renewal + explicit maybeBind must emit 0 prompts and return kept_existing.
    cookies.emitChanged({ name: COOKIE_SESSION, domain: 'deck.example.com', path: '/' }, false);
    cookies.emitChanged({ name: COOKIE_SESSION, domain: 'deck.example.com', path: '/' }, true, 'overwrite');
    cookies.emitChanged({ name: COOKIE_SESSION, domain: 'deck.example.com', path: '/' }, false, 'explicit');
    await vi.waitFor(() => {
      expect(shell.bind.isInFlight('https://deck.example.com')).toBe(false);
    });
    const autoOutcome = await shell.bind.maybeBind('https://deck.example.com');
    expect(autoOutcome.status).toBe('kept_existing');
    expect(prompts).toHaveLength(0);
    // Same-origin auto-bind may run a read-only GET /api/server ownership probe,
    // and must never call mint/API-key endpoints.
    for (const [input, init] of fetchSpy.mock.calls) {
      expect(new URL(String(input)).pathname).toBe('/api/server');
      expect((init?.method ?? 'GET').toUpperCase()).toBe('GET');
    }

    // Even if server.json has default :443 port and trailing slash variants, same-origin check stays silent.
    writeFileSync(
      serverJsonPath,
      JSON.stringify({
        serverId: 'srv_same',
        token: 'tok_same',
        workerUrl: 'https://deck.example.com:443',
        serverName: 'M3',
        boundAt: 1000,
      }),
    );
    expect((await shell.bind.maybeBind('https://deck.example.com')).status).toBe('kept_existing');
    expect(prompts).toHaveLength(0);

    // Malformed existing workerUrl falls back safely without throwing.
    writeFileSync(
      serverJsonPath,
      JSON.stringify({
        serverId: 'srv_bad',
        token: 'tok_bad',
        workerUrl: 'not-a-valid-url',
        serverName: 'Bad',
        boundAt: 1000,
      }),
    );
    await expect(shell.bind.maybeBind('https://deck.example.com')).resolves.toEqual({ status: 'bound' });
    expect(prompts).toHaveLength(1);

    // Restore valid same-origin server.json and verify explicit manual menu bind still prompts.
    writeFileSync(
      serverJsonPath,
      JSON.stringify({
        serverId: 'srv_same',
        token: 'tok_same',
        workerUrl: 'https://deck.example.com',
        serverName: 'M3',
        boundAt: 1000,
      }),
    );
    const manualOutcome = await shell.bind.triggerManualBind();
    expect(manualOutcome.status).toBe('bound');
    expect(prompts).toHaveLength(2);
    const nonProbeCalls = fetchSpy.mock.calls.filter(([input, init]) => (
      !(new URL(String(input)).pathname === '/api/server' && (init?.method ?? 'GET').toUpperCase() === 'GET')
    ));
    expect(nonProbeCalls).toHaveLength(4);
  });

  it('preserves Keep Existing across Set-Cookie overwrite renewals and app restarts, and degrades gracefully on bad store', async () => {
    const serverJsonPath = path.join(imcodesHome, 'server.json');
    const initialServerJson = JSON.stringify({
      serverId: 'srv_a',
      token: 'tok_a',
      workerUrl: 'https://server-a.example',
      serverName: 'BoxA',
      boundAt: 1000,
    });
    writeFileSync(serverJsonPath, initialServerJson);

    const cookies = createFakeCookies({
      'https://server-b.example': [
        { name: COOKIE_SESSION, value: 'jwt-b' },
        { name: COOKIE_CSRF, value: 'csrf-b' },
      ],
    });
    const prompts1: BindMessageBoxOptions[] = [];
    const shell1 = createPcAppShell({
      platform: 'darwin',
      appName: 'IM.codes',
      userDataDir,
      createMainWindow: (opts) => createFakeShellWindow({ webPreferences: opts.webPreferences, cookies }),
      createPromptWindow: () => {
        throw new Error('unused');
      },
      setApplicationMenu: () => {},
      openExternal: () => {},
      showSaveDialogSync: () => undefined,
      showMessageBox: async (_win, opts) => {
        prompts1.push(opts);
        return { response: 0 }; // Keep Existing
      },
      bindDeps: {
        imcodesHome,
        resourcesPath,
        plistPath,
      },
    });

    await shell1.addAndSelectServer('https://server-b.example');
    cookies.emitChanged({ name: COOKIE_SESSION, domain: 'server-b.example', path: '/' }, false, 'explicit');
    await vi.waitFor(() => {
      expect(prompts1).toHaveLength(1);
    });
    expect(shell1.bind.hasAskedThisLogin('https://server-b.example')).toBe(true);

    // Chromium sliding Set-Cookie renewal: (removed: true, cause: 'overwrite') then (removed: false, cause: 'explicit')
    cookies.emitChanged({ name: COOKIE_SESSION, domain: 'server-b.example', path: '/' }, true, 'overwrite');
    expect(shell1.bind.hasAskedThisLogin('https://server-b.example')).toBe(true);
    cookies.emitChanged({ name: COOKIE_SESSION, domain: 'server-b.example', path: '/' }, false, 'explicit');
    await new Promise((r) => setTimeout(r, 20));
    expect(prompts1).toHaveLength(1);
    expect((await shell1.bind.maybeBind('https://server-b.example')).status).toBe('already_asked');

    // Real logout (removed: true, cause: 'explicit') clears both in-memory and persisted Keep Existing state.
    cookies.emitChanged({ name: COOKIE_SESSION, domain: 'server-b.example', path: '/' }, true, 'explicit');
    expect(shell1.bind.hasAskedThisLogin('https://server-b.example')).toBe(false);

    // Re-prompt once on fresh login after real logout, then Keep Existing persists again for restart check.
    expect((await shell1.bind.maybeBind('https://server-b.example')).status).toBe('kept_existing');
    expect(prompts1).toHaveLength(2);

    // Simulated app restart (new BindCoordinator reading kept-bindings.json in userDataDir): still no prompt, server.json untouched.
    const prompts2: BindMessageBoxOptions[] = [];
    const shell2 = createPcAppShell({
      platform: 'darwin',
      appName: 'IM.codes',
      userDataDir,
      createMainWindow: (opts) => createFakeShellWindow({ webPreferences: opts.webPreferences, cookies }),
      createPromptWindow: () => {
        throw new Error('unused');
      },
      setApplicationMenu: () => {},
      openExternal: () => {},
      showSaveDialogSync: () => undefined,
      showMessageBox: async (_win, opts) => {
        prompts2.push(opts);
        return { response: 0 };
      },
      bindDeps: {
        imcodesHome,
        resourcesPath,
        plistPath,
      },
    });
    await shell2.ensureWindow();
    expect((await shell2.bind.maybeBind('https://server-b.example')).status).toBe('already_asked');
    expect(prompts2).toHaveLength(0);
    expect(readFileSync(serverJsonPath, 'utf8')).toBe(initialServerJson);

    // If machine rebinds to server-c, persisted (server-a -> server-b) does not suppress prompting for (server-c -> server-b).
    writeFileSync(
      serverJsonPath,
      JSON.stringify({
        serverId: 'srv_c',
        token: 'tok_c',
        workerUrl: 'https://server-c.example',
        serverName: 'BoxC',
        boundAt: 2000,
      }),
    );
    expect((await shell2.bind.maybeBind('https://server-b.example')).status).toBe('kept_existing');
    expect(prompts2).toHaveLength(1);

    // Corrupt or unwritable kept-bindings.json path degrades silently to in-memory dedupe without throwing.
    const blockedDirAsFile = path.join(tempRoot, 'not-a-directory');
    writeFileSync(blockedDirAsFile, 'blocker');
    const corruptCoord = new BindCoordinator({
      platform: 'darwin',
      imcodesHome,
      resourcesPath,
      plistPath,
      keptBindingStorePath: path.join(blockedDirAsFile, 'kept-bindings.json'),
      getCurrentTrustedOrigin: () => 'https://server-b.example',
      onDidNavigateTrustedOrigin: () => () => {},
      showMessageBox: async () => ({ response: 0 }),
      showNotification: () => {},
    });
    expect((await corruptCoord.maybeBind('https://server-b.example', cookies)).status).toBe('kept_existing');
    expect((await corruptCoord.maybeBind('https://server-b.example', cookies)).status).toBe('already_asked');

    const corruptJsonPath = path.join(tempRoot, 'corrupt-kept.json');
    writeFileSync(corruptJsonPath, '{corrupt json');
    const corruptJsonCoord = new BindCoordinator({
      platform: 'darwin',
      imcodesHome,
      resourcesPath,
      plistPath,
      keptBindingStorePath: corruptJsonPath,
      getCurrentTrustedOrigin: () => 'https://server-b.example',
      onDidNavigateTrustedOrigin: () => () => {},
      showMessageBox: async () => ({ response: 0 }),
      showNotification: () => {},
    });
    expect((await corruptJsonCoord.maybeBind('https://server-b.example', cookies)).status).toBe('kept_existing');
  });

  it('passes real production csrfMiddleware for POST mint and DELETE revoke across custom domains and non-default ports', async () => {
    for (const rawOrigin of ['https://deck.example.com/', 'https://selfhost.example:8443/']) {
      const normalizedOrigin = rawOrigin.replace(/\/+$/, '');
      const app = new Hono<{ Bindings: Env }>();
      app.use('/api/*', async (c, next) => {
        c.env = {
          NODE_ENV: 'production',
          SERVER_URL: normalizedOrigin,
          ALLOWED_ORIGINS: normalizedOrigin,
        } as unknown as Env;
        await next();
      });
      app.use('/api/*', csrfMiddleware());

      const observedRequests: Array<{ method: string; path: string; origin: string | null; csrfHeader: string | null; cookie: string | null }> = [];
      app.post('/api/auth/user/me/keys', (c) => {
        observedRequests.push({
          method: 'POST',
          path: new URL(c.req.url).pathname,
          origin: c.req.header('Origin') ?? null,
          csrfHeader: c.req.header(HEADER_CSRF) ?? null,
          cookie: c.req.header('Cookie') ?? null,
        });
        return c.json({ id: 'key_prod_1', apiKey: 'deck_prod_123' }, 201);
      });
      app.delete('/api/auth/user/me/keys/:keyId', (c) => {
        observedRequests.push({
          method: 'DELETE',
          path: new URL(c.req.url).pathname,
          origin: c.req.header('Origin') ?? null,
          csrfHeader: c.req.header(HEADER_CSRF) ?? null,
          cookie: c.req.header('Cookie') ?? null,
        });
        return c.body(null, 204);
      });

      const realCsrfFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const res = await app.request(String(input), init);
        return res;
      }) as typeof globalThis.fetch;

      const cookies = createFakeCookies({
        [rawOrigin]: [
          { name: COOKIE_SESSION, value: 'prod-jwt-val' },
          { name: COOKIE_CSRF, value: 'prod-csrf-val' },
        ],
        [normalizedOrigin]: [
          { name: COOKIE_SESSION, value: 'prod-jwt-val' },
          { name: COOKIE_CSRF, value: 'prod-csrf-val' },
        ],
      });

      // 1. Happy path: POST /api/auth/user/me/keys passes production csrfMiddleware -> 201 + bound
      const notifications: Array<{ title: string; body: string }> = [];
      const shownBoxes: BindMessageBoxOptions[] = [];
      const coordOk = new BindCoordinator({
        platform: 'win32',
        imcodesHome,
        resourcesPath,
        plistPath,
        hostname: () => 'win-box',
        getCurrentTrustedOrigin: () => normalizedOrigin,
        onDidNavigateTrustedOrigin: () => () => {},
        showMessageBox: async (b) => {
          shownBoxes.push(b);
          return { response: 0 };
        },
        showNotification: (n) => notifications.push(n),
        probeSystemTmux: () => true,
        fetch: realCsrfFetch,
        runCli: async () => ({ status: 0, signal: null, timedOut: false, stdout: 'Bound', stderr: '' }),
      });

      const okOutcome = await coordOk.maybeBind(rawOrigin, cookies);
      expect(okOutcome.status).toBe('bound');
      expect(shownBoxes).toHaveLength(0);
      expect(notifications).toHaveLength(1);
      expect(observedRequests).toEqual([
        {
          method: 'POST',
          path: '/api/auth/user/me/keys',
          origin: normalizedOrigin,
          csrfHeader: 'prod-csrf-val',
          cookie: 'rcc_session=prod-jwt-val; rcc_csrf=prod-csrf-val',
        },
        {
          method: 'DELETE',
          path: '/api/auth/user/me/keys/key_prod_1',
          origin: normalizedOrigin,
          csrfHeader: 'prod-csrf-val',
          cookie: 'rcc_session=prod-jwt-val; rcc_csrf=prod-csrf-val',
        },
      ]);

      // 2. Deterministic CLI failure: DELETE rollback ALSO passes production csrfMiddleware -> 204 (not 403)
      observedRequests.length = 0;
      const failBoxes: BindMessageBoxOptions[] = [];
      const coordFail = new BindCoordinator({
        platform: 'win32',
        imcodesHome,
        resourcesPath,
        plistPath,
        hostname: () => 'win-box',
        getCurrentTrustedOrigin: () => normalizedOrigin,
        onDidNavigateTrustedOrigin: () => () => {},
        showMessageBox: async (b) => {
          failBoxes.push(b);
          return { response: 0 };
        },
        showNotification: () => {},
        probeSystemTmux: () => true,
        fetch: realCsrfFetch,
        runCli: async () => ({ status: 1, signal: null, timedOut: false, stdout: '', stderr: 'bind failed' }),
      });

      const failOutcome = await coordFail.maybeBind(rawOrigin, cookies);
      expect(failOutcome.status).toBe('failed');
      expect(failOutcome.error?.kind).toBe('cli_failed_revoked');
      expect(observedRequests).toHaveLength(2);
      expect(observedRequests[1]).toEqual({
        method: 'DELETE',
        path: '/api/auth/user/me/keys/key_prod_1',
        origin: normalizedOrigin,
        csrfHeader: 'prod-csrf-val',
        cookie: 'rcc_session=prod-jwt-val; rcc_csrf=prod-csrf-val',
      });
    }
  });

  it('defers bind cleanly when rcc_session arrives before rcc_csrf, binds once rcc_csrf lands, and ignores rcc_csrf removals on asked state', async () => {
    const origin = 'https://app.im.codes';
    const domain = 'app.im.codes';
    const cookies = createFakeCookies({
      [origin]: [{ name: COOKIE_SESSION, value: 'secret-jwt-value' }],
    });
    const fetchCalls: Array<{ url: string; init?: RequestInit }> = [];
    const shownBoxes: BindMessageBoxOptions[] = [];
    const notifications: Array<{ title: string; body: string }> = [];

    const coord = new BindCoordinator({
      platform: 'win32',
      imcodesHome,
      resourcesPath,
      plistPath,
      hostname: () => 'win-desktop',
      getCurrentTrustedOrigin: () => origin,
      onDidNavigateTrustedOrigin: () => () => {},
      showMessageBox: async (b) => {
        shownBoxes.push(b);
        return { response: 0 };
      },
      showNotification: (n) => notifications.push(n),
      probeSystemTmux: () => true,
      fetch: wrapLegacyMintFetch(async (url: string, init?: RequestInit) => {
        fetchCalls.push({ url, init });
        return new Response(JSON.stringify({ id: 'k_order', apiKey: 'deck_order_1' }), { status: 201 });
      }),
      runCli: async () => ({ status: 0, signal: null, timedOut: false, stdout: 'Bound', stderr: '' }),
    });
    coord.attachCookies(cookies);

    // 1. rcc_session arrives first without rcc_csrf -> no fetch, no error box, not marked asked
    cookies.emitChanged({ name: COOKIE_SESSION, domain, path: '/' }, false);
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchCalls).toHaveLength(0);
    expect(shownBoxes).toHaveLength(0);
    expect(coord.hasAskedThisLogin(origin)).toBe(false);

    // Explicit manual trigger without rcc_csrf shows sign-in guidance cleanly, never sends rcc_csrf=undefined or leaks jwt
    const manualMissing = await coord.triggerManualBind(cookies);
    expect(manualMissing.status).toBe('no_csrf_cookie');
    expect(fetchCalls).toHaveLength(0);
    expect(shownBoxes).toHaveLength(1);
    expect(JSON.stringify(shownBoxes[0])).not.toContain('secret-jwt-value');
    expect(JSON.stringify(shownBoxes[0])).not.toContain('undefined');

    // 2. rcc_csrf commits right after -> attachCookies triggers bind and succeeds
    cookies.setCookies(origin, [
      { name: COOKIE_SESSION, value: 'secret-jwt-value' },
      { name: COOKIE_CSRF, value: 'fresh-csrf-token' },
    ]);
    cookies.emitChanged({ name: COOKIE_CSRF, domain, path: '/' }, false, 'explicit');
    await vi.waitFor(() => {
      expect(notifications).toHaveLength(1);
    });
    expect(fetchCalls).toHaveLength(2);
    expect(fetchCalls[1]?.init?.method).toBe('DELETE');

    // 3. When bound to a different server, rcc_session before rcc_csrf must NOT prompt or set askedThisLogin,
    //    and rcc_csrf removal (both overwrite and explicit) must NOT clear askedThisLogin or loop.
    const otherOrigin = 'https://other.im.codes';
    writeFileSync(
      path.join(imcodesHome, 'server.json'),
      JSON.stringify({
        serverId: 'srv_cur',
        token: 'tok_cur',
        workerUrl: origin,
        serverName: 'win-desktop',
        boundAt: 1000,
      }),
    );
    const otherCookies = createFakeCookies({
      [otherOrigin]: [{ name: COOKIE_SESSION, value: 'other-jwt' }],
    });
    const otherPrompts: BindMessageBoxOptions[] = [];
    const coordOther = new BindCoordinator({
      platform: 'win32',
      imcodesHome,
      resourcesPath,
      plistPath,
      hostname: () => 'win-desktop',
      getCurrentTrustedOrigin: () => otherOrigin,
      onDidNavigateTrustedOrigin: () => () => {},
      showMessageBox: async (b) => {
        otherPrompts.push(b);
        return { response: 0 }; // Keep Existing
      },
      showNotification: () => {},
      probeSystemTmux: () => true,
    });
    coordOther.attachCookies(otherCookies);

    otherCookies.emitChanged({ name: COOKIE_SESSION, domain: 'other.im.codes', path: '/' }, false);
    await new Promise((r) => setTimeout(r, 20));
    expect(otherPrompts).toHaveLength(0);
    expect(coordOther.hasAskedThisLogin(otherOrigin)).toBe(false);

    otherCookies.setCookies(otherOrigin, [
      { name: COOKIE_SESSION, value: 'other-jwt' },
      { name: COOKIE_CSRF, value: 'other-csrf' },
    ]);
    otherCookies.emitChanged({ name: COOKIE_CSRF, domain: 'other.im.codes', path: '/' }, false);
    await vi.waitFor(() => {
      expect(otherPrompts).toHaveLength(1);
    });
    expect(coordOther.hasAskedThisLogin(otherOrigin)).toBe(true);

    // Sliding rcc_csrf overwrite or removal must not clear askedThisLogin or trigger re-prompt loop
    otherCookies.emitChanged({ name: COOKIE_CSRF, domain: 'other.im.codes', path: '/' }, true, 'overwrite');
    otherCookies.emitChanged({ name: COOKIE_CSRF, domain: 'other.im.codes', path: '/' }, true, 'explicit');
    expect(coordOther.hasAskedThisLogin(otherOrigin)).toBe(true);
    otherCookies.emitChanged({ name: COOKIE_CSRF, domain: 'other.im.codes', path: '/' }, false, 'explicit');
    await new Promise((r) => setTimeout(r, 20));
    expect(otherPrompts).toHaveLength(1);

    // Only non-overwrite rcc_session removal clears askedThisLogin
    otherCookies.emitChanged({ name: COOKIE_SESSION, domain: 'other.im.codes', path: '/' }, true, 'explicit');
    expect(coordOther.hasAskedThisLogin(otherOrigin)).toBe(false);
  });

  it('coalesces overlapping rcc_csrf events while in-flight auto-read or manual missing-cookie dialog is active, and drops pending recheck on logout or origin switch', async () => {
    const origin = 'https://overlap.im.codes';
    const domain = 'overlap.im.codes';

    const makeProdApp = () => {
      const app = new Hono<{ Bindings: Env }>();
      app.use('/api/*', async (c, next) => {
        c.env = {
          NODE_ENV: 'production',
          SERVER_URL: origin,
          ALLOWED_ORIGINS: origin,
        } as unknown as Env;
        await next();
      });
      app.use('/api/*', csrfMiddleware());
      let mintCount = 0;
      app.post('/api/auth/user/me/keys', () => {
        mintCount += 1;
        return Response.json({ id: `k_${mintCount}`, apiKey: `deck_overlap_${mintCount}` }, { status: 201 });
      });
      return {
        getMintCount: () => mintCount,
        fetch: ((input: string | URL | Request, init?: RequestInit) => app.request(String(input), init)) as typeof globalThis.fetch,
      };
    };

    // Case A: Auto flow has read/is waiting on empty rcc_csrf snapshot when rcc_csrf event fires concurrently.
    {
      const prod = makeProdApp();
      let resolveFirstCsrfGet!: (cookies: CookieLike[]) => void;
      let csrfReadCount = 0;
      let hasCsrfInJar = false;
      const emitter = new EventEmitter();
      const overlapCookies: CookiesChangeEventLike & {
        emitChanged: (c: CookieLike, removed: boolean, cause?: unknown) => void;
      } = {
        on: (ev, l) => emitter.on(ev, l),
        emitChanged: (c, removed, cause = 'explicit') => emitter.emit('changed', {}, c, cause, removed),
        get: async (filter) => {
          if (filter.name === COOKIE_SESSION) {
            return [{ name: COOKIE_SESSION, value: 'jwt-overlap-1' }];
          }
          csrfReadCount += 1;
          if (csrfReadCount === 1) {
            return new Promise<CookieLike[]>((resolve) => {
              resolveFirstCsrfGet = resolve;
            });
          }
          return hasCsrfInJar ? [{ name: COOKIE_CSRF, value: 'csrf-overlap-1' }] : [];
        },
      };
      const notifications: Array<{ title: string; body: string }> = [];
      const coord = new BindCoordinator({
        platform: 'win32',
        imcodesHome,
        resourcesPath,
        plistPath,
        hostname: () => 'win-overlap',
        getCurrentTrustedOrigin: () => origin,
        onDidNavigateTrustedOrigin: () => () => {},
        showMessageBox: async () => ({ response: 0 }),
        showNotification: (n) => notifications.push(n),
        probeSystemTmux: () => true,
        fetch: prod.fetch,
        runCli: async () => ({ status: 0, signal: null, timedOut: false, stdout: 'Bound', stderr: '' }),
      });
      coord.attachCookies(overlapCookies);

      const initialPromise = coord.maybeBind(origin, overlapCookies);
      await vi.waitFor(() => {
        expect(resolveFirstCsrfGet).toBeTypeOf('function');
      });

      // Concurrent rcc_csrf event lands BEFORE first maybeBind exits inFlight!
      hasCsrfInJar = true;
      overlapCookies.emitChanged({ name: COOKIE_CSRF, domain, path: '/' }, false);
      resolveFirstCsrfGet([]); // Initial read completes with empty snapshot -> exits no_csrf_cookie

      const initialOutcome = await initialPromise;
      expect(initialOutcome.status).toBe('no_csrf_cookie');

      // Without any third event or manual trigger, coalesced recheck runs once and binds cleanly.
      await vi.waitFor(() => {
        expect(notifications).toHaveLength(1);
      });
      expect(prod.getMintCount()).toBe(1);
    }

    // Case B: Manual trigger is awaiting missing-cookie dialog while rcc_csrf lands concurrently.
    {
      const prod = makeProdApp();
      let resolveDialog!: (res: { response: number }) => void;
      const emitter = new EventEmitter();
      let hasCsrf = false;
      const manualCookies: CookiesChangeEventLike & {
        emitChanged: (c: CookieLike, removed: boolean, cause?: unknown) => void;
      } = {
        on: (ev, l) => emitter.on(ev, l),
        emitChanged: (c, removed, cause = 'explicit') => emitter.emit('changed', {}, c, cause, removed),
        get: async (filter) => {
          if (filter.name === COOKIE_SESSION) return [{ name: COOKIE_SESSION, value: 'jwt-overlap-2' }];
          return hasCsrf ? [{ name: COOKIE_CSRF, value: 'csrf-overlap-2' }] : [];
        },
      };
      const notifications: Array<{ title: string; body: string }> = [];
      const coord = new BindCoordinator({
        platform: 'win32',
        imcodesHome,
        resourcesPath,
        plistPath,
        hostname: () => 'win-overlap',
        getCurrentTrustedOrigin: () => origin,
        onDidNavigateTrustedOrigin: () => () => {},
        showMessageBox: () =>
          new Promise((resolve) => {
            resolveDialog = resolve;
          }),
        showNotification: (n) => notifications.push(n),
        probeSystemTmux: () => true,
        fetch: prod.fetch,
        runCli: async () => ({ status: 0, signal: null, timedOut: false, stdout: 'Bound', stderr: '' }),
      });
      coord.attachCookies(manualCookies);

      const manualPromise = coord.triggerManualBind(manualCookies);
      await vi.waitFor(() => {
        expect(resolveDialog).toBeTypeOf('function');
      });

      // While user still hasn't dismissed missing-cookie dialog, rcc_csrf commits!
      hasCsrf = true;
      manualCookies.emitChanged({ name: COOKIE_CSRF, domain, path: '/' }, false);
      resolveDialog({ response: 0 });

      const manualOutcome = await manualPromise;
      expect(manualOutcome.status).toBe('no_csrf_cookie');

      // After dialog resolves & inFlight releases, coalesced recheck runs once and mints once.
      await vi.waitFor(() => {
        expect(notifications).toHaveLength(1);
      });
      expect(prod.getMintCount()).toBe(1);
    }

    // Case C: Pending recheck is discarded if user logs out or switches trusted origin mid-flight.
    for (const dropReason of ['logout', 'origin_switch'] as const) {
      const prod = makeProdApp();
      let currentOrigin: string | null = origin;
      let resolveDialog!: (res: { response: number }) => void;
      const emitter = new EventEmitter();
      let hasCsrf = false;
      const cookies: CookiesChangeEventLike & {
        emitChanged: (c: CookieLike, removed: boolean, cause?: unknown) => void;
      } = {
        on: (ev, l) => emitter.on(ev, l),
        emitChanged: (c, removed, cause = 'explicit') => emitter.emit('changed', {}, c, cause, removed),
        get: async (filter) => {
          if (filter.name === COOKIE_SESSION) return [{ name: COOKIE_SESSION, value: 'jwt-drop' }];
          return hasCsrf ? [{ name: COOKIE_CSRF, value: 'csrf-drop' }] : [];
        },
      };
      const coord = new BindCoordinator({
        platform: 'win32',
        imcodesHome,
        resourcesPath,
        plistPath,
        hostname: () => 'win-overlap',
        getCurrentTrustedOrigin: () => currentOrigin,
        onDidNavigateTrustedOrigin: () => () => {},
        showMessageBox: () =>
          new Promise((resolve) => {
            resolveDialog = resolve;
          }),
        showNotification: () => {},
        probeSystemTmux: () => true,
        fetch: prod.fetch,
      });
      coord.attachCookies(cookies);

      const p = coord.triggerManualBind(cookies);
      await vi.waitFor(() => {
        expect(resolveDialog).toBeTypeOf('function');
      });

      hasCsrf = true;
      cookies.emitChanged({ name: COOKIE_CSRF, domain, path: '/' }, false);
      if (dropReason === 'logout') {
        cookies.emitChanged({ name: COOKIE_SESSION, domain, path: '/' }, true, 'explicit');
      } else {
        currentOrigin = 'https://switched.im.codes';
      }
      resolveDialog({ response: 0 });
      await p;
      await new Promise((r) => setTimeout(r, 20));
      expect(prod.getMintCount()).toBe(0);
    }
  });

  it('sets windowsHide on win32 and retries only pre-launch EACCES/EBUSY/EPERM spawn failures with bounded backoff', async () => {
    const createChild = () =>
      Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        kill: vi.fn(),
      });

    // 1) Transient EACCES + EBUSY (sync throw + async error event) retries and succeeds on 3rd attempt with windowsHide=true
    const seenSpawnOpts: Array<{ windowsHide?: boolean }> = [];
    const sleepDelays: number[] = [];
    let attempt = 0;
    const retryRes = await defaultRunCli('C:\\app\\resources\\imcodes.exe', ['bind', 'https://app.im.codes/bind/k', 'winbox'], {
      env: { PATH: 'C:\\Windows' },
      timeoutMs: 5000,
      platform: 'win32',
      sleep: async (ms) => {
        sleepDelays.push(ms);
      },
      spawnImpl: ((_cmd: string, _args: readonly string[], opts: { windowsHide?: boolean }) => {
        seenSpawnOpts.push({ windowsHide: opts.windowsHide });
        attempt += 1;
        if (attempt === 1) {
          const err = Object.assign(new Error('spawn C:\\app\\resources\\imcodes.exe EACCES'), { code: 'EACCES' });
          throw err;
        }
        const child = createChild();
        queueMicrotask(() => {
          if (attempt === 2) {
            child.emit('error', Object.assign(new Error('resource busy'), { code: 'EBUSY' }));
          } else {
            child.emit('close', 0, null);
          }
        });
        return child as never;
      }) as never,
    });
    expect(retryRes.status).toBe(0);
    expect(attempt).toBe(3);
    expect(seenSpawnOpts).toEqual([{ windowsHide: true }, { windowsHide: true }, { windowsHide: true }]);
    expect(sleepDelays).toEqual([
      DEFAULT_TRANSIENT_SPAWN_RETRY_DELAYS_MS[0],
      DEFAULT_TRANSIENT_SPAWN_RETRY_DELAYS_MS[1],
    ]);

    // 2) Exhausted EPERM through BindCoordinator opens dark failure prompt ONCE, preserves minted key, and surfaces EPERM
    const tempDir = mkdtempSync(path.join(os.tmpdir(), 'imcodes-eacces-exhaust-'));
    try {
    const imcodesHome = path.join(tempDir, '.imcodes');
    const resourcesPath = path.join(tempDir, 'resources');
    mkdirSync(imcodesHome, { recursive: true });
    mkdirSync(resourcesPath, { recursive: true });
    writeFileSync(path.join(resourcesPath, 'imcodes.exe'), 'exe');

    const cookies = createFakeCookies({
      'https://app.im.codes': [
        { name: COOKIE_SESSION, value: 'jwt-win' },
        { name: COOKIE_CSRF, value: 'csrf-win' },
      ],
    });
    const fetchCalls: Array<{ method: string; url: string }> = [];
    const promptLoads: string[] = [];
    const spawnCalls: number[] = [];
    const sleepCalls: number[] = [];

    const coordExhaust = new BindCoordinator({
      platform: 'win32',
      imcodesHome,
      resourcesPath,
      hostname: () => 'win-defender',
      getCurrentTrustedOrigin: () => 'https://app.im.codes',
      onDidNavigateTrustedOrigin: () => () => {},
      showMessageBox: async () => {
        throw new Error('showMessageBox should not run when prompt window succeeds');
      },
      showNotification: () => {},
      createPromptWindow: (() => {
        const winEmitter = new EventEmitter();
        const wcEmitter = Object.assign(new EventEmitter(), {
          setWindowOpenHandler: vi.fn(),
        });
        const win: PromptWindowLike = {
          isDestroyed: () => false,
          close: () => winEmitter.emit('closed'),
          on: (ev, fn) => winEmitter.on(ev, fn),
          loadURL: (url) => {
            promptLoads.push(url);
            queueMicrotask(() => {
              wcEmitter.emit('will-navigate', { preventDefault: () => {} }, `${BIND_FAILURE_PROMPT_ORIGIN}/close`);
            });
          },
          webContents: wcEmitter,
        };
        return win;
      }) as PromptWindowFactory,
      probeSystemTmux: () => true,
      sleep: async (ms) => {
        sleepCalls.push(ms);
      },
      spawnImpl: (() => {
        spawnCalls.push(1);
        const child = createChild();
        queueMicrotask(() => {
          child.emit('error', Object.assign(new Error('operation not permitted'), { code: 'EPERM' }));
        });
        return child as never;
      }) as never,
      fetch: wrapLegacyMintFetch(async (url: string, init?: RequestInit) => {
        fetchCalls.push({ method: init?.method ?? 'GET', url });
        return new Response(JSON.stringify({ id: 'k_win', apiKey: 'deck_win_1' }), { status: 201 });
      }),
    });

    const outExhaust = await coordExhaust.maybeBind('https://app.im.codes', cookies);
    expect(outExhaust.status).toBe('failed');
    expect(outExhaust.error?.kind).toBe('cli_failed_uncertain');
    expect(outExhaust.error?.message).toContain('EPERM');
    expect(fetchCalls).toHaveLength(1); // Minted ONCE, NOT revoked on EPERM!
    expect(spawnCalls).toHaveLength(4); // 1 initial + 3 retries
    expect(sleepCalls).toEqual([...DEFAULT_TRANSIENT_SPAWN_RETRY_DELAYS_MS]);
    expect(promptLoads).toHaveLength(1);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }

    // 3) Non-zero child exit code (status === 1) and non-win32 windowsHide=undefined are NEVER retried
    let nonZeroCalls = 0;
    let darwinWindowsHide: boolean | undefined = true;
    const nonZeroRes = await defaultRunCli('imcodes', ['bind'], {
      env: {},
      timeoutMs: 5000,
      platform: 'darwin',
      sleep: async () => {
        throw new Error('must not sleep on non-zero exit');
      },
      spawnImpl: ((_cmd: string, _args: readonly string[], opts: { windowsHide?: boolean }) => {
        nonZeroCalls += 1;
        darwinWindowsHide = opts.windowsHide;
        const child = createChild();
        queueMicrotask(() => {
          child.stderr.emit('data', 'invalid bind key');
          child.emit('close', 1, null);
        });
        return child as never;
      }) as never,
    });
    expect(nonZeroCalls).toBe(1);
    expect(darwinWindowsHide).toBeUndefined();
    expect(nonZeroRes.status).toBe(1);
    expect(nonZeroRes.stderr).toBe('invalid bind key');

    // 4) Pre-launch ENOENT is NOT retried
    let enoentCalls = 0;
    const enoentRes = await defaultRunCli('imcodes', ['bind'], {
      env: {},
      timeoutMs: 5000,
      platform: 'win32',
      sleep: async () => {
        throw new Error('must not sleep on ENOENT');
      },
      spawnImpl: (() => {
        enoentCalls += 1;
        const child = createChild();
        queueMicrotask(() => {
          child.emit('error', Object.assign(new Error('spawn imcodes ENOENT'), { code: 'ENOENT' }));
        });
        return child as never;
      }) as never,
    });
    expect(enoentCalls).toBe(1);
    expect((enoentRes.error as NodeJS.ErrnoException)?.code).toBe('ENOENT');
  });

  it('renders XSS-safe dark copyable failure prompt with controlled-node note, handles copy/retry/logout cleanup, and falls back to showMessageBox', async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), 'imcodes-failure-prompt-'));
    try {
    const imcodesHome = path.join(tempDir, '.imcodes');
    mkdirSync(imcodesHome, { recursive: true });

    // 1) XSS escaping + dark styling + CSP in buildBindFailurePromptDataUrl
    const xssPayload = '<script>alert("xss")</script>&\'';
    const dataUrl = buildBindFailurePromptDataUrl({
      locale: 'en',
      severity: 'warning',
      title: `Title ${xssPayload}`,
      message: `Msg ${xssPayload}`,
      checkNote: `Check ${xssPayload}`,
      errorText: `Err ${xssPayload}`,
      manualCommand: `imcodes bind https://app.im.codes/bind/${xssPayload}`,
      controlledNodeNote: `Node ${xssPayload}`,
    });
    const decodedHtml = decodeURIComponent(dataUrl.replace('data:text/html;charset=utf-8,', ''));
    expect(decodedHtml).toContain("default-src 'none'; style-src 'unsafe-inline';");
    expect(decodedHtml).toContain('background: #080b10');
    expect(decodedHtml).toContain('user-select: text');
    expect(decodedHtml).not.toContain('<script>');
    expect(decodedHtml).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;&amp;&#39;');
    expect(decodedHtml).toContain(`href="${BIND_FAILURE_PROMPT_ORIGIN}/copy-error"`);
    expect(decodedHtml).toContain(`href="${BIND_FAILURE_PROMPT_ORIGIN}/copy-command"`);
    expect(decodedHtml).toContain(`href="${BIND_FAILURE_PROMPT_ORIGIN}/retry"`);
    expect(decodedHtml).toContain(`href="${BIND_FAILURE_PROMPT_ORIGIN}/close"`);

    // 2) openBindFailurePrompt: rejects untrusted origins, copies error/command, updates Copied! state, double-retry settles once
    const clipboardWrites: string[] = [];
    const loadedUrls: string[] = [];
    let destroyed = false;
    const winEmitter = new EventEmitter();
    const wcEmitter = Object.assign(new EventEmitter(), {
      setWindowOpenHandler: vi.fn(),
    });
    const promptPromise = openBindFailurePrompt(
      () => ({
        isDestroyed: () => destroyed,
        close: () => {
          destroyed = true;
          winEmitter.emit('closed');
        },
        on: (ev, fn) => winEmitter.on(ev, fn),
        loadURL: (url) => {
          loadedUrls.push(url);
        },
        webContents: wcEmitter,
      }),
      {
        locale: 'en',
        severity: 'error',
        title: 'Machine Bind Failed',
        message: 'Failed to bind.',
        errorText: 'spawn EACCES',
        manualCommand: 'imcodes bind https://app.im.codes/bind/<api-key> host-1',
        writeClipboardText: (txt) => {
          clipboardWrites.push(txt);
        },
      },
    );

    expect(loadedUrls).toHaveLength(1);
    expect(wcEmitter.setWindowOpenHandler).toHaveBeenCalledTimes(1);

    // Untrusted navigations ignored
    wcEmitter.emit('will-navigate', { preventDefault: () => {} }, 'https://evil.example/copy-command');
    wcEmitter.emit('will-navigate', { preventDefault: () => {} }, 'javascript:alert(1)');
    expect(clipboardWrites).toHaveLength(0);

    // Copy Error & Copy Command actions
    wcEmitter.emit('will-navigate', { preventDefault: () => {} }, `${BIND_FAILURE_PROMPT_ORIGIN}/copy-error`);
    await vi.waitFor(() => {
      expect(clipboardWrites).toEqual(['spawn EACCES']);
      expect(loadedUrls).toHaveLength(2);
    });
    expect(decodeURIComponent(loadedUrls[1]!)).toContain('data-action="copy-error"');
    expect(decodeURIComponent(loadedUrls[1]!)).toContain('Copied!');

    wcEmitter.emit('will-navigate', { preventDefault: () => {} }, `${BIND_FAILURE_PROMPT_ORIGIN}/copy-command`);
    await vi.waitFor(() => {
      expect(clipboardWrites).toEqual(['spawn EACCES', 'imcodes bind https://app.im.codes/bind/<api-key> host-1']);
      expect(loadedUrls).toHaveLength(3);
    });

    // Double retry navigation settles ONCE cleanly and cleans up listeners
    wcEmitter.emit('will-navigate', { preventDefault: () => {} }, `${BIND_FAILURE_PROMPT_ORIGIN}/retry`);
    wcEmitter.emit('will-navigate', { preventDefault: () => {} }, `${BIND_FAILURE_PROMPT_ORIGIN}/retry`);
    await expect(promptPromise).resolves.toBe('retry');
    expect(destroyed).toBe(true);
    expect(wcEmitter.listenerCount('will-navigate')).toBe(0);

    // 3) End-to-end Retry in BindCoordinator: single-flight re-entrancy guard + controlled node note + succeeds on retry
    const cookies = createFakeCookies({
      'https://app.im.codes': [
        { name: COOKIE_SESSION, value: 'jwt-retry' },
        { name: COOKIE_CSRF, value: 'csrf-retry' },
      ],
    });
    let cliAttempt = 0;
    let promptHtmlSeen = '';
    const coordRetry = new BindCoordinator({
      platform: 'win32',
      locale: 'en',
      imcodesHome,
      hostname: () => 'retry-box',
      getCurrentTrustedOrigin: () => 'https://app.im.codes',
      onDidNavigateTrustedOrigin: () => () => {},
      showMessageBox: async () => ({ response: 0 }),
      showNotification: () => {},
      readControlledNodeIdentity: () => ({
        version: 1,
        nodeId: 'node_local_123',
        serverUrl: 'https://other.im.codes',
      }),
      writeClipboardText: (txt) => {
        clipboardWrites.push(txt);
      },
      createPromptWindow: () => {
        const wEmitter = new EventEmitter();
        const wWc = Object.assign(new EventEmitter(), {
          setWindowOpenHandler: vi.fn(),
        });
        let isClosed = false;
        return {
          isDestroyed: () => isClosed,
          close: () => {
            isClosed = true;
            wEmitter.emit('closed');
          },
          on: (ev, fn) => wEmitter.on(ev, fn),
          loadURL: (u) => {
            promptHtmlSeen = decodeURIComponent(u);
            queueMicrotask(() => {
              // Concurrent cookie event while failure prompt is open must NOT start a second bind!
              void coordRetry.maybeBind('https://app.im.codes', cookies);
              wWc.emit('will-navigate', { preventDefault: () => {} }, `${BIND_FAILURE_PROMPT_ORIGIN}/retry`);
            });
          },
          webContents: wWc,
        };
      },
      probeSystemTmux: () => true,
      fetch: wrapLegacyMintFetch(async () =>
        new Response(JSON.stringify({ id: `k_${cliAttempt}`, apiKey: `deck_retry_${cliAttempt}` }), {
          status: 201,
        })),
      runCli: async () => {
        cliAttempt += 1;
        if (cliAttempt === 1) {
          return { status: 1, signal: null, timedOut: false, stdout: '', stderr: 'transient CLI err' };
        }
        return { status: 0, signal: null, timedOut: false, stdout: 'Bound', stderr: '' };
      },
    });

    const retryOutcome = await coordRetry.maybeBind('https://app.im.codes', cookies);
    expect(retryOutcome).toEqual({ status: 'bound' });
    expect(cliAttempt).toBe(2);
    expect(promptHtmlSeen).toContain('node_local_123');
    expect(promptHtmlSeen).toContain('https://other.im.codes');
    expect(promptHtmlSeen).toContain('~/.imcodes');

    // 4) Logout while prompt is open closes modal and cancels retry cleanly
    let logoutModalClosed = false;
    let logoutWc!: EventEmitter & { setWindowOpenHandler: ReturnType<typeof vi.fn> };
    const coordLogout = new BindCoordinator({
      platform: 'win32',
      imcodesHome,
      hostname: () => 'logout-box',
      getCurrentTrustedOrigin: () => 'https://app.im.codes',
      onDidNavigateTrustedOrigin: () => () => {},
      showMessageBox: async () => ({ response: 0 }),
      showNotification: () => {},
      createPromptWindow: () => {
        const wEmitter = new EventEmitter();
        logoutWc = Object.assign(new EventEmitter(), { setWindowOpenHandler: vi.fn() });
        return {
          isDestroyed: () => logoutModalClosed,
          close: () => {
            logoutModalClosed = true;
            wEmitter.emit('closed');
          },
          on: (ev, fn) => wEmitter.on(ev, fn),
          loadURL: () => {},
          webContents: logoutWc,
        };
      },
      probeSystemTmux: () => true,
      fetch: wrapLegacyMintFetch(async () =>
        new Response(JSON.stringify({ id: 'k_lo', apiKey: 'deck_lo' }), { status: 201 })),
      runCli: async () => ({ status: 1, signal: null, timedOut: false, stdout: '', stderr: 'fail' }),
    });
    const logoutPromise = coordLogout.maybeBind('https://app.im.codes', cookies);
    await vi.waitFor(() => {
      expect(logoutWc).toBeDefined();
    });
    coordLogout.clearAskedState('https://app.im.codes');
    const logoutOutcome = await logoutPromise;
    expect(logoutOutcome.status).toBe('failed');
    expect(logoutModalClosed).toBe(true);

    // 5) Fallback to showMessageBox (with controlled-node note) when createPromptWindow is omitted
    const shownBoxes: BindMessageBoxOptions[] = [];
    const coordFallback = new BindCoordinator({
      platform: 'win32',
      locale: 'zh-CN',
      imcodesHome,
      hostname: () => 'fallback-box',
      getCurrentTrustedOrigin: () => 'https://app.im.codes',
      onDidNavigateTrustedOrigin: () => () => {},
      showMessageBox: async (opts) => {
        shownBoxes.push(opts);
        return { response: 0 };
      },
      showNotification: () => {},
      readControlledNodeIdentity: () => ({
        version: 1,
        nodeId: 'node_same_99',
        serverUrl: 'https://app.im.codes',
      }),
      probeSystemTmux: () => true,
      fetch: wrapLegacyMintFetch(async () =>
        new Response(JSON.stringify({ id: 'k_fb', apiKey: 'deck_fb' }), { status: 201 })),
      runCli: async () => ({ status: 1, signal: null, timedOut: false, stdout: '', stderr: 'fallback err' }),
    });
    const fbOutcome = await coordFallback.maybeBind('https://app.im.codes', cookies);
    expect(fbOutcome.status).toBe('failed');
    expect(shownBoxes).toHaveLength(1);
    expect(shownBoxes[0]?.detail).toContain('fallback err');
    expect(shownBoxes[0]?.detail).toContain('node_same_99');
    expect(shownBoxes[0]?.detail).toContain('https://app.im.codes');
    expect(shownBoxes[0]?.detail).toContain('~/.imcodes');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('closes cleanly on native BrowserWindow closed without touching destroyed webContents, guards Copied! on clipboard errors, reuses un-launched key on Retry, and prevents post-logout/dispose modals or unhandled cookie errors', async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), 'imcodes-r2-counterexamples-'));
    try {
      const imcodesHome = path.join(tempDir, '.imcodes');
      const resourcesPath = path.join(tempDir, 'resources');
      mkdirSync(imcodesHome, { recursive: true });
      mkdirSync(resourcesPath, { recursive: true });
      writeFileSync(path.join(resourcesPath, 'imcodes.exe'), 'exe');

      // 1) Native BrowserWindow 'closed' destroys webContents BEFORE listener runs: must NOT throw "Object has been destroyed"
      {
        const winEmitter = new EventEmitter();
        const wcEmitter = Object.assign(new EventEmitter(), {
          setWindowOpenHandler: vi.fn(),
        });
        let destroyed = false;
        const promptWin: PromptWindowLike = {
          isDestroyed: () => {
            if (destroyed) throw new Error('Object has been destroyed');
            return false;
          },
          close: () => {
            if (destroyed) throw new Error('Object has been destroyed');
            destroyed = true;
            winEmitter.emit('closed');
          },
          on: (ev, fn) => winEmitter.on(ev, fn),
          loadURL: () => {},
          get webContents() {
            if (destroyed) throw new Error('Object has been destroyed');
            return wcEmitter;
          },
        };
        let registeredCancel: (() => void) | undefined;
        const p = openBindFailurePrompt(() => promptWin, {
          locale: 'en',
          severity: 'warning',
          title: 'Uncertain',
          message: 'Native close test',
          errorText: 'spawn EACCES',
          manualCommand: 'imcodes bind https://app.im.codes/bind/<api-key> box',
          onRegisterCancel: (cancel) => {
            registeredCancel = cancel;
            return () => {
              registeredCancel = undefined;
            };
          },
        });
        destroyed = true;
        expect(() => winEmitter.emit('closed')).not.toThrow();
        await expect(p).resolves.toBe('close');
        expect(registeredCancel).toBeUndefined();
      }

      // 2) Clipboard rejection & sync throw must NOT show Copied!; successful write DOES show Copied!
      {
        const winEmitter = new EventEmitter();
        const wcEmitter = Object.assign(new EventEmitter(), {
          setWindowOpenHandler: vi.fn(),
        });
        const loaded: string[] = [];
        let writeMode: 'reject' | 'throw' | 'ok' = 'reject';
        const p = openBindFailurePrompt(
          () => ({
            isDestroyed: () => false,
            close: () => winEmitter.emit('closed'),
            on: (ev, fn) => winEmitter.on(ev, fn),
            loadURL: (url) => {
              loaded.push(decodeURIComponent(url));
            },
            webContents: wcEmitter,
          }),
          {
            locale: 'en',
            severity: 'error',
            title: 'Failed',
            message: 'Copy test',
            errorText: 'err text',
            manualCommand: 'imcodes bind https://app.im.codes/bind/<api-key> box',
            writeClipboardText: () => {
              if (writeMode === 'reject') return Promise.reject(new Error('clipboard locked'));
              if (writeMode === 'throw') throw new Error('clipboard sync error');
            },
          },
        );
        wcEmitter.emit('will-navigate', { preventDefault: () => {} }, `${BIND_FAILURE_PROMPT_ORIGIN}/copy-error`);
        await new Promise((r) => setTimeout(r, 15));
        expect(loaded).toHaveLength(1);

        writeMode = 'throw';
        wcEmitter.emit('will-navigate', { preventDefault: () => {} }, `${BIND_FAILURE_PROMPT_ORIGIN}/copy-command`);
        await new Promise((r) => setTimeout(r, 15));
        expect(loaded).toHaveLength(1);

        writeMode = 'ok';
        wcEmitter.emit('will-navigate', { preventDefault: () => {} }, `${BIND_FAILURE_PROMPT_ORIGIN}/copy-command`);
        await vi.waitFor(() => {
          expect(loaded).toHaveLength(2);
        });
        expect(loaded[1]).toContain('Copied!');
        wcEmitter.emit('will-navigate', { preventDefault: () => {} }, `${BIND_FAILURE_PROMPT_ORIGIN}/close`);
        await expect(p).resolves.toBe('close');
      }

      // 3) Exhausted EACCES/EPERM pre-launch -> Retry reuses the single minted API key (1 mint, 0 revokes)
      {
        const cookies = createFakeCookies({
          'https://app.im.codes': [
            { name: COOKIE_SESSION, value: 'jwt-reuse' },
            { name: COOKIE_CSRF, value: 'csrf-reuse' },
          ],
        });
        const fetchCalls: Array<{ method: string; url: string }> = [];
        const spawnArgs: string[][] = [];
        let spawnAttempt = 0;
        const coordReuse = new BindCoordinator({
          platform: 'win32',
          imcodesHome,
          resourcesPath,
          hostname: () => 'win-reuse',
          getCurrentTrustedOrigin: () => 'https://app.im.codes',
          onDidNavigateTrustedOrigin: () => () => {},
          showMessageBox: async () => {
            throw new Error('showMessageBox should not run');
          },
          showNotification: () => {},
          createPromptWindow: () => {
            const wEmitter = new EventEmitter();
            const wWc = Object.assign(new EventEmitter(), { setWindowOpenHandler: vi.fn() });
            let closed = false;
            return {
              isDestroyed: () => closed,
              close: () => {
                closed = true;
                wEmitter.emit('closed');
              },
              on: (ev, fn) => wEmitter.on(ev, fn),
              loadURL: () => {
                queueMicrotask(() => {
                  wWc.emit('will-navigate', { preventDefault: () => {} }, `${BIND_FAILURE_PROMPT_ORIGIN}/retry`);
                });
              },
              webContents: wWc,
            };
          },
          probeSystemTmux: () => true,
          sleep: async () => {},
          spawnImpl: ((_cmd: string, args: readonly string[]) => {
            spawnAttempt += 1;
            spawnArgs.push([...args]);
            const child = Object.assign(new EventEmitter(), {
              stdout: new EventEmitter(),
              stderr: new EventEmitter(),
              kill: vi.fn(),
            });
            queueMicrotask(() => {
              if (spawnAttempt <= 4) {
                child.emit('error', Object.assign(new Error('spawn EACCES'), { code: 'EACCES' }));
              } else {
                child.emit('close', 0, null);
              }
            });
            return child as never;
          }) as never,
          fetch: wrapLegacyMintFetch(async (url: string, init?: RequestInit) => {
            const method = init?.method ?? 'GET';
            fetchCalls.push({ method, url });
            return new Response(JSON.stringify({ id: 'key_single_1', apiKey: 'deck_single_1' }), { status: 201 });
          }),
        });

        const reuseOutcome = await coordReuse.maybeBind('https://app.im.codes', cookies);
        expect(reuseOutcome).toEqual({ status: 'bound' });
        expect(fetchCalls).toEqual([
          { method: 'POST', url: 'https://app.im.codes/api/auth/user/me/keys' },
          { method: 'DELETE', url: 'https://app.im.codes/api/auth/user/me/keys/key_single_1' },
        ]);
        expect(spawnArgs).toHaveLength(5);
        expect(spawnArgs[0]?.[1]).toBe('https://app.im.codes/bind/deck_single_1');
        expect(spawnArgs[4]?.[1]).toBe('https://app.im.codes/bind/deck_single_1');
        expect(coordReuse.isInFlight('https://app.im.codes')).toBe(false);
      }

      // 4) Logout, origin switch, or dispose() while CLI is in-flight must prevent opening prompt OR fallback dialog
      for (const reason of ['logout', 'origin_switch', 'dispose'] as const) {
        const cookies = createFakeCookies({
          'https://app.im.codes': [
            { name: COOKIE_SESSION, value: 'jwt-race' },
            { name: COOKIE_CSRF, value: 'csrf-race' },
          ],
        });
        let resolveCli!: (res: CliRunResult) => void;
        let cliStarted!: () => void;
        const cliStartedPromise = new Promise<void>((r) => {
          cliStarted = r;
        });
        let trustedOrigin: string | null = 'https://app.im.codes';
        const promptSpy = vi.fn();
        const boxSpy = vi.fn(async () => ({ response: 0 }));

        const coordRace = new BindCoordinator({
          platform: 'win32',
          imcodesHome,
          hostname: () => 'race-box',
          getCurrentTrustedOrigin: () => trustedOrigin,
          onDidNavigateTrustedOrigin: () => () => {},
          showMessageBox: boxSpy,
          showNotification: () => {},
          createPromptWindow: (() => {
            promptSpy();
            throw new Error('promptSpy must not run');
          }) as PromptWindowFactory,
          probeSystemTmux: () => true,
          fetch: wrapLegacyMintFetch(async () =>
            new Response(JSON.stringify({ id: 'k_race', apiKey: 'deck_race' }), { status: 201 })),
          runCli: async () => {
            cliStarted();
            return await new Promise<CliRunResult>((resolve) => {
              resolveCli = resolve;
            });
          },
        });

        const p = coordRace.maybeBind('https://app.im.codes', cookies);
        await cliStartedPromise;

        if (reason === 'logout') {
          coordRace.clearAskedState('https://app.im.codes');
        } else if (reason === 'origin_switch') {
          trustedOrigin = 'https://other.im.codes';
        } else {
          coordRace.dispose();
        }

        resolveCli({
          status: null,
          signal: null,
          timedOut: false,
          stdout: '',
          stderr: '',
          error: Object.assign(new Error('spawn EACCES'), { code: 'EACCES' }),
        });

        const raceOutcome = await p;
        expect(raceOutcome.status).toBe('failed');
        expect(promptSpy).not.toHaveBeenCalled();
        expect(boxSpy).not.toHaveBeenCalled();
        expect(coordRace.isInFlight('https://app.im.codes')).toBe(false);
      }

      // 5) cookies.get rejection does NOT escape as unhandled rejection and cleans up single-flight state
      {
        const promptSpy = vi.fn();
        const throwingCookies: CookiesChangeEventLike = {
          on: () => {},
          get: async () => {
            throw new Error('cookie jar locked');
          },
        };
        const coordCookieErr = new BindCoordinator({
          platform: 'win32',
          imcodesHome,
          hostname: () => 'cookie-err-box',
          getCurrentTrustedOrigin: () => 'https://app.im.codes',
          onDidNavigateTrustedOrigin: () => () => {},
          showMessageBox: async () => ({ response: 0 }),
          showNotification: () => {},
          createPromptWindow: (() => {
            const wEmitter = new EventEmitter();
            const wWc = Object.assign(new EventEmitter(), { setWindowOpenHandler: vi.fn() });
            return {
              isDestroyed: () => false,
              close: () => wEmitter.emit('closed'),
              on: (ev, fn) => wEmitter.on(ev, fn),
              loadURL: (u) => {
                promptSpy(decodeURIComponent(u));
                queueMicrotask(() => {
                  wWc.emit('will-navigate', { preventDefault: () => {} }, `${BIND_FAILURE_PROMPT_ORIGIN}/close`);
                });
              },
              webContents: wWc,
            };
          }) as PromptWindowFactory,
        });

        const cookieOutcome = await coordCookieErr.maybeBind('https://app.im.codes', throwingCookies);
        expect(cookieOutcome.status).toBe('failed');
        expect(cookieOutcome.error?.message).toContain('cookie jar locked');
        expect(promptSpy).toHaveBeenCalledTimes(1);
        expect(coordCookieErr.isInFlight('https://app.im.codes')).toBe(false);
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('closes Round 2 P0 classes: reuses key on Replace EACCES, binds retry key/prompt to account across switch-account vs same-account cookie renewal, and aborts CLI launch across async pre-launch stages', async () => {
    const makeJwt = (sub: string, iat: number): string => {
      const b64 = (obj: unknown) =>
        Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
      return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub, type: 'account_session', iat })}.sig-${sub}-${iat}`;
    };

    const tempDir = mkdtempSync(path.join(os.tmpdir(), 'imcodes-r3-counterexamples-'));
    try {
      const resourcesPath = path.join(tempDir, 'resources');
      mkdirSync(resourcesPath, { recursive: true });
      writeFileSync(path.join(resourcesPath, 'imcodes.exe'), 'exe');

      // 1) Replace existing server.json + pre-launch EACCES -> Retry MUST reuse the single minted key
      {
        const home1 = path.join(tempDir, 'home-replace');
        mkdirSync(home1, { recursive: true });
        writeFileSync(
          path.join(home1, 'server.json'),
          JSON.stringify({
            serverId: 'srv_old',
            token: 'tok_old',
            workerUrl: 'https://old.im.codes',
            serverName: 'old-box',
            boundAt: Date.now() - 10_000,
          }),
        );
        const cookies = createFakeCookies({
          'https://app.im.codes': [
            { name: COOKIE_SESSION, value: makeJwt('user-replace', 1) },
            { name: COOKIE_CSRF, value: 'csrf-replace' },
          ],
        });
        const fetchCalls: Array<{ method: string; url: string }> = [];
        const spawnArgs: string[][] = [];
        let spawnAttempt = 0;
        let replacePrompts = 0;
        const coord = new BindCoordinator({
          platform: 'win32',
          imcodesHome: home1,
          resourcesPath,
          hostname: () => 'win-replace',
          getCurrentTrustedOrigin: () => 'https://app.im.codes',
          onDidNavigateTrustedOrigin: () => () => {},
          showMessageBox: async () => {
            replacePrompts += 1;
            return { response: 1 };
          },
          showNotification: () => {},
          createPromptWindow: () => {
            const wEmitter = new EventEmitter();
            const wWc = Object.assign(new EventEmitter(), { setWindowOpenHandler: vi.fn() });
            return {
              isDestroyed: () => false,
              close: () => wEmitter.emit('closed'),
              on: (ev, fn) => wEmitter.on(ev, fn),
              loadURL: () => {
                queueMicrotask(() => {
                  wWc.emit('will-navigate', { preventDefault: () => {} }, `${BIND_FAILURE_PROMPT_ORIGIN}/retry`);
                });
              },
              webContents: wWc,
            };
          },
          probeSystemTmux: () => true,
          sleep: async () => {},
          spawnImpl: ((_cmd: string, args: readonly string[]) => {
            spawnAttempt += 1;
            spawnArgs.push([...args]);
            const child = Object.assign(new EventEmitter(), {
              stdout: new EventEmitter(),
              stderr: new EventEmitter(),
              kill: vi.fn(),
            });
            queueMicrotask(() => {
              if (spawnAttempt <= 4) {
                child.emit('error', Object.assign(new Error('spawn EACCES'), { code: 'EACCES' }));
              } else {
                child.emit('close', 0, null);
              }
            });
            return child as never;
          }) as never,
          fetch: wrapLegacyMintFetch(async (url: string, init?: RequestInit) => {
            fetchCalls.push({ method: init?.method ?? 'GET', url });
            return new Response(JSON.stringify({ id: 'key_replace_1', apiKey: 'deck_replace_1' }), { status: 201 });
          }),
        });

        const res = await coord.maybeBind('https://app.im.codes', cookies);
        expect(res).toEqual({ status: 'bound' });
        expect(replacePrompts).toBe(1);
        expect(fetchCalls).toEqual([
          { method: 'POST', url: 'https://app.im.codes/api/auth/user/me/keys' },
          { method: 'DELETE', url: 'https://app.im.codes/api/auth/user/me/keys/key_replace_1' },
        ]);
        expect(spawnArgs).toHaveLength(5);
        expect(spawnArgs[4]?.[1]).toBe('https://app.im.codes/bind/deck_replace_1');
      }

      // 2a) Normal same-account sliding Set-Cookie renewal while failure prompt is open keeps prompt & reuses key
      {
        const home2a = path.join(tempDir, 'home-renewal');
        mkdirSync(home2a, { recursive: true });
        const jwt1 = makeJwt('user-same', 100);
        const jwt2 = makeJwt('user-same', 200);
        const cookies = createFakeCookies({
          'https://app.im.codes': [
            { name: COOKIE_SESSION, value: jwt1 },
            { name: COOKIE_CSRF, value: 'csrf-same-1' },
          ],
        });
        const fetchCalls: Array<{ method: string; url: string; cookie: string }> = [];
        const spawnArgs: string[][] = [];
        let spawnAttempt = 0;
        let promptWc: (EventEmitter & { setWindowOpenHandler: ReturnType<typeof vi.fn> }) | null = null;
        let promptClosedPrematurely = false;
        let promptOpened!: () => void;
        const promptOpenedPromise = new Promise<void>((r) => {
          promptOpened = r;
        });

        const coord = new BindCoordinator({
          platform: 'win32',
          imcodesHome: home2a,
          resourcesPath,
          hostname: () => 'win-renewal',
          getCurrentTrustedOrigin: () => 'https://app.im.codes',
          onDidNavigateTrustedOrigin: () => () => {},
          showMessageBox: async () => {
            throw new Error('showMessageBox must not run');
          },
          showNotification: () => {},
          createPromptWindow: () => {
            const wEmitter = new EventEmitter();
            const wWc = Object.assign(new EventEmitter(), { setWindowOpenHandler: vi.fn() });
            promptWc = wWc;
            let closed = false;
            return {
              isDestroyed: () => closed,
              close: () => {
                closed = true;
                wEmitter.emit('closed');
              },
              on: (ev, fn) => wEmitter.on(ev, (evArg) => {
                if (ev === 'closed' && !retryingClicked) promptClosedPrematurely = true;
                fn(evArg);
              }),
              loadURL: () => {
                promptOpened();
              },
              webContents: wWc,
            };
          },
          probeSystemTmux: () => true,
          sleep: async () => {},
          spawnImpl: ((_cmd: string, args: readonly string[]) => {
            spawnAttempt += 1;
            spawnArgs.push([...args]);
            const child = Object.assign(new EventEmitter(), {
              stdout: new EventEmitter(),
              stderr: new EventEmitter(),
              kill: vi.fn(),
            });
            queueMicrotask(() => {
              if (spawnAttempt <= 4) {
                child.emit('error', Object.assign(new Error('spawn EACCES'), { code: 'EACCES' }));
              } else {
                child.emit('close', 0, null);
              }
            });
            return child as never;
          }) as never,
          fetch: wrapLegacyMintFetch(async (url: string, init?: RequestInit) => {
            const headers = (init?.headers ?? {}) as Record<string, string>;
            fetchCalls.push({
              method: init?.method ?? 'GET',
              url,
              cookie: headers.cookie ?? '',
            });
            return new Response(JSON.stringify({ id: 'key_same_1', apiKey: 'deck_same_1' }), { status: 201 });
          }),
        });
        coord.attachCookies(cookies);

        let retryingClicked = false;
        const pending = coord.maybeBind('https://app.im.codes', cookies);
        await promptOpenedPromise;

        // Sliding renewal for same user-same while prompt is open
        cookies.emitChanged({ name: COOKIE_SESSION, domain: 'app.im.codes', path: '/' }, true, 'overwrite');
        cookies.setCookies('https://app.im.codes', [
          { name: COOKIE_SESSION, value: jwt2 },
          { name: COOKIE_CSRF, value: 'csrf-same-2' },
        ]);
        cookies.emitChanged({ name: COOKIE_SESSION, domain: 'app.im.codes', path: '/' }, false, 'explicit');
        await new Promise((r) => setTimeout(r, 20));
        expect(promptClosedPrematurely).toBe(false);

        retryingClicked = true;
        promptWc!.emit('will-navigate', { preventDefault: () => {} }, `${BIND_FAILURE_PROMPT_ORIGIN}/retry`);

        expect(await pending).toEqual({ status: 'bound' });
        expect(fetchCalls).toHaveLength(2);
        expect(fetchCalls[1]?.method).toBe('DELETE');
        expect(spawnArgs).toHaveLength(5);
        expect(spawnArgs[4]?.[1]).toBe('https://app.im.codes/bind/deck_same_1');
      }

      // 2b) Same-origin /switch-account during open failure prompt closes old prompt and restarts fresh flow for new account
      {
        const home2b = path.join(tempDir, 'home-switch-event');
        mkdirSync(home2b, { recursive: true });
        writeFileSync(
          path.join(home2b, 'server.json'),
          JSON.stringify({
            serverId: 'srv_other',
            token: 'tok_other',
            workerUrl: 'https://other.im.codes',
            serverName: 'other-box',
            boundAt: Date.now() - 10_000,
          }),
        );
        const jwtA = makeJwt('user-a', 100);
        const jwtB = makeJwt('user-b', 200);
        const cookies = createFakeCookies({
          'https://app.im.codes': [
            { name: COOKIE_SESSION, value: jwtA },
            { name: COOKIE_CSRF, value: 'csrf-a' },
          ],
        });
        const mintedByCookie: string[] = [];
        const spawnArgs: string[][] = [];
        let spawnAttempt = 0;
        let replaceDialogCount = 0;
        let prompt1Closed = false;
        let prompt1Opened!: () => void;
        const prompt1OpenedPromise = new Promise<void>((r) => {
          prompt1Opened = r;
        });

        const coord = new BindCoordinator({
          platform: 'win32',
          imcodesHome: home2b,
          resourcesPath,
          hostname: () => 'win-switch',
          getCurrentTrustedOrigin: () => 'https://app.im.codes',
          onDidNavigateTrustedOrigin: () => () => {},
          showMessageBox: async () => {
            replaceDialogCount += 1;
            return { response: 1 };
          },
          showNotification: () => {},
          createPromptWindow: () => {
            const wEmitter = new EventEmitter();
            const wWc = Object.assign(new EventEmitter(), { setWindowOpenHandler: vi.fn() });
            return {
              isDestroyed: () => prompt1Closed,
              close: () => {
                prompt1Closed = true;
                wEmitter.emit('closed');
              },
              on: (ev, fn) => wEmitter.on(ev, fn),
              loadURL: () => {
                prompt1Opened();
              },
              webContents: wWc,
            };
          },
          probeSystemTmux: () => true,
          sleep: async () => {},
          spawnImpl: ((_cmd: string, args: readonly string[]) => {
            spawnAttempt += 1;
            spawnArgs.push([...args]);
            const child = Object.assign(new EventEmitter(), {
              stdout: new EventEmitter(),
              stderr: new EventEmitter(),
              kill: vi.fn(),
            });
            queueMicrotask(() => {
              if (spawnAttempt <= 4) {
                child.emit('error', Object.assign(new Error('spawn EACCES'), { code: 'EACCES' }));
              } else {
                child.emit('close', 0, null);
              }
            });
            return child as never;
          }) as never,
          fetch: wrapLegacyMintFetch(async (_url: string, init?: RequestInit) => {
            if ((init?.method ?? 'GET').toUpperCase() === 'DELETE') {
              return new Response(null, { status: 204 });
            }
            const headers = (init?.headers ?? {}) as Record<string, string>;
            const cookie = headers.cookie ?? '';
            mintedByCookie.push(cookie);
            const idx = mintedByCookie.length;
            return new Response(
              JSON.stringify({ id: `key_${idx}`, apiKey: `deck_acct_${idx}` }),
              { status: 201 },
            );
          }),
        });
        coord.attachCookies(cookies);

        cookies.emitChanged({ name: COOKIE_SESSION, domain: 'app.im.codes', path: '/' }, false);
        await prompt1OpenedPromise;

        // /switch-account overwrites COOKIE_SESSION & COOKIE_CSRF with user-b
        cookies.emitChanged({ name: COOKIE_SESSION, domain: 'app.im.codes', path: '/' }, true, 'overwrite');
        cookies.setCookies('https://app.im.codes', [
          { name: COOKIE_SESSION, value: jwtB },
          { name: COOKIE_CSRF, value: 'csrf-b' },
        ]);
        cookies.emitChanged({ name: COOKIE_SESSION, domain: 'app.im.codes', path: '/' }, false, 'explicit');

        await vi.waitFor(() => {
          expect(prompt1Closed).toBe(true);
          expect(spawnArgs).toHaveLength(5);
        });
        await vi.waitFor(() => {
          expect(coord.isInFlight('https://app.im.codes')).toBe(false);
        });
        expect(replaceDialogCount).toBe(2); // user-b re-asked cleanly (Account A's Replace did not leak)
        expect(mintedByCookie).toEqual([
          `rcc_session=${jwtA}; rcc_csrf=csrf-a`,
          `rcc_session=${jwtB}; rcc_csrf=csrf-b`,
        ]);
        expect(spawnArgs[0]?.[1]).toBe('https://app.im.codes/bind/deck_acct_1');
        expect(spawnArgs[4]?.[1]).toBe('https://app.im.codes/bind/deck_acct_2');
      }

      // 2c) Silent account switch OR unconfirmed opaque cookie change before Retry must NOT reuse previous key or confirmedReplace
      for (const variant of ['jwt_switch', 'opaque_unconfirmed'] as const) {
        const home2c = path.join(tempDir, `home-silent-${variant}`);
        mkdirSync(home2c, { recursive: true });
        writeFileSync(
          path.join(home2c, 'server.json'),
          JSON.stringify({
            serverId: 'srv_old',
            token: 'tok_old',
            workerUrl: 'https://old.im.codes',
            serverName: 'old-box',
            boundAt: Date.now() - 10_000,
          }),
        );
        const sess1 = variant === 'jwt_switch' ? makeJwt('acct-1', 1) : 'opaque-token-1';
        const sess2 = variant === 'jwt_switch' ? makeJwt('acct-2', 2) : 'opaque-token-2';
        const cookies = createFakeCookies({
          'https://app.im.codes': [
            { name: COOKIE_SESSION, value: sess1 },
            { name: COOKIE_CSRF, value: 'csrf-1' },
          ],
        });
        const mintedFor: string[] = [];
        const spawnArgs: string[][] = [];
        let spawnAttempt = 0;
        let replaceDialogCount = 0;
        let promptWc: (EventEmitter & { setWindowOpenHandler: ReturnType<typeof vi.fn> }) | null = null;
        let promptOpened!: () => void;
        const promptOpenedPromise = new Promise<void>((r) => {
          promptOpened = r;
        });

        const coord = new BindCoordinator({
          platform: 'win32',
          imcodesHome: home2c,
          resourcesPath,
          hostname: () => 'win-silent',
          getCurrentTrustedOrigin: () => 'https://app.im.codes',
          onDidNavigateTrustedOrigin: () => () => {},
          showMessageBox: async () => {
            replaceDialogCount += 1;
            return { response: 1 };
          },
          showNotification: () => {},
          createPromptWindow: () => {
            const wEmitter = new EventEmitter();
            const wWc = Object.assign(new EventEmitter(), { setWindowOpenHandler: vi.fn() });
            promptWc = wWc;
            return {
              isDestroyed: () => false,
              close: () => wEmitter.emit('closed'),
              on: (ev, fn) => wEmitter.on(ev, fn),
              loadURL: () => {
                promptOpened();
              },
              webContents: wWc,
            };
          },
          probeSystemTmux: () => true,
          sleep: async () => {},
          spawnImpl: ((_cmd: string, args: readonly string[]) => {
            spawnAttempt += 1;
            spawnArgs.push([...args]);
            const child = Object.assign(new EventEmitter(), {
              stdout: new EventEmitter(),
              stderr: new EventEmitter(),
              kill: vi.fn(),
            });
            queueMicrotask(() => {
              if (spawnAttempt <= 4) {
                child.emit('error', Object.assign(new Error('spawn EACCES'), { code: 'EACCES' }));
              } else {
                child.emit('close', 0, null);
              }
            });
            return child as never;
          }) as never,
          fetch: wrapLegacyMintFetch(async (_url: string, init?: RequestInit) => {
            if ((init?.method ?? 'GET').toUpperCase() === 'DELETE') {
              return new Response(null, { status: 204 });
            }
            const headers = (init?.headers ?? {}) as Record<string, string>;
            mintedFor.push(headers.cookie ?? '');
            const idx = mintedFor.length;
            return new Response(
              JSON.stringify({ id: `ks_${idx}`, apiKey: `deck_s_${idx}` }),
              { status: 201 },
            );
          }),
        });

        const pending = coord.maybeBind('https://app.im.codes', cookies);
        await promptOpenedPromise;

        cookies.setCookies('https://app.im.codes', [
          { name: COOKIE_SESSION, value: sess2 },
          { name: COOKIE_CSRF, value: 'csrf-2' },
        ]);
        promptWc!.emit('will-navigate', { preventDefault: () => {} }, `${BIND_FAILURE_PROMPT_ORIGIN}/retry`);

        expect(await pending).toEqual({ status: 'bound' });
        expect(replaceDialogCount).toBe(2);
        expect(mintedFor).toEqual([
          `rcc_session=${sess1}; rcc_csrf=csrf-1`,
          `rcc_session=${sess2}; rcc_csrf=csrf-2`,
        ]);
        expect(spawnArgs[4]?.[1]).toBe('https://app.im.codes/bind/deck_s_2');
      }

      // 3a) Logout / origin_switch / dispose during async ensureBundledTmuxEnv prevents minting AND CLI launch
      for (const reason of ['logout', 'origin_switch', 'dispose'] as const) {
        const home3a = path.join(tempDir, `home-tmux-${reason}`);
        mkdirSync(home3a, { recursive: true });
        const cookies = createFakeCookies({
          'https://app.im.codes': [
            { name: COOKIE_SESSION, value: 'jwt-tmux-race' },
            { name: COOKIE_CSRF, value: 'csrf-tmux-race' },
          ],
        });
        let trustedOrigin: string | null = 'https://app.im.codes';
        let resolveTmux!: (ok: boolean) => void;
        let tmuxStarted!: () => void;
        const tmuxStartedPromise = new Promise<void>((r) => {
          tmuxStarted = r;
        });
        const fetchSpy = vi.fn();
        const spawnSpy = vi.fn();
        const boxSpy = vi.fn(async () => ({ response: 0 }));
        const promptSpy = vi.fn();

        const coord = new BindCoordinator({
          platform: 'win32',
          imcodesHome: home3a,
          resourcesPath,
          hostname: () => 'tmux-race-box',
          getCurrentTrustedOrigin: () => trustedOrigin,
          onDidNavigateTrustedOrigin: () => () => {},
          showMessageBox: boxSpy,
          showNotification: () => {},
          createPromptWindow: (() => {
            promptSpy();
            throw new Error('promptSpy must not run');
          }) as PromptWindowFactory,
          probeSystemTmux: async () => {
            tmuxStarted();
            return await new Promise<boolean>((r) => {
              resolveTmux = r;
            });
          },
          fetch: wrapLegacyMintFetch(fetchSpy),
          spawnImpl: spawnSpy as never,
        });

        const pending = coord.maybeBind('https://app.im.codes', cookies);
        await tmuxStartedPromise;

        if (reason === 'logout') {
          coord.clearAskedState('https://app.im.codes');
        } else if (reason === 'origin_switch') {
          trustedOrigin = 'https://other.im.codes';
        } else {
          coord.dispose();
        }
        resolveTmux(true);

        const out = await pending;
        expect(out.status).toBe('failed');
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(spawnSpy).not.toHaveBeenCalled();
        expect(promptSpy).not.toHaveBeenCalled();
        expect(boxSpy).not.toHaveBeenCalled();
        expect(coord.isInFlight('https://app.im.codes')).toBe(false);
      }

      // 3b) Logout / origin_switch / dispose while mintBindKey is in-flight prevents CLI launch and modals
      for (const reason of ['logout', 'origin_switch', 'dispose'] as const) {
        const home3b = path.join(tempDir, `home-mint-${reason}`);
        mkdirSync(home3b, { recursive: true });
        const cookies = createFakeCookies({
          'https://app.im.codes': [
            { name: COOKIE_SESSION, value: 'jwt-mint-race' },
            { name: COOKIE_CSRF, value: 'csrf-mint-race' },
          ],
        });
        let trustedOrigin: string | null = 'https://app.im.codes';
        let resolveMint!: (res: Response) => void;
        let mintStarted!: () => void;
        const mintStartedPromise = new Promise<void>((r) => {
          mintStarted = r;
        });
        const fetchCalls: Array<{ method: string; url: string }> = [];
        const spawnSpy = vi.fn();
        const boxSpy = vi.fn(async () => ({ response: 0 }));
        const promptSpy = vi.fn();

        const coord = new BindCoordinator({
          platform: 'win32',
          imcodesHome: home3b,
          resourcesPath,
          hostname: () => 'mint-race-box',
          getCurrentTrustedOrigin: () => trustedOrigin,
          onDidNavigateTrustedOrigin: () => () => {},
          showMessageBox: boxSpy,
          showNotification: () => {},
          createPromptWindow: (() => {
            promptSpy();
            throw new Error('promptSpy must not run');
          }) as PromptWindowFactory,
          probeSystemTmux: () => true,
          spawnImpl: spawnSpy as never,
          fetch: wrapLegacyMintFetch(async (url: string, init?: RequestInit) => {
            const method = init?.method ?? 'GET';
            fetchCalls.push({ method, url });
            if (method === 'POST') {
              mintStarted();
              return await new Promise<Response>((r) => {
                resolveMint = r;
              });
            }
            return new Response('{}', { status: 200 });
          }),
        });

        const pending = coord.maybeBind('https://app.im.codes', cookies);
        await mintStartedPromise;

        if (reason === 'logout') {
          coord.clearAskedState('https://app.im.codes');
        } else if (reason === 'origin_switch') {
          trustedOrigin = 'https://other.im.codes';
        } else {
          coord.dispose();
        }
        resolveMint(new Response(JSON.stringify({ id: 'k_mint_abort', apiKey: 'deck_mint_abort' }), { status: 201 }));

        const out = await pending;
        expect(out.status).toBe('failed');
        expect(spawnSpy).not.toHaveBeenCalled();
        expect(promptSpy).not.toHaveBeenCalled();
        expect(boxSpy).not.toHaveBeenCalled();
        expect(coord.isInFlight('https://app.im.codes')).toBe(false);
        expect(fetchCalls).toEqual([
          { method: 'POST', url: 'https://app.im.codes/api/auth/user/me/keys' },
          { method: 'DELETE', url: 'https://app.im.codes/api/auth/user/me/keys/k_mint_abort' },
        ]);
      }

      // 3c) Origin switch during EACCES retry backoff sleep stops subsequent spawn retries
      {
        const home3c = path.join(tempDir, 'home-sleep-abort');
        mkdirSync(home3c, { recursive: true });
        const cookies = createFakeCookies({
          'https://app.im.codes': [
            { name: COOKIE_SESSION, value: 'jwt-sleep-abort' },
            { name: COOKIE_CSRF, value: 'csrf-sleep-abort' },
          ],
        });
        let trustedOrigin: string | null = 'https://app.im.codes';
        let sleepStarted!: () => void;
        let resolveSleep!: () => void;
        const sleepStartedPromise = new Promise<void>((r) => {
          sleepStarted = r;
        });
        let spawnCount = 0;

        const coord = new BindCoordinator({
          platform: 'win32',
          imcodesHome: home3c,
          resourcesPath,
          hostname: () => 'sleep-abort-box',
          getCurrentTrustedOrigin: () => trustedOrigin,
          onDidNavigateTrustedOrigin: () => () => {},
          showMessageBox: async () => {
            throw new Error('showMessageBox must not run');
          },
          showNotification: () => {},
          createPromptWindow: (() => {
            throw new Error('createPromptWindow must not run');
          }) as PromptWindowFactory,
          probeSystemTmux: () => true,
          sleep: async () => {
            sleepStarted();
            await new Promise<void>((r) => {
              resolveSleep = r;
            });
          },
          spawnImpl: (() => {
            spawnCount += 1;
            const child = Object.assign(new EventEmitter(), {
              stdout: new EventEmitter(),
              stderr: new EventEmitter(),
              kill: vi.fn(),
            });
            queueMicrotask(() => {
              child.emit('error', Object.assign(new Error('spawn EACCES'), { code: 'EACCES' }));
            });
            return child as never;
          }) as never,
          fetch: wrapLegacyMintFetch(async () =>
            new Response(JSON.stringify({ id: 'k_sleep', apiKey: 'deck_sleep' }), { status: 201 })),
        });

        const pending = coord.maybeBind('https://app.im.codes', cookies);
        await sleepStartedPromise;
        trustedOrigin = 'https://other.im.codes';
        resolveSleep();

        const out = await pending;
        expect(out.status).toBe('failed');
        expect(spawnCount).toBe(1);
        expect(coord.isInFlight('https://app.im.codes')).toBe(false);
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('closes Round 3 P0 classes: refuses post-spawn/unknown-launch retry & key reuse, gates launch on pending cookie verification (including backoff retry & failure), and revokes minted key once on post-logout deterministic exit without UI', async () => {
    const makeJwt = (sub: string, iat: number): string => {
      const b64 = (obj: unknown) =>
        Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
      return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub, type: 'account_session', iat })}.sig-${sub}-${iat}`;
    };

    const tempDir = mkdtempSync(path.join(os.tmpdir(), 'imcodes-r4-counterexamples-'));
    try {
      const resourcesPath = path.join(tempDir, 'resources');
      mkdirSync(resourcesPath, { recursive: true });
      writeFileSync(path.join(resourcesPath, 'imcodes.exe'), 'exe');

      // 1a) Child with PID + 'spawn' event that subsequently emits EACCES must NOT retry or reuse key on Retry
      {
        let directSpawnCalls = 0;
        const postSpawnDirect = await defaultRunCli('imcodes', ['bind'], {
          env: {},
          timeoutMs: 5000,
          platform: 'win32',
          sleep: async () => {
            throw new Error('must not sleep/retry after child already spawned');
          },
          spawnImpl: (() => {
            directSpawnCalls += 1;
            const child = Object.assign(new EventEmitter(), {
              pid: 4242,
              stdout: new EventEmitter(),
              stderr: new EventEmitter(),
              kill: vi.fn(),
            });
            queueMicrotask(() => {
              child.emit('spawn');
              child.emit('error', Object.assign(new Error('post-spawn EACCES'), { code: 'EACCES' }));
            });
            return child as never;
          }) as never,
        });
        expect(directSpawnCalls).toBe(1);
        expect(postSpawnDirect.spawned).toBe(true);

        const home1a = path.join(tempDir, 'home-post-spawn');
        mkdirSync(home1a, { recursive: true });
        const cookies = createFakeCookies({
          'https://app.im.codes': [
            { name: COOKIE_SESSION, value: makeJwt('user-post-spawn', 1) },
            { name: COOKIE_CSRF, value: 'csrf-post-spawn' },
          ],
        });
        const fetchCalls: Array<{ method: string; url: string }> = [];
        let coordSpawns = 0;
        let promptAttempts = 0;
        const coord = new BindCoordinator({
          platform: 'win32',
          imcodesHome: home1a,
          resourcesPath,
          hostname: () => 'win-post-spawn',
          getCurrentTrustedOrigin: () => 'https://app.im.codes',
          onDidNavigateTrustedOrigin: () => () => {},
          showMessageBox: async () => {
            throw new Error('showMessageBox must not run');
          },
          showNotification: () => {},
          createPromptWindow: () => {
            promptAttempts += 1;
            const wEmitter = new EventEmitter();
            const wWc = Object.assign(new EventEmitter(), { setWindowOpenHandler: vi.fn() });
            return {
              isDestroyed: () => false,
              close: () => wEmitter.emit('closed'),
              on: (ev, fn) => wEmitter.on(ev, fn),
              loadURL: () => {
                queueMicrotask(() => {
                  const action = promptAttempts === 1 ? 'retry' : 'close';
                  wWc.emit('will-navigate', { preventDefault: () => {} }, `${BIND_FAILURE_PROMPT_ORIGIN}/${action}`);
                });
              },
              webContents: wWc,
            };
          },
          probeSystemTmux: () => true,
          sleep: async () => {
            throw new Error('must not auto-retry spawned child');
          },
          spawnImpl: (() => {
            coordSpawns += 1;
            const child = Object.assign(new EventEmitter(), {
              pid: 5000 + coordSpawns,
              stdout: new EventEmitter(),
              stderr: new EventEmitter(),
              kill: vi.fn(),
            });
            queueMicrotask(() => {
              child.emit('spawn');
              child.emit('error', Object.assign(new Error('post-spawn EACCES'), { code: 'EACCES' }));
            });
            return child as never;
          }) as never,
          fetch: wrapLegacyMintFetch(async (url: string, init?: RequestInit) => {
            fetchCalls.push({ method: init?.method ?? 'GET', url });
            const idx = fetchCalls.length;
            return new Response(JSON.stringify({ id: `k_ps_${idx}`, apiKey: `deck_ps_${idx}` }), { status: 201 });
          }),
        });

        const out = await coord.maybeBind('https://app.im.codes', cookies);
        expect(out.status).toBe('failed');
        expect(coordSpawns).toBe(2); // 1 on initial + 1 on manual Retry, ZERO auto-retries
        expect(fetchCalls).toHaveLength(2); // MUST mint a fresh key on Retry when spawn status wasn't confirmed un-launched
      }

      // 1b) Injected runCli with unknown launch status (`spawned: undefined`) must NOT reuse key on Retry
      {
        const home1b = path.join(tempDir, 'home-unknown-spawn');
        mkdirSync(home1b, { recursive: true });
        const cookies = createFakeCookies({
          'https://app.im.codes': [
            { name: COOKIE_SESSION, value: makeJwt('user-unknown', 1) },
            { name: COOKIE_CSRF, value: 'csrf-unknown' },
          ],
        });
        const fetchCalls: Array<{ method: string; url: string }> = [];
        const cliKeys: string[] = [];
        let runIdx = 0;
        const coord = new BindCoordinator({
          platform: 'win32',
          imcodesHome: home1b,
          hostname: () => 'win-unknown',
          getCurrentTrustedOrigin: () => 'https://app.im.codes',
          onDidNavigateTrustedOrigin: () => () => {},
          showMessageBox: async () => {
            throw new Error('showMessageBox must not run');
          },
          showNotification: () => {},
          createPromptWindow: () => {
            const wEmitter = new EventEmitter();
            const wWc = Object.assign(new EventEmitter(), { setWindowOpenHandler: vi.fn() });
            return {
              isDestroyed: () => false,
              close: () => wEmitter.emit('closed'),
              on: (ev, fn) => wEmitter.on(ev, fn),
              loadURL: () => {
                queueMicrotask(() => {
                  wWc.emit('will-navigate', { preventDefault: () => {} }, `${BIND_FAILURE_PROMPT_ORIGIN}/retry`);
                });
              },
              webContents: wWc,
            };
          },
          probeSystemTmux: () => true,
          runCli: async (_cmd, args) => {
            runIdx += 1;
            cliKeys.push(args[1]!);
            if (runIdx === 1) {
              return {
                status: null,
                signal: null,
                timedOut: false,
                stdout: '',
                stderr: '',
                error: Object.assign(new Error('unknown spawn result'), { code: 'EACCES' }),
              };
            }
            return { status: 0, signal: null, timedOut: false, stdout: 'Bound', stderr: '' };
          },
          fetch: wrapLegacyMintFetch(async (url: string, init?: RequestInit) => {
            fetchCalls.push({ method: init?.method ?? 'GET', url });
            const idx = fetchCalls.length;
            return new Response(JSON.stringify({ id: `k_unk_${idx}`, apiKey: `deck_unk_${idx}` }), { status: 201 });
          }),
        });

        const out = await coord.maybeBind('https://app.im.codes', cookies);
        expect(out).toEqual({ status: 'bound' });
        expect(fetchCalls).toEqual([
          { method: 'POST', url: 'https://app.im.codes/api/auth/user/me/keys' },
          { method: 'DELETE', url: 'https://app.im.codes/api/auth/user/me/keys/k_unk_1' },
          { method: 'POST', url: 'https://app.im.codes/api/auth/user/me/keys' },
          { method: 'DELETE', url: 'https://app.im.codes/api/auth/user/me/keys/k_unk_3' },
        ]);
        expect(cliKeys).toEqual([
          'https://app.im.codes/bind/deck_unk_1',
          'https://app.im.codes/bind/deck_unk_3',
        ]);
      }

      // 2a) Pending event-triggered cookie verification during Retry tmux prep blocks old-key launch until resolved;
      // resolves to switched account -> aborts old key & restarts for new account;
      // resolves to same-account renewal -> allows Retry with reused key
      for (const nextSub of ['user-b', 'user-a'] as const) {
        const home2a = path.join(tempDir, `home-gate-tmux-${nextSub}`);
        mkdirSync(home2a, { recursive: true });
        const jwtA1 = makeJwt('user-a', 100);
        const jwtNext = makeJwt(nextSub, 200);
        let currentSessionValue = jwtA1;
        let currentCsrfValue = 'csrf-a1';
        let holdEventSessionGet = false;
        let releaseEventSessionGet: ((list: CookieLike[]) => void) | null = null;
        let eventSessionGetStarted!: () => void;
        const eventSessionGetStartedPromise = new Promise<void>((r) => {
          eventSessionGetStarted = r;
        });

        const emitter = new EventEmitter();
        const gatedCookies: CookiesChangeEventLike & {
          emitChanged: (c: CookieLike, removed: boolean, cause?: unknown) => void;
        } = {
          on: (ev, l) => emitter.on(ev, l),
          emitChanged: (c, removed, cause = 'explicit') => emitter.emit('changed', {}, c, cause, removed),
          get: async (filter) => {
            if (filter.name === COOKIE_CSRF) {
              return [{ name: COOKIE_CSRF, value: currentCsrfValue }];
            }
            if (holdEventSessionGet) {
              holdEventSessionGet = false;
              eventSessionGetStarted();
              return await new Promise<CookieLike[]>((resolve) => {
                releaseEventSessionGet = resolve;
              });
            }
            return [{ name: COOKIE_SESSION, value: currentSessionValue }];
          },
        };

        let tmuxCalls = 0;
        let releaseSecondTmux!: (ok: boolean) => void;
        let secondTmuxStarted!: () => void;
        const secondTmuxStartedPromise = new Promise<void>((r) => {
          secondTmuxStarted = r;
        });
        let spawnAttempt = 0;
        const spawnArgs: string[][] = [];
        const mintedCookies: string[] = [];
        let promptWc: (EventEmitter & { setWindowOpenHandler: ReturnType<typeof vi.fn> }) | null = null;
        let promptOpened!: () => void;
        const promptOpenedPromise = new Promise<void>((r) => {
          promptOpened = r;
        });

        const coord = new BindCoordinator({
          platform: 'win32',
          imcodesHome: home2a,
          resourcesPath,
          hostname: () => `win-gate-${nextSub}`,
          getCurrentTrustedOrigin: () => 'https://app.im.codes',
          onDidNavigateTrustedOrigin: () => () => {},
          showMessageBox: async () => {
            throw new Error('showMessageBox must not run');
          },
          showNotification: () => {},
          createPromptWindow: () => {
            const wEmitter = new EventEmitter();
            const wWc = Object.assign(new EventEmitter(), { setWindowOpenHandler: vi.fn() });
            promptWc = wWc;
            return {
              isDestroyed: () => false,
              close: () => wEmitter.emit('closed'),
              on: (ev, fn) => wEmitter.on(ev, fn),
              loadURL: () => {
                promptOpened();
              },
              webContents: wWc,
            };
          },
          probeSystemTmux: async () => {
            tmuxCalls += 1;
            if (tmuxCalls === 2) {
              secondTmuxStarted();
              return await new Promise<boolean>((r) => {
                releaseSecondTmux = r;
              });
            }
            return true;
          },
          sleep: async () => {},
          spawnImpl: ((_cmd: string, args: readonly string[]) => {
            spawnAttempt += 1;
            spawnArgs.push([...args]);
            const child = Object.assign(new EventEmitter(), {
              stdout: new EventEmitter(),
              stderr: new EventEmitter(),
              kill: vi.fn(),
            });
            queueMicrotask(() => {
              if (spawnAttempt <= 4) {
                child.emit('error', Object.assign(new Error('spawn EACCES'), { code: 'EACCES' }));
              } else {
                child.emit('close', 0, null);
              }
            });
            return child as never;
          }) as never,
          fetch: wrapLegacyMintFetch(async (_url: string, init?: RequestInit) => {
            if ((init?.method ?? 'GET').toUpperCase() === 'DELETE') {
              return new Response(null, { status: 204 });
            }
            const headers = (init?.headers ?? {}) as Record<string, string>;
            mintedCookies.push(headers.cookie ?? '');
            const idx = mintedCookies.length;
            return new Response(
              JSON.stringify({ id: `k_g_${idx}`, apiKey: `deck_g_${idx}` }),
              { status: 201 },
            );
          }),
        });
        coord.attachCookies(gatedCookies);

        const initialPromise = coord.maybeBind('https://app.im.codes', gatedCookies);
        await promptOpenedPromise;
        promptWc!.emit('will-navigate', { preventDefault: () => {} }, `${BIND_FAILURE_PROMPT_ORIGIN}/retry`);
        await secondTmuxStartedPromise;

        // Cookie change arrives while Retry's 2nd tmux prep is still running; suspend its authoritative read!
        currentSessionValue = jwtNext;
        currentCsrfValue = `csrf-${nextSub}`;
        holdEventSessionGet = true;
        gatedCookies.emitChanged({ name: COOKIE_SESSION, domain: 'app.im.codes', path: '/' }, false, 'explicit');
        await eventSessionGetStartedPromise;

        // Finish tmux prep BEFORE authoritative cookies.get returns: CLI must remain blocked!
        releaseSecondTmux(true);
        await new Promise((r) => setTimeout(r, 25));
        expect(spawnArgs).toHaveLength(4); // Old key NOT launched while verification pending!

        // Now resolve suspended authoritative read
        releaseEventSessionGet!([{ name: COOKIE_SESSION, value: jwtNext }]);

        const firstOut = await initialPromise;
        await vi.waitFor(() => {
          expect(coord.isInFlight('https://app.im.codes')).toBe(false);
          expect(spawnArgs).toHaveLength(5);
        });

        if (nextSub === 'user-b') {
          expect(firstOut.status).toBe('failed');
          expect(mintedCookies).toEqual([
            `rcc_session=${jwtA1}; rcc_csrf=csrf-a1`,
            `rcc_session=${jwtNext}; rcc_csrf=csrf-${nextSub}`,
          ]);
          expect(spawnArgs[4]?.[1]).toBe('https://app.im.codes/bind/deck_g_2');
        } else {
          expect(firstOut).toEqual({ status: 'bound' });
          expect(mintedCookies).toEqual([`rcc_session=${jwtA1}; rcc_csrf=csrf-a1`]);
          expect(spawnArgs[4]?.[1]).toBe('https://app.im.codes/bind/deck_g_1');
        }
      }

      // 2b) defaultRunCli backoff retry obeys pending verification gate AND verification failure fails closed
      for (const mode of ['switch_during_sleep', 'verify_error_during_sleep'] as const) {
        const home2b = path.join(tempDir, `home-gate-sleep-${mode}`);
        mkdirSync(home2b, { recursive: true });
        const jwt1 = makeJwt('user-s1', 1);
        const jwt2 = makeJwt('user-s2', 2);
        let jarSession = jwt1;
        let jarCsrf = 'csrf-s1';
        let holdVerifyGet = false;
        let resolveVerifyGet!: (list: CookieLike[]) => void;
        let rejectVerifyGet!: (err: Error) => void;
        let verifyGetStarted!: () => void;
        const verifyGetStartedPromise = new Promise<void>((r) => {
          verifyGetStarted = r;
        });

        const emitter = new EventEmitter();
        const sleepCookies: CookiesChangeEventLike & {
          emitChanged: (c: CookieLike, removed: boolean, cause?: unknown) => void;
        } = {
          on: (ev, l) => emitter.on(ev, l),
          emitChanged: (c, removed, cause = 'explicit') => emitter.emit('changed', {}, c, cause, removed),
          get: async (filter) => {
            if (filter.name === COOKIE_CSRF) return [{ name: COOKIE_CSRF, value: jarCsrf }];
            if (holdVerifyGet) {
              holdVerifyGet = false;
              verifyGetStarted();
              return await new Promise<CookieLike[]>((resolve, reject) => {
                resolveVerifyGet = resolve;
                rejectVerifyGet = reject;
              });
            }
            return [{ name: COOKIE_SESSION, value: jarSession }];
          },
        };

        let sleepStarted!: () => void;
        let resolveSleep!: () => void;
        const sleepStartedPromise = new Promise<void>((r) => {
          sleepStarted = r;
        });
        let spawnAttempt = 0;
        const spawnedKeys: string[] = [];

        const coord = new BindCoordinator({
          platform: 'win32',
          imcodesHome: home2b,
          resourcesPath,
          hostname: () => `win-sleep-${mode}`,
          getCurrentTrustedOrigin: () => 'https://app.im.codes',
          onDidNavigateTrustedOrigin: () => () => {},
          showMessageBox: async () => {
            throw new Error('showMessageBox must not run');
          },
          showNotification: () => {},
          createPromptWindow: (() => {
            throw new Error('createPromptWindow must not run when invalidated');
          }) as PromptWindowFactory,
          probeSystemTmux: () => true,
          sleep: async () => {
            sleepStarted();
            await new Promise<void>((r) => {
              resolveSleep = r;
            });
          },
          spawnImpl: ((_cmd: string, args: readonly string[]) => {
            spawnAttempt += 1;
            spawnedKeys.push(args[1]!);
            const child = Object.assign(new EventEmitter(), {
              stdout: new EventEmitter(),
              stderr: new EventEmitter(),
              kill: vi.fn(),
            });
            queueMicrotask(() => {
              if (spawnAttempt === 1) {
                child.emit('error', Object.assign(new Error('spawn EACCES'), { code: 'EACCES' }));
              } else {
                child.emit('close', 0, null);
              }
            });
            return child as never;
          }) as never,
          fetch: wrapLegacyMintFetch(async () => {
            const idx = spawnedKeys.length + 1;
            return new Response(
              JSON.stringify({ id: `k_sl_${idx}`, apiKey: `deck_sl_${idx}` }),
              { status: 201 },
            );
          }),
        });
        coord.attachCookies(sleepCookies);

        const initialPromise = coord.maybeBind('https://app.im.codes', sleepCookies);
        await sleepStartedPromise;

        jarSession = jwt2;
        jarCsrf = 'csrf-s2';
        holdVerifyGet = true;
        sleepCookies.emitChanged({ name: COOKIE_SESSION, domain: 'app.im.codes', path: '/' }, false, 'explicit');
        await verifyGetStartedPromise;

        // Backoff sleep ends before verification completes: attempt 2 must wait!
        resolveSleep();
        await new Promise((r) => setTimeout(r, 25));
        expect(spawnAttempt).toBe(1);

        if (mode === 'switch_during_sleep') {
          resolveVerifyGet([{ name: COOKIE_SESSION, value: jwt2 }]);
          expect((await initialPromise).status).toBe('failed');
          await vi.waitFor(() => {
            expect(coord.isInFlight('https://app.im.codes')).toBe(false);
            expect(spawnedKeys).toEqual([
              'https://app.im.codes/bind/deck_sl_1',
              'https://app.im.codes/bind/deck_sl_2',
            ]);
          });
        } else {
          rejectVerifyGet(new Error('cookie read failed'));
          expect((await initialPromise).status).toBe('failed');
          await new Promise((r) => setTimeout(r, 20));
          expect(spawnAttempt).toBe(1); // Never re-spawned after failed cookie verify
          expect(coord.isInFlight('https://app.im.codes')).toBe(false);
        }
      }

      // 3) Launched CLI exits deterministically (exit 1, no server.json) AFTER logout (clearAskedState):
      // MUST revoke the minted key ONCE without opening any prompt, dialog, or notification
      {
        const home3 = path.join(tempDir, 'home-post-logout-revoke');
        mkdirSync(home3, { recursive: true });
        const cookies = createFakeCookies({
          'https://app.im.codes': [
            { name: COOKIE_SESSION, value: makeJwt('user-revoke', 1) },
            { name: COOKIE_CSRF, value: 'csrf-revoke' },
          ],
        });
        const fetchCalls: Array<{ method: string; url: string }> = [];
        const promptSpy = vi.fn();
        const boxSpy = vi.fn(async () => ({ response: 0 }));
        const notifySpy = vi.fn();
        let cliStarted!: () => void;
        let resolveCli!: (res: CliRunResult) => void;
        const cliStartedPromise = new Promise<void>((r) => {
          cliStarted = r;
        });

        const coord = new BindCoordinator({
          platform: 'win32',
          imcodesHome: home3,
          hostname: () => 'win-revoke',
          getCurrentTrustedOrigin: () => 'https://app.im.codes',
          onDidNavigateTrustedOrigin: () => () => {},
          showMessageBox: boxSpy,
          showNotification: notifySpy,
          createPromptWindow: (() => {
            promptSpy();
            throw new Error('promptSpy must not run');
          }) as PromptWindowFactory,
          probeSystemTmux: () => true,
          fetch: wrapLegacyMintFetch(async (url: string, init?: RequestInit) => {
            const method = init?.method ?? 'GET';
            fetchCalls.push({ method, url });
            if (method === 'POST') {
              return new Response(JSON.stringify({ id: 'k_launched_rev', apiKey: 'deck_launched_rev' }), {
                status: 201,
              });
            }
            return new Response(null, { status: 204 });
          }),
          runCli: async () => {
            cliStarted();
            return await new Promise<CliRunResult>((resolve) => {
              resolveCli = resolve;
            });
          },
        });

        const pending = coord.maybeBind('https://app.im.codes', cookies);
        await cliStartedPromise;

        // Logout while CLI is already running
        coord.clearAskedState('https://app.im.codes');

        // Launched CLI fails deterministically with status=1 and no server.json
        resolveCli({
          status: 1,
          signal: null,
          timedOut: false,
          stdout: '',
          stderr: 'bind token rejected',
          spawned: true,
        });

        const out = await pending;
        expect(out.status).toBe('failed');
        expect(out.error?.kind).toBe('cli_failed_revoked');
        expect(fetchCalls).toEqual([
          { method: 'POST', url: 'https://app.im.codes/api/auth/user/me/keys' },
          { method: 'DELETE', url: 'https://app.im.codes/api/auth/user/me/keys/k_launched_rev' },
        ]);
        expect(promptSpy).not.toHaveBeenCalled();
        expect(boxSpy).not.toHaveBeenCalled();
        expect(notifySpy).not.toHaveBeenCalled();
        expect(coord.isInFlight('https://app.im.codes')).toBe(false);
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('keeps bind successful and invokes onStateChanged/notification even when post-bind key revocation returns 500 or rejects', async () => {
    for (const revokeFailureMode of ['http_500', 'network_throw'] as const) {
      const origin = 'https://app.im.codes';
      const cookies = createFakeCookies({
        [origin]: [
          { name: COOKIE_SESSION, value: 'jwt-revoke-resilient' },
          { name: COOKIE_CSRF, value: 'csrf-revoke-resilient' },
        ],
      });
      const fetchCalls: Array<{ method: string; url: string; body?: string }> = [];
      const notifications: Array<{ title: string; body: string }> = [];
      let stateChanged = 0;

      const coord = new BindCoordinator({
        platform: 'linux',
        imcodesHome: path.join(tempRoot, `home-${revokeFailureMode}`),
        resourcesPath,
        plistPath,
        hostname: () => 'linux-box',
        getCurrentTrustedOrigin: () => origin,
        onDidNavigateTrustedOrigin: () => () => {},
        showMessageBox: async () => ({ response: 0 }),
        showNotification: (n) => notifications.push(n),
        onStateChanged: () => {
          stateChanged += 1;
        },
        probeSystemTmux: () => true,
        fetch: wrapLegacyMintFetch(async (url: string, init?: RequestInit) => {
          const method = init?.method ?? 'GET';
          fetchCalls.push({
            method,
            url,
            ...(typeof init?.body === 'string' ? { body: init.body } : {}),
          });
          if (method === 'POST') {
            return new Response(JSON.stringify({ id: 'key_resilient_1', apiKey: 'deck_resilient_1' }), {
              status: 201,
            });
          }
          if (revokeFailureMode === 'http_500') {
            return new Response(JSON.stringify({ error: 'internal_error' }), { status: 500 });
          }
          throw new Error('network_down');
        }),
        runCli: async () => ({ status: 0, signal: null, timedOut: false, stdout: 'Bound', stderr: '' }),
      });

      const outcome = await coord.maybeBind(origin, cookies);
      expect(outcome).toEqual({ status: 'bound' });
      expect(stateChanged).toBe(1);
      expect(notifications).toHaveLength(1);
      expect(JSON.parse(fetchCalls[0]?.body ?? '{}')).toEqual({
        label: 'PC App · linux-box',
        scope: SHARED_API_KEY_SCOPE_BIND_ONLY,
      });
      expect(fetchCalls.map((c) => `${c.method} ${c.url}`)).toEqual([
        `POST ${origin}/api/auth/user/me/keys`,
        `DELETE ${origin}/api/auth/user/me/keys/key_resilient_1`,
      ]);
    }
  });

  it('emits state updates and notifications immediately while awaiting bounded DELETE cleanup on legacy mint fallback', async () => {
    const origin = 'https://app.im.codes';
    const cookies = createFakeCookies({
      [origin]: [
        { name: COOKIE_SESSION, value: 'jwt-hanging-delete' },
        { name: COOKIE_CSRF, value: 'csrf-hanging-delete' },
      ],
    });

    // 1. In-flight DELETE never delays onStateChanged / showNotification, while maybeBind awaits bounded DELETE cleanup.
    let resolvePendingDelete!: (res: Response) => void;
    let deleteSettled = false;
    let deleteSignal: AbortSignal | undefined;
    let stateChanged = 0;
    const notifications: Array<{ title: string; body: string }> = [];
    const fetchCalls: Array<{ method: string; url: string; headers?: Record<string, string> }> = [];
    const imcodesHome = path.join(tempRoot, 'home-hanging-delete');
    mkdirSync(imcodesHome, { recursive: true });

    const coord = new BindCoordinator({
      platform: 'linux',
      imcodesHome,
      resourcesPath,
      plistPath,
      mintTimeoutMs: 5_000,
      hostname: () => 'linux-hanging',
      getCurrentTrustedOrigin: () => origin,
      onDidNavigateTrustedOrigin: () => () => {},
      createPromptWindow: (() => {
        throw new Error('unused');
      }) as PromptWindowFactory,
      showMessageBox: async () => ({ response: 0 }),
      showNotification: (opts) => notifications.push(opts),
      onStateChanged: () => {
        stateChanged += 1;
      },
      probeSystemTmux: () => true,
      fetch: wrapLegacyMintFetch((url: string, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        fetchCalls.push({
          method,
          url,
          headers: init?.headers as Record<string, string> | undefined,
        });
        if (method === 'POST') {
          return Promise.resolve(
            new Response(JSON.stringify({ id: 'key_hang_1', apiKey: 'deck_hang_1' }), { status: 201 }),
          );
        }
        deleteSignal = init?.signal ?? undefined;
        return new Promise<Response>((resolve) => {
          resolvePendingDelete = (res) => {
            deleteSettled = true;
            resolve(res);
          };
        });
      }),
      runCli: async () => {
        writeFileSync(
          path.join(imcodesHome, 'server.json'),
          JSON.stringify({
            serverId: 'srv_hang',
            token: 'tok_hang',
            workerUrl: origin,
            serverName: 'linux-hanging',
            boundAt: Date.now(),
          }),
        );
        return { status: 0, signal: null, timedOut: false, stdout: 'Bound', stderr: '' };
      },
    });

    const outcomePromise = coord.maybeBind(origin, cookies);
    await vi.waitFor(() => {
      expect(stateChanged).toBe(1);
      expect(notifications).toHaveLength(1);
      expect(deleteSignal).toBeInstanceOf(AbortSignal);
    });
    // State refresh & notification fired immediately BEFORE the hanging DELETE settles.
    expect(deleteSettled).toBe(false);
    expect(fetchCalls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `POST ${origin}/api/auth/user/me/keys`,
      `DELETE ${origin}/api/auth/user/me/keys/key_hang_1`,
    ]);
    expect(fetchCalls[1]?.headers?.[HEADER_CSRF]).toBe('csrf-hanging-delete');
    expect(deleteSignal?.aborted).toBe(false);

    // Settling the awaited DELETE completes maybeBind cleanly without duplicate updates or notifications.
    resolvePendingDelete(new Response(null, { status: 204 }));
    await expect(outcomePromise).resolves.toEqual({ status: 'bound' });
    expect(deleteSettled).toBe(true);
    expect(stateChanged).toBe(1);
    expect(notifications).toHaveLength(1);

    // 2. Synchronous throw inside fetchImpl on DELETE also leaves bind completion & notifications intact.
    let syncStateChanged = 0;
    const syncNotifications: Array<{ title: string; body: string }> = [];
    const syncCoord = new BindCoordinator({
      platform: 'linux',
      imcodesHome: path.join(tempRoot, 'home-sync-throw-delete'),
      resourcesPath,
      plistPath,
      hostname: () => 'linux-sync-throw',
      getCurrentTrustedOrigin: () => origin,
      onDidNavigateTrustedOrigin: () => () => {},
      createPromptWindow: (() => {
        throw new Error('unused');
      }) as PromptWindowFactory,
      showMessageBox: async () => ({ response: 0 }),
      showNotification: (opts) => syncNotifications.push(opts),
      onStateChanged: () => {
        syncStateChanged += 1;
      },
      probeSystemTmux: () => true,
      fetch: wrapLegacyMintFetch((_url: string, init?: RequestInit) => {
        if ((init?.method ?? 'GET') === 'POST') {
          return Promise.resolve(
            new Response(JSON.stringify({ id: 'key_sync_1', apiKey: 'deck_sync_1' }), { status: 201 }),
          );
        }
        throw new Error('sync_fetch_boom');
      }),
      runCli: async () => ({ status: 0, signal: null, timedOut: false, stdout: 'Bound', stderr: '' }),
    });

    await expect(syncCoord.maybeBind(origin, cookies)).resolves.toEqual({ status: 'bound' });
    expect(syncStateChanged).toBe(1);
    expect(syncNotifications).toHaveLength(1);

    // 3. Disposing while a DELETE is hanging aborts its AbortController and resolves cleanly.
    let disposeSignal: AbortSignal | undefined;
    const disposeCoord = new BindCoordinator({
      platform: 'linux',
      imcodesHome: path.join(tempRoot, 'home-dispose-hang-delete'),
      resourcesPath,
      plistPath,
      hostname: () => 'linux-dispose-hang',
      getCurrentTrustedOrigin: () => origin,
      onDidNavigateTrustedOrigin: () => () => {},
      createPromptWindow: (() => {
        throw new Error('unused');
      }) as PromptWindowFactory,
      showMessageBox: async () => ({ response: 0 }),
      showNotification: () => {},
      probeSystemTmux: () => true,
      fetch: wrapLegacyMintFetch((_url: string, init?: RequestInit) => {
        if ((init?.method ?? 'GET') === 'POST') {
          return Promise.resolve(
            new Response(JSON.stringify({ id: 'key_disp_1', apiKey: 'deck_disp_1' }), { status: 201 }),
          );
        }
        disposeSignal = init?.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          disposeSignal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          }, { once: true });
        });
      }),
      runCli: async () => ({ status: 0, signal: null, timedOut: false, stdout: 'Bound', stderr: '' }),
    });

    const disposeOutcomePromise = disposeCoord.maybeBind(origin, cookies);
    await vi.waitFor(() => {
      expect(disposeSignal).toBeInstanceOf(AbortSignal);
    });
    expect(disposeSignal?.aborted).toBe(false);
    disposeCoord.dispose();
    expect(disposeSignal?.aborted).toBe(true);
    await expect(disposeOutcomePromise).resolves.toEqual({ status: 'bound' });

    // 4. Bounded mintTimeoutMs aborts a hanging DELETE and completes cleanly.
    let timeoutSignal: AbortSignal | undefined;
    const timeoutCoord = new BindCoordinator({
      platform: 'linux',
      imcodesHome: path.join(tempRoot, 'home-timeout-hang-delete'),
      resourcesPath,
      plistPath,
      mintTimeoutMs: 40,
      hostname: () => 'linux-timeout-hang',
      getCurrentTrustedOrigin: () => origin,
      onDidNavigateTrustedOrigin: () => () => {},
      createPromptWindow: (() => {
        throw new Error('unused');
      }) as PromptWindowFactory,
      showMessageBox: async () => ({ response: 0 }),
      showNotification: () => {},
      probeSystemTmux: () => true,
      fetch: wrapLegacyMintFetch((_url: string, init?: RequestInit) => {
        if ((init?.method ?? 'GET') === 'POST') {
          return Promise.resolve(
            new Response(JSON.stringify({ id: 'key_to_1', apiKey: 'deck_to_1' }), { status: 201 }),
          );
        }
        timeoutSignal = init?.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          timeoutSignal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          }, { once: true });
        });
      }),
      runCli: async () => ({ status: 0, signal: null, timedOut: false, stdout: 'Bound', stderr: '' }),
    });

    await expect(timeoutCoord.maybeBind(origin, cookies)).resolves.toEqual({ status: 'bound' });
    expect(timeoutSignal?.aborted).toBe(true);
  });

  it('retains reusable bind_only key on pre-launch failure and revokes it once retry succeeds', async () => {
    const origin = 'https://app.im.codes';
    const cookies = createFakeCookies({
      [origin]: [
        { name: COOKIE_SESSION, value: 'jwt-reusable-revoke' },
        { name: COOKIE_CSRF, value: 'csrf-reusable-revoke' },
      ],
    });
    const fetchCalls: Array<{ method: string; url: string; body?: string }> = [];
    let attempt = 0;

    const coord = new BindCoordinator({
      platform: 'win32',
      imcodesHome: path.join(tempRoot, 'home-reusable-revoke'),
      resourcesPath,
      plistPath,
      hostname: () => 'win-retry',
      getCurrentTrustedOrigin: () => origin,
      onDidNavigateTrustedOrigin: () => () => {},
      createPromptWindow: (() => {
        const winEmitter = new EventEmitter();
        const wc = new EventEmitter();
        Object.assign(wc, { setWindowOpenHandler: vi.fn() });
        const promptWin: PromptWindowLike = {
          on: (event, listener) => winEmitter.on(event, listener),
          close: () => winEmitter.emit('closed'),
          isDestroyed: () => false,
          loadURL: async () => {
            queueMicrotask(() => {
              wc.emit('will-navigate', { preventDefault: () => {} }, `${BIND_FAILURE_PROMPT_ORIGIN}/retry`);
            });
          },
          webContents: wc as never,
        };
        return promptWin;
      }) as PromptWindowFactory,
      showMessageBox: async () => ({ response: 0 }),
      showNotification: () => {},
      probeSystemTmux: () => true,
      spawnRetryDelaysMs: [],
      fetch: wrapLegacyMintFetch(async (url: string, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        fetchCalls.push({
          method,
          url,
          ...(typeof init?.body === 'string' ? { body: init.body } : {}),
        });
        if (method === 'POST') {
          return new Response(JSON.stringify({ id: 'key_retry_1', apiKey: 'deck_retry_1' }), { status: 201 });
        }
        return new Response(null, { status: 204 });
      }),
      spawnImpl: ((_cmd: string, _args: readonly string[]) => {
        attempt += 1;
        const child = Object.assign(new EventEmitter(), {
          stdout: new EventEmitter(),
          stderr: new EventEmitter(),
          kill: vi.fn(),
        });
        queueMicrotask(() => {
          if (attempt === 1) {
            child.emit('error', Object.assign(new Error('spawn EACCES'), { code: 'EACCES' }));
          } else {
            child.emit('close', 0, null);
          }
        });
        return child as never;
      }) as never,
    });

    const out = await coord.maybeBind(origin, cookies);
    expect(out).toEqual({ status: 'bound' });
    expect(attempt).toBe(2);
    expect(JSON.parse(fetchCalls[0]?.body ?? '{}')).toEqual({
      label: 'PC App · win-retry',
      scope: SHARED_API_KEY_SCOPE_BIND_ONLY,
    });
    expect(fetchCalls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `POST ${origin}/api/auth/user/me/keys`,
      `DELETE ${origin}/api/auth/user/me/keys/key_retry_1`,
    ]);
  });

  it('invokes .cmd wrappers on win32 through ComSpec /d /s /c with windowsVerbatimArguments', async () => {
    const spawnCalls: Array<{ file: string; args: readonly string[]; opts: Record<string, unknown> }> = [];
    const out = await defaultRunCli(
      'C:\\Program Files\\IM.codes\\resources\\daemon-runtime\\bin\\imcodes.cmd',
      ['bind', 'https://app.im.codes/bind/deck_secret', 'win host', '--skip-controlled-node'],
      {
        platform: 'win32',
        env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
        timeoutMs: 5_000,
        spawnImpl: ((file: string, args: readonly string[], opts: Record<string, unknown>) => {
          spawnCalls.push({ file, args, opts });
          const child = Object.assign(new EventEmitter(), {
            stdout: new EventEmitter(),
            stderr: new EventEmitter(),
            kill: vi.fn(),
          });
          queueMicrotask(() => child.emit('close', 0, null));
          return child as never;
        }) as never,
      },
    );

    expect(out.status).toBe(0);
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]?.file).toBe('C:\\Windows\\System32\\cmd.exe');
    expect(spawnCalls[0]?.args.slice(0, 3)).toEqual(['/d', '/s', '/c']);
    expect(spawnCalls[0]?.args[3]).toBe(
      '""C:\\Program Files\\IM.codes\\resources\\daemon-runtime\\bin\\imcodes.cmd" bind https://app.im.codes/bind/deck_secret "win host" --skip-controlled-node"',
    );
    expect(spawnCalls[0]?.opts.windowsVerbatimArguments).toBe(true);
    expect(spawnCalls[0]?.opts.windowsHide).toBe(true);
  });

  it('passes --skip-controlled-node, redacts apiKey on cli_failed_revoked, and omits manualCommand', async () => {
    const origin = 'https://app.im.codes';
    const cookies = createFakeCookies({
      [origin]: [
        { name: COOKIE_SESSION, value: 'jwt-redact-1' },
        { name: COOKIE_CSRF, value: 'csrf-redact-1' },
      ],
    });
    const cliArgsSeen: string[][] = [];
    const promptInputs: Array<Parameters<typeof openBindFailurePrompt>[0]> = [];

    const coord = new BindCoordinator({
      platform: 'win32',
      imcodesHome: path.join(tempRoot, 'home-redact-1'),
      resourcesPath,
      plistPath,
      hostname: () => 'win-redact',
      getCurrentTrustedOrigin: () => origin,
      onDidNavigateTrustedOrigin: () => () => {},
      createPromptWindow: (() => {
        const winEmitter = new EventEmitter();
        const wc = new EventEmitter();
        Object.assign(wc, { setWindowOpenHandler: vi.fn() });
        return {
          on: (e, l) => winEmitter.on(e, l),
          close: () => winEmitter.emit('closed'),
          isDestroyed: () => false,
          loadURL: async (url: string) => {
            const decoded = decodeURIComponent(url);
            promptInputs.push({ title: 'captured', summary: decoded, details: decoded, locale: 'en' } as never);
            queueMicrotask(() => {
              wc.emit('will-navigate', { preventDefault: () => {} }, `${BIND_FAILURE_PROMPT_ORIGIN}/close`);
            });
          },
          webContents: wc as never,
        } as PromptWindowLike;
      }) as PromptWindowFactory,
      showMessageBox: async () => ({ response: 1 }),
      showNotification: () => {},
      probeSystemTmux: () => true,
      fetch: wrapLegacyMintFetch(async (_url: string, init?: RequestInit) => {
        if (init?.method === 'POST') {
          return new Response(JSON.stringify({ id: 'key_redact_1', apiKey: 'deck_secret_leak_check' }), { status: 201 });
        }
        return new Response(null, { status: 204 });
      }),
      runCli: async (_cmd, args) => {
        cliArgsSeen.push([...args]);
        return {
          status: 2,
          signal: null,
          timedOut: false,
          stdout: '',
          stderr: 'failed while calling https://app.im.codes/bind/deck_secret_leak_check',
        };
      },
    });

    const out = await coord.maybeBind(origin, cookies);
    expect(out.status).toBe('failed');
    expect(out.error?.kind).toBe('cli_failed_revoked');
    expect(out.error?.manualCommand).toBeUndefined();
    expect(out.error?.stderr).toContain('[REDACTED]');
    expect(out.error?.stderr).not.toContain('deck_secret_leak_check');
    expect(cliArgsSeen[0]).toEqual(['bind', 'https://app.im.codes/bind/deck_secret_leak_check', 'win-redact', '--skip-controlled-node']);
    expect(promptInputs).toHaveLength(1);
    expect(promptInputs[0]?.summary).not.toContain('deck_secret_leak_check');
    expect(promptInputs[0]?.summary).toContain('[REDACTED]');
    expect(promptInputs[0]?.summary).not.toContain('class="cmd-details"');
    expect(promptInputs[0]?.summary).not.toContain('data-action="copy-command"');
  });

  it('includes PowerShell manualCommand with --skip-controlled-node only when key is retained and binary is real', async () => {
    const winResDir = path.join(tempRoot, 'resources-win-manual');
    const winCmd = path.join(winResDir, 'daemon-runtime', 'bin', 'imcodes.cmd');
    mkdirSync(path.dirname(winCmd), { recursive: true });
    writeFileSync(winCmd, '@echo off\r\n', 'utf8');

    const origin = 'https://app.im.codes';
    const cookies = createFakeCookies({
      [origin]: [
        { name: COOKIE_SESSION, value: 'jwt-ps-manual' },
        { name: COOKIE_CSRF, value: 'csrf-ps-manual' },
      ],
    });
    let capturedHtml = '';

    const coord = new BindCoordinator({
      platform: 'win32',
      imcodesHome: path.join(tempRoot, 'home-ps-manual'),
      resourcesPath: winResDir,
      plistPath,
      hostname: () => 'win-ps-host',
      getCurrentTrustedOrigin: () => origin,
      onDidNavigateTrustedOrigin: () => () => {},
      createPromptWindow: (() => {
        const winEmitter = new EventEmitter();
        const wc = new EventEmitter();
        Object.assign(wc, { setWindowOpenHandler: vi.fn() });
        return {
          on: (e, l) => winEmitter.on(e, l),
          close: () => winEmitter.emit('closed'),
          isDestroyed: () => false,
          loadURL: async (url: string) => {
            capturedHtml = decodeURIComponent(url);
            queueMicrotask(() => {
              wc.emit('will-navigate', { preventDefault: () => {} }, `${BIND_FAILURE_PROMPT_ORIGIN}/close`);
            });
          },
          webContents: wc as never,
        } as PromptWindowLike;
      }) as PromptWindowFactory,
      showMessageBox: async () => ({ response: 1 }),
      showNotification: () => {},
      probeSystemTmux: () => true,
      fetch: wrapLegacyMintFetch(async (_url: string, init?: RequestInit) => {
        if (init?.method === 'POST') {
          return new Response(JSON.stringify({ id: 'key_ps_1', apiKey: 'deck_ps_secret_1' }), { status: 201 });
        }
        return new Response(null, { status: 204 });
      }),
      runCli: async () => ({
        status: null,
        signal: null,
        timedOut: true,
        stdout: '',
        stderr: 'timed out hitting https://app.im.codes/bind/deck_ps_secret_1',
      }),
    });

    const out = await coord.maybeBind(origin, cookies);
    expect(out.status).toBe('failed');
    expect(out.error?.kind).toBe('cli_failed_uncertain');
    expect(out.error?.manualCommand).toBe(
      `& '${winCmd}' bind 'https://app.im.codes/bind/deck_ps_secret_1' 'win-ps-host' --skip-controlled-node`,
    );
    expect(out.error?.stderr).not.toContain('deck_ps_secret_1');
    expect(capturedHtml).toContain('class="cmd-details"');
    expect(capturedHtml).toContain('data-action="copy-command"');
    expect(capturedHtml).toContain(`&amp; &#39;${winCmd}&#39; bind &#39;https://app.im.codes/bind/deck_ps_secret_1&#39; &#39;win-ps-host&#39; --skip-controlled-node`);
    expect(capturedHtml).toContain('[REDACTED]');
  });

  it('omits command section and Copy Command from bind failure prompt when manualCommand is absent', () => {
    const html = decodeURIComponent(
      buildBindFailurePromptDataUrl({
        severity: 'error',
        title: 'Binding failed',
        message: 'Bind failed',
        errorText: 'stderr details',
        locale: 'en',
      }),
    );
    expect(html).not.toContain('class="cmd-details"');
    expect(html).not.toContain('data-box="command"');
    expect(html).not.toContain('data-action="copy-command"');
    expect(html).toContain('data-action="retry"');
  });

  it('spawns bundled daemon-runtime node directly (bypassing cmd.exe/sh wrappers) and stops slow writer on timeout without late server.json write', async () => {
    // 1. Simulated win32 daemon-runtime layout: bin/imcodes.cmd resolves directly to node.exe + package/dist/src/index.js
    const simWinRuntime = path.join(tempRoot, 'sim-win-runtime');
    const simWinCmd = path.join(simWinRuntime, 'bin', 'imcodes.cmd');
    const simWinNode = path.join(simWinRuntime, 'node.exe');
    const simWinEntry = path.join(simWinRuntime, 'package', 'dist', 'src', 'index.js');
    mkdirSync(path.dirname(simWinCmd), { recursive: true });
    mkdirSync(path.dirname(simWinEntry), { recursive: true });
    writeFileSync(simWinCmd, '@echo off\r\n', 'utf8');
    writeFileSync(simWinNode, 'MZ-fake', 'utf8');
    writeFileSync(simWinEntry, '// entry\n', 'utf8');

    const spawnCalls: Array<{ file: string; args: readonly string[] }> = [];
    const simRes = await defaultRunCli(
      simWinCmd,
      ['bind', 'https://app.im.codes/bind/deck_x', 'win-host', '--skip-controlled-node'],
      {
        platform: 'win32',
        env: {},
        timeoutMs: 5_000,
        spawnImpl: ((file: string, args: readonly string[]) => {
          spawnCalls.push({ file, args });
          const child = Object.assign(new EventEmitter(), {
            stdout: new EventEmitter(),
            stderr: new EventEmitter(),
            kill: vi.fn(),
          });
          queueMicrotask(() => child.emit('close', 0, null));
          return child as never;
        }) as never,
      },
    );
    expect(simRes.status).toBe(0);
    expect(spawnCalls).toEqual([
      {
        file: simWinNode,
        args: [simWinEntry, 'bind', 'https://app.im.codes/bind/deck_x', 'win-host', '--skip-controlled-node'],
      },
    ]);

    // 2. Real slow child process timeout counterexample: writer waits 250ms before writing server.json;
    // timeout at 60ms must kill the actual node writer so server.json never appears even after 400ms.
    const realRuntimeDir = path.join(tempRoot, 'real-timeout-runtime');
    const realNode = path.join(realRuntimeDir, 'bin', 'node');
    const realCli = path.join(realRuntimeDir, 'bin', 'imcodes');
    const realEntry = path.join(realRuntimeDir, 'package', 'dist', 'src', 'index.js');
    const lateHome = path.join(tempRoot, 'late-timeout-home');
    const lateServerJson = path.join(lateHome, 'server.json');
    mkdirSync(path.dirname(realNode), { recursive: true });
    mkdirSync(path.dirname(realEntry), { recursive: true });
    mkdirSync(lateHome, { recursive: true });
    const { symlinkSync } = await import('node:fs');
    symlinkSync(process.execPath, realNode);
    writeFileSync(realCli, '#!/bin/sh\necho wrapper\n', { mode: 0o755 });
    writeFileSync(
      realEntry,
      `import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
setTimeout(() => {
  writeFileSync(join(process.env.IMCODES_HOME, 'server.json'), JSON.stringify({ late: true }));
}, 250);
setInterval(() => {}, 1000);
`,
      'utf8',
    );

    const timeoutRes = await defaultRunCli(
      realCli,
      ['bind', 'https://app.im.codes/bind/deck_timeout', 'slow-host', '--skip-controlled-node'],
      {
        platform: process.platform === 'win32' ? 'linux' : process.platform,
        env: { ...process.env, IMCODES_HOME: lateHome, PATH: '' },
        timeoutMs: 60,
      },
    );
    expect(timeoutRes.timedOut).toBe(true);
    await new Promise((r) => setTimeout(r, 350));
    expect(existsSync(lateServerJson)).toBe(false);
  });

  it('uses POST /api/bind/ephemeral-token by default across repeated binds/rebinds with zero api_keys operations and production CSRF', async () => {
    const origin = 'https://app.im.codes';
    const app = new Hono<{ Bindings: Env }>();
    app.use('/api/*', async (c, next) => {
      c.env = {
        NODE_ENV: 'production',
        SERVER_URL: origin,
        ALLOWED_ORIGINS: origin,
      } as unknown as Env;
      await next();
    });
    app.use('/api/*', csrfMiddleware());

    const observed: Array<{ method: string; path: string }> = [];
    let ephemeralSeq = 0;
    app.post(SHARED_EPHEMERAL_BIND_TOKEN_ROUTE, () => {
      ephemeralSeq += 1;
      observed.push({ method: 'POST', path: SHARED_EPHEMERAL_BIND_TOKEN_ROUTE });
      return Response.json(
        {
          token: `eyJephemeral_${ephemeralSeq}`,
          expiresAt: Date.now() + 600_000,
          bindUrl: `${origin}/bind/eyJephemeral_${ephemeralSeq}`,
        },
        { status: 201 },
      );
    });
    app.all(`${SHARED_USER_API_KEYS_ROUTE}*`, (c) => {
      observed.push({ method: c.req.method, path: new URL(c.req.url).pathname });
      throw new Error('api_keys endpoint must never be called when ephemeral-token succeeds');
    });

    const cookies = createFakeCookies({
      [origin]: [
        { name: COOKIE_SESSION, value: 'jwt-ephemeral-1' },
        { name: COOKIE_CSRF, value: 'csrf-ephemeral-1' },
      ],
    });
    const cliArgs: string[][] = [];
    const coord = new BindCoordinator({
      platform: 'linux',
      imcodesHome: path.join(tempRoot, 'home-ephemeral-repeat'),
      resourcesPath,
      plistPath,
      hostname: () => 'DESKTOP-72T7QQ1',
      getCurrentTrustedOrigin: () => origin,
      onDidNavigateTrustedOrigin: () => () => {},
      showMessageBox: async () => ({ response: 1 }),
      showNotification: () => {},
      probeSystemTmux: () => true,
      fetch: ((input: string | URL | Request, init?: RequestInit) =>
        app.request(String(input), init)) as typeof globalThis.fetch,
      runCli: async (_cmd, args) => {
        cliArgs.push([...args]);
        return { status: 0, signal: null, timedOut: false, stdout: 'Bound', stderr: '' };
      },
    });

    // Repeated binds/rebinds/reinstalls all use ephemeral tokens -> zero api_keys operations!
    for (let i = 0; i < 3; i += 1) {
      const outcome = await coord.triggerManualBind(cookies);
      expect(outcome).toEqual({ status: 'bound' });
    }
    expect(observed).toEqual([
      { method: 'POST', path: SHARED_EPHEMERAL_BIND_TOKEN_ROUTE },
      { method: 'POST', path: SHARED_EPHEMERAL_BIND_TOKEN_ROUTE },
      { method: 'POST', path: SHARED_EPHEMERAL_BIND_TOKEN_ROUTE },
    ]);
    expect(cliArgs).toEqual([
      ['bind', `${origin}/bind/eyJephemeral_1`, 'DESKTOP-72T7QQ1', '--skip-controlled-node'],
      ['bind', `${origin}/bind/eyJephemeral_2`, 'DESKTOP-72T7QQ1', '--skip-controlled-node'],
      ['bind', `${origin}/bind/eyJephemeral_3`, 'DESKTOP-72T7QQ1', '--skip-controlled-node'],
    ]);

    // Deterministic CLI failure with ephemeral token also never calls DELETE and still redacts secret from stderr.
    const failCoord = new BindCoordinator({
      platform: 'linux',
      imcodesHome: path.join(tempRoot, 'home-ephemeral-fail'),
      resourcesPath,
      plistPath,
      hostname: () => 'DESKTOP-72T7QQ1',
      getCurrentTrustedOrigin: () => origin,
      onDidNavigateTrustedOrigin: () => () => {},
      showMessageBox: async () => ({ response: 0 }),
      showNotification: () => {},
      probeSystemTmux: () => true,
      fetch: ((input: string | URL | Request, init?: RequestInit) =>
        app.request(String(input), init)) as typeof globalThis.fetch,
      runCli: async (_cmd, args) => ({
        status: 1,
        signal: null,
        timedOut: false,
        stdout: '',
        stderr: `bind failed for ${args[1]}`,
      }),
    });
    const failOut = await failCoord.maybeBind(origin, cookies);
    expect(failOut.status).toBe('failed');
    expect(failOut.error?.kind).toBe('cli_failed_revoked');
    expect(failOut.error?.stderr).toContain('[REDACTED]');
    expect(failOut.error?.stderr).not.toContain('eyJephemeral_');
    expect(observed).toHaveLength(4); // no DELETE call
  });

  it('falls back on 404/405/501 to reuse an active canCopyBindCommand bind_only key without minting or revoking it', async () => {
    const origin = 'https://legacy.im.codes';
    const cookies = createFakeCookies({
      [origin]: [
        { name: COOKIE_SESSION, value: 'jwt-legacy-1' },
        { name: COOKIE_CSRF, value: 'csrf-legacy-1' },
      ],
    });

    for (const unsupportedStatus of [404, 405, 501] as const) {
      const fetchCalls: Array<{ method: string; url: string }> = [];
      const cliArgs: string[][] = [];
      let cliShouldFail = false;

      const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? 'GET').toUpperCase();
        const pathname = new URL(url).pathname;
        fetchCalls.push({ method, url: pathname });
        if (pathname === SHARED_EPHEMERAL_BIND_TOKEN_ROUTE) {
          return new Response(null, { status: unsupportedStatus });
        }
        if (pathname === SHARED_USER_API_KEYS_ROUTE && method === 'GET') {
          return Response.json({
            keys: [
              { id: 'k-revoked', label: 'PC App · my-box', revokedAt: Date.now() - 1000, scope: 'bind_only', canCopyBindCommand: true },
              { id: 'k-expired-grace', label: 'PC App · my-box', revokedAt: null, graceExpiresAt: Date.now() - 1000, scope: 'bind_only', canCopyBindCommand: true },
              { id: 'k-full', label: 'mobile', revokedAt: null, scope: 'full', canCopyBindCommand: false },
              { id: 'k-other-bind', label: 'web-setup', revokedAt: null, scope: 'bind_only', canCopyBindCommand: true },
              { id: 'k-host-bind', label: 'PC App · my-box', revokedAt: null, scope: 'bind_only', canCopyBindCommand: true },
            ],
          });
        }
        if (pathname === `${SHARED_USER_API_KEYS_ROUTE}/k-host-bind/bind-credential` && method === 'GET') {
          return Response.json({
            id: 'k-host-bind',
            apiKey: 'deck_reused_legacy_1',
            bindUrl: `${origin}/bind/deck_reused_legacy_1`,
          });
        }
        throw new Error(`Unexpected ${method} ${pathname} — must never mint or delete shared key`);
      }) as typeof globalThis.fetch;

      const coord = new BindCoordinator({
        platform: 'linux',
        imcodesHome: path.join(tempRoot, `home-legacy-reuse-${unsupportedStatus}`),
        resourcesPath,
        plistPath,
        hostname: () => 'my-box',
        getCurrentTrustedOrigin: () => origin,
        onDidNavigateTrustedOrigin: () => () => {},
        showMessageBox: async () => ({ response: 0 }),
        showNotification: () => {},
        probeSystemTmux: () => true,
        fetch: fetchImpl,
        runCli: async (_cmd, args) => {
          cliArgs.push([...args]);
          if (cliShouldFail) {
            return { status: 1, signal: null, timedOut: false, stdout: '', stderr: 'cli failed' };
          }
          return { status: 0, signal: null, timedOut: false, stdout: 'Bound', stderr: '' };
        },
      });

      const okOut = await coord.maybeBind(origin, cookies);
      expect(okOut).toEqual({ status: 'bound' });
      expect(cliArgs[0]).toEqual(['bind', `${origin}/bind/deck_reused_legacy_1`, 'my-box', '--skip-controlled-node']);
      expect(fetchCalls).toEqual([
        { method: 'POST', url: SHARED_EPHEMERAL_BIND_TOKEN_ROUTE },
        { method: 'GET', url: SHARED_USER_API_KEYS_ROUTE },
        { method: 'GET', url: `${SHARED_USER_API_KEYS_ROUTE}/k-host-bind/bind-credential` },
      ]);

      // Even if CLI fails deterministically, the reused shared key is NOT revoked/deleted!
      cliShouldFail = true;
      fetchCalls.length = 0;
      const failOut = await coord.triggerManualBind(cookies);
      expect(failOut.status).toBe('failed');
      expect(failOut.error?.kind).toBe('cli_failed_revoked');
      expect(fetchCalls).toEqual([
        { method: 'POST', url: SHARED_EPHEMERAL_BIND_TOKEN_ROUTE },
        { method: 'GET', url: SHARED_USER_API_KEYS_ROUTE },
        { method: 'GET', url: `${SHARED_USER_API_KEYS_ROUTE}/k-host-bind/bind-credential` },
      ]);
    }
  });

  it('tries remaining active bind_only candidates on 403/404/410 and fails closed without minting on transient/malformed lookup errors', async () => {
    const origin = 'https://legacy-multi.im.codes';
    const cookies = createFakeCookies({
      [origin]: [
        { name: COOKIE_SESSION, value: 'jwt-multi-1' },
        { name: COOKIE_CSRF, value: 'csrf-multi-1' },
      ],
    });

    // 1. Preferred candidate returns 404 -> falls through to second active candidate without calling POST /keys.
    {
      const fetchCalls: Array<{ method: string; url: string }> = [];
      const cliArgs: string[][] = [];
      const coord = new BindCoordinator({
        platform: 'linux',
        imcodesHome: path.join(tempRoot, 'home-multi-candidate-reuse'),
        resourcesPath,
        plistPath,
        hostname: () => 'box-a',
        getCurrentTrustedOrigin: () => origin,
        onDidNavigateTrustedOrigin: () => () => {},
        showMessageBox: async () => ({ response: 0 }),
        showNotification: () => {},
        probeSystemTmux: () => true,
        fetch: (async (input: string | URL | Request, init?: RequestInit) => {
          const method = (init?.method ?? 'GET').toUpperCase();
          const pathname = new URL(String(input)).pathname;
          fetchCalls.push({ method, url: pathname });
          if (pathname === SHARED_EPHEMERAL_BIND_TOKEN_ROUTE) return new Response(null, { status: 404 });
          if (pathname === SHARED_USER_API_KEYS_ROUTE && method === 'GET') {
            return Response.json({
              keys: [
                { id: 'k-second', label: 'web-key', revokedAt: null, scope: 'bind_only', canCopyBindCommand: true },
                { id: 'k-pref', label: 'PC App · box-a', revokedAt: null, scope: 'bind_only', canCopyBindCommand: true },
              ],
            });
          }
          if (pathname === `${SHARED_USER_API_KEYS_ROUTE}/k-pref/bind-credential`) {
            return new Response(null, { status: 404 });
          }
          if (pathname === `${SHARED_USER_API_KEYS_ROUTE}/k-second/bind-credential`) {
            return Response.json({ id: 'k-second', apiKey: 'deck_second_candidate' });
          }
          throw new Error(`Unexpected ${method} ${pathname}`);
        }) as typeof globalThis.fetch,
        runCli: async (_cmd, args) => {
          cliArgs.push([...args]);
          return { status: 0, signal: null, timedOut: false, stdout: 'Bound', stderr: '' };
        },
      });
      expect(await coord.maybeBind(origin, cookies)).toEqual({ status: 'bound' });
      expect(cliArgs[0]).toEqual(['bind', `${origin}/bind/deck_second_candidate`, 'box-a', '--skip-controlled-node']);
      expect(fetchCalls).toEqual([
        { method: 'POST', url: SHARED_EPHEMERAL_BIND_TOKEN_ROUTE },
        { method: 'GET', url: SHARED_USER_API_KEYS_ROUTE },
        { method: 'GET', url: `${SHARED_USER_API_KEYS_ROUTE}/k-pref/bind-credential` },
        { method: 'GET', url: `${SHARED_USER_API_KEYS_ROUTE}/k-second/bind-credential` },
      ]);
    }

    // 2. Transient 5xx / 429 / malformed JSON at ephemeral, keys-list, or bind-credential NEVER falls back to POST /keys.
    for (const scenario of [
      {
        name: 'ephemeral-503',
        handle: (pathname: string) =>
          pathname === SHARED_EPHEMERAL_BIND_TOKEN_ROUTE ? new Response(null, { status: 503 }) : null,
      },
      {
        name: 'keys-503',
        handle: (pathname: string, method: string) =>
          pathname === SHARED_EPHEMERAL_BIND_TOKEN_ROUTE
            ? new Response(null, { status: 404 })
            : pathname === SHARED_USER_API_KEYS_ROUTE && method === 'GET'
              ? new Response(null, { status: 503 })
              : null,
      },
      {
        name: 'keys-bad-json',
        handle: (pathname: string, method: string) =>
          pathname === SHARED_EPHEMERAL_BIND_TOKEN_ROUTE
            ? new Response(null, { status: 404 })
            : pathname === SHARED_USER_API_KEYS_ROUTE && method === 'GET'
              ? new Response('not-json', { status: 200 })
              : null,
      },
      {
        name: 'credential-502',
        handle: (pathname: string, method: string) =>
          pathname === SHARED_EPHEMERAL_BIND_TOKEN_ROUTE
            ? new Response(null, { status: 404 })
            : pathname === SHARED_USER_API_KEYS_ROUTE && method === 'GET'
              ? Response.json({
                  keys: [{ id: 'k-1', label: 'web', revokedAt: null, scope: 'bind_only', canCopyBindCommand: true }],
                })
              : pathname === `${SHARED_USER_API_KEYS_ROUTE}/k-1/bind-credential`
                ? new Response(null, { status: 502 })
                : null,
      },
      {
        name: 'credential-malformed-200',
        handle: (pathname: string, method: string) =>
          pathname === SHARED_EPHEMERAL_BIND_TOKEN_ROUTE
            ? new Response(null, { status: 404 })
            : pathname === SHARED_USER_API_KEYS_ROUTE && method === 'GET'
              ? Response.json({
                  keys: [{ id: 'k-1', label: 'web', revokedAt: null, scope: 'bind_only', canCopyBindCommand: true }],
                })
              : pathname === `${SHARED_USER_API_KEYS_ROUTE}/k-1/bind-credential`
                ? Response.json({ apiKey: '' })
                : null,
      },
    ]) {
      const shownBoxes: BindMessageBoxOptions[] = [];
      const postCalls: string[] = [];
      const coord = new BindCoordinator({
        platform: 'linux',
        imcodesHome: path.join(tempRoot, `home-fail-closed-${scenario.name}`),
        resourcesPath,
        plistPath,
        hostname: () => 'box-fail-closed',
        getCurrentTrustedOrigin: () => origin,
        onDidNavigateTrustedOrigin: () => () => {},
        showMessageBox: async (box) => {
          shownBoxes.push(box);
          return { response: 0 };
        },
        showNotification: () => {},
        probeSystemTmux: () => true,
        fetch: (async (input: string | URL | Request, init?: RequestInit) => {
          const method = (init?.method ?? 'GET').toUpperCase();
          const pathname = new URL(String(input)).pathname;
          if (pathname === SHARED_USER_API_KEYS_ROUTE && method === 'POST') {
            postCalls.push(pathname);
          }
          return scenario.handle(pathname, method) ?? new Response(null, { status: 500 });
        }) as typeof globalThis.fetch,
      });
      const out = await coord.maybeBind(origin, cookies);
      expect(out.status, scenario.name).toBe('failed');
      expect(out.error?.kind, scenario.name).toBe('mint_key_unknown');
      expect(postCalls, `${scenario.name} must not POST /keys`).toEqual([]);
      expect(shownBoxes[0]?.message, scenario.name).toContain('no new API key was created');
      expect(shownBoxes[0]?.detail, scenario.name).not.toContain('check your API keys');
    }
  });

  it('prevents minting on mid-reuse cancellation, revokes owned keys if callbacks throw or manualCommand is missing, and omits minted-key copy on ephemeral/reused errors', async () => {
    const origin = 'https://cleanup.im.codes';
    const cookies = createFakeCookies({
      [origin]: [
        { name: COOKIE_SESSION, value: 'jwt-cleanup-1' },
        { name: COOKIE_CSRF, value: 'csrf-cleanup-1' },
      ],
    });

    // 1. Mid-credential cancellation stops before POST /keys when all candidates return 404 or session drops in-flight.
    {
      let credStarted!: () => void;
      const credStartedPromise = new Promise<void>((r) => {
        credStarted = r;
      });
      let resolveCred!: (res: Response) => void;
      const postCalls: string[] = [];
      const coord = new BindCoordinator({
        platform: 'linux',
        imcodesHome: path.join(tempRoot, 'home-mid-reuse-cancel'),
        resourcesPath,
        plistPath,
        hostname: () => 'box-cancel',
        getCurrentTrustedOrigin: () => origin,
        onDidNavigateTrustedOrigin: () => () => {},
        showMessageBox: async () => ({ response: 0 }),
        showNotification: () => {},
        probeSystemTmux: () => true,
        fetch: (async (input: string | URL | Request, init?: RequestInit) => {
          const method = (init?.method ?? 'GET').toUpperCase();
          const pathname = new URL(String(input)).pathname;
          if (pathname === SHARED_USER_API_KEYS_ROUTE && method === 'POST') {
            postCalls.push(pathname);
            return Response.json({ id: 'should-never-mint', apiKey: 'deck_never' }, { status: 201 });
          }
          if (pathname === SHARED_EPHEMERAL_BIND_TOKEN_ROUTE) return new Response(null, { status: 404 });
          if (pathname === SHARED_USER_API_KEYS_ROUTE && method === 'GET') {
            return Response.json({
              keys: [{ id: 'k-race', label: 'web', revokedAt: null, scope: 'bind_only', canCopyBindCommand: true }],
            });
          }
          if (pathname === `${SHARED_USER_API_KEYS_ROUTE}/k-race/bind-credential`) {
            credStarted();
            return await new Promise<Response>((r) => {
              resolveCred = r;
            });
          }
          return new Response(null, { status: 404 });
        }) as typeof globalThis.fetch,
      });

      const pending = coord.maybeBind(origin, cookies);
      await credStartedPromise;
      coord.clearAskedState(origin);
      resolveCred(new Response(null, { status: 404 }));
      const out = await pending;
      expect(out.status).toBe('failed');
      expect(postCalls).toEqual([]);
    }

    // 2. Callback error on status === 0 still awaits bounded DELETE of the legacy owned minted key.
    {
      const calls: Array<{ method: string; url: string }> = [];
      const homeCallbackErr = path.join(tempRoot, 'home-callback-throws');
      mkdirSync(homeCallbackErr, { recursive: true });
      const coord = new BindCoordinator({
        platform: 'linux',
        imcodesHome: homeCallbackErr,
        resourcesPath,
        plistPath,
        hostname: () => 'box-cb-err',
        getCurrentTrustedOrigin: () => origin,
        onDidNavigateTrustedOrigin: () => () => {},
        showMessageBox: async () => ({ response: 0 }),
        showNotification: () => {
          throw new Error('notification toast failed');
        },
        onStateChanged: () => {
          // ensure notification path still gets reached or callback error doesn't skip finally DELETE
        },
        probeSystemTmux: () => true,
        fetch: wrapLegacyMintFetch(async (url: string, init?: RequestInit) => {
          const method = (init?.method ?? 'GET').toUpperCase();
          calls.push({ method, url: new URL(url).pathname });
          if (method === 'POST') {
            return Response.json({ id: 'k_cb_err', apiKey: 'deck_cb_err' }, { status: 201 });
          }
          return new Response('{}', { status: 200 });
        }),
        runCli: async () => ({ status: 0, signal: null, timedOut: false, stdout: 'Bound', stderr: '' }),
      });

      const out = await coord.maybeBind(origin, cookies);
      expect(out.status).toBe('failed'); // showNotification throw bubbles out after finally revokes k_cb_err!
      expect(calls).toEqual([
        { method: 'POST', url: SHARED_USER_API_KEYS_ROUTE },
        { method: 'DELETE', url: `${SHARED_USER_API_KEYS_ROUTE}/k_cb_err` },
      ]);
    }

    // 3. Unreusable cli_failed_uncertain (timeout) with no resolvable manualCommand revokes owned minted key AND reports no-new-key copy.
    {
      const shownBoxes: BindMessageBoxOptions[] = [];
      const calls: Array<{ method: string; url: string }> = [];
      const coord = new BindCoordinator({
        platform: 'linux',
        imcodesHome: path.join(tempRoot, 'home-no-manual-cmd'),
        resourcesPath: path.join(tempRoot, 'missing-resources'),
        plistPath,
        env: { PATH: '' },
        hostname: () => 'box-no-cmd',
        getCurrentTrustedOrigin: () => origin,
        onDidNavigateTrustedOrigin: () => () => {},
        showMessageBox: async (box) => {
          shownBoxes.push(box);
          return { response: 0 };
        },
        showNotification: () => {},
        probeSystemTmux: () => true,
        fetch: wrapLegacyMintFetch(async (url: string, init?: RequestInit) => {
          const method = (init?.method ?? 'GET').toUpperCase();
          calls.push({ method, url: new URL(url).pathname });
          if (method === 'POST') {
            return Response.json({ id: 'k_no_manual', apiKey: 'deck_no_manual' }, { status: 201 });
          }
          return new Response('{}', { status: 200 });
        }),
        runCli: async () => ({ status: null, signal: 'SIGTERM', timedOut: true, stdout: '', stderr: 'timed out' }),
      });

      const out = await coord.maybeBind(origin, cookies);
      expect(out.status).toBe('failed');
      expect(out.error?.kind).toBe('cli_failed_uncertain');
      expect(out.error?.manualCommand).toBeUndefined();
      expect(calls).toEqual([
        { method: 'POST', url: SHARED_USER_API_KEYS_ROUTE },
        { method: 'DELETE', url: `${SHARED_USER_API_KEYS_ROUTE}/k_no_manual` },
      ]);
      expect(shownBoxes[0]?.message).toContain('cleanup of the temporary bind key was attempted');
      expect(shownBoxes[0]?.message).not.toContain('no new API key was created');
      expect(shownBoxes[0]?.detail).toContain('revoke unused keys');
    }

    // 4. Ephemeral bind cli_failed_uncertain never emits DELETE and never claims a minted API key was kept.
    {
      const shownBoxes: BindMessageBoxOptions[] = [];
      const calls: Array<{ method: string; url: string }> = [];
      const coord = new BindCoordinator({
        platform: 'linux',
        imcodesHome: path.join(tempRoot, 'home-ephemeral-uncertain'),
        resourcesPath,
        plistPath,
        hostname: () => 'box-ephemeral-uncertain',
        getCurrentTrustedOrigin: () => origin,
        onDidNavigateTrustedOrigin: () => () => {},
        showMessageBox: async (box) => {
          shownBoxes.push(box);
          return { response: 0 };
        },
        showNotification: () => {},
        probeSystemTmux: () => true,
        fetch: (async (input: string | URL | Request, init?: RequestInit) => {
          const method = (init?.method ?? 'GET').toUpperCase();
          const pathname = new URL(String(input)).pathname;
          calls.push({ method, url: pathname });
          if (pathname === SHARED_EPHEMERAL_BIND_TOKEN_ROUTE && method === 'POST') {
            return Response.json({ token: 'eyJephemeral_uncertain', expiresAt: Date.now() + 600_000 });
          }
          throw new Error(`Unexpected ${method} ${pathname}`);
        }) as typeof globalThis.fetch,
        runCli: async () => ({ status: null, signal: 'SIGTERM', timedOut: true, stdout: '', stderr: 'timed out' }),
      });

      const out = await coord.maybeBind(origin, cookies);
      expect(out.status).toBe('failed');
      expect(out.error?.kind).toBe('cli_failed_uncertain');
      expect(calls).toEqual([{ method: 'POST', url: SHARED_EPHEMERAL_BIND_TOKEN_ROUTE }]);
      expect(shownBoxes[0]?.message).toContain('no new API key was created');
      expect(shownBoxes[0]?.detail).not.toContain('revoke unused keys');
    }
  });

  it('revokes owned minted keys if cancelled during second probeSystemTmux after Retry, while preserving normal Retry and never revoking shared keys', async () => {
    const origin = 'https://retry-cancel.im.codes';
    const cookies = createFakeCookies({
      [origin]: [
        { name: COOKIE_SESSION, value: 'jwt-retry-cancel' },
        { name: COOKIE_CSRF, value: 'csrf-retry-cancel' },
      ],
    });

    // 1. Legacy minted key cancelled during second probeSystemTmux (dispose & logout) -> 1 bounded DELETE, 1 CLI launch, status 'failed'
    for (const reason of ['dispose', 'logout'] as const) {
      const fetchCalls: Array<{ method: string; url: string }> = [];
      let probeCount = 0;
      let cliCount = 0;
      const imcodesHome = path.join(tempRoot, `home-retry-cancel-${reason}`);
      mkdirSync(imcodesHome, { recursive: true });

      const coord = new BindCoordinator({
        platform: 'linux',
        imcodesHome,
        resourcesPath: path.join(tempRoot, 'missing-resources'),
        plistPath,
        env: { PATH: '' },
        hostname: () => `box-retry-${reason}`,
        getCurrentTrustedOrigin: () => origin,
        onDidNavigateTrustedOrigin: () => () => {},
        showMessageBox: async () => {
          throw new Error('showMessageBox must not run');
        },
        showNotification: () => {},
        createPromptWindow: () => {
          const wEmitter = new EventEmitter();
          const wWc = Object.assign(new EventEmitter(), { setWindowOpenHandler: vi.fn() });
          return {
            isDestroyed: () => false,
            close: () => wEmitter.emit('closed'),
            on: (ev, fn) => wEmitter.on(ev, fn),
            loadURL: () => {
              queueMicrotask(() => {
                wWc.emit('will-navigate', { preventDefault: () => {} }, `${BIND_FAILURE_PROMPT_ORIGIN}/retry`);
              });
            },
            webContents: wWc,
          };
        },
        probeSystemTmux: async () => {
          probeCount += 1;
          if (probeCount === 2) {
            if (reason === 'dispose') {
              coord.dispose();
            } else {
              coord.clearAskedState(origin);
            }
          }
          return true;
        },
        fetch: wrapLegacyMintFetch(async (url: string, init?: RequestInit) => {
          const method = (init?.method ?? 'GET').toUpperCase();
          fetchCalls.push({ method, url: new URL(url).pathname });
          if (method === 'POST') {
            return Response.json({ id: `k_retry_${reason}`, apiKey: `deck_retry_${reason}` }, { status: 201 });
          }
          return new Response('{}', { status: 200 });
        }),
        runCli: async () => {
          cliCount += 1;
          return {
            status: null,
            signal: null,
            timedOut: false,
            spawned: false,
            stdout: '',
            stderr: '',
            error: Object.assign(new Error('spawn EACCES'), { code: 'EACCES' }),
          };
        },
      });

      const out = await coord.maybeBind(origin, cookies);
      expect(out.status, reason).toBe('failed');
      expect(probeCount, reason).toBe(2);
      expect(cliCount, reason).toBe(1);
      expect(fetchCalls, reason).toEqual([
        { method: 'POST', url: SHARED_USER_API_KEYS_ROUTE },
        { method: 'DELETE', url: `${SHARED_USER_API_KEYS_ROUTE}/k_retry_${reason}` },
      ]);
    }

    // 2. Normal Retry control -> 1 POST, 2 probes, 2 CLI launches, bound + 1 bounded DELETE
    {
      const fetchCalls: Array<{ method: string; url: string }> = [];
      let probeCount = 0;
      let cliCount = 0;
      const imcodesHome = path.join(tempRoot, 'home-retry-normal-ctrl');
      mkdirSync(imcodesHome, { recursive: true });
      const coord = new BindCoordinator({
        platform: 'linux',
        imcodesHome,
        resourcesPath: path.join(tempRoot, 'missing-resources'),
        plistPath,
        env: { PATH: '' },
        hostname: () => 'box-retry-ok',
        getCurrentTrustedOrigin: () => origin,
        onDidNavigateTrustedOrigin: () => () => {},
        showMessageBox: async () => ({ response: 0 }),
        showNotification: () => {},
        createPromptWindow: () => {
          const wEmitter = new EventEmitter();
          const wWc = Object.assign(new EventEmitter(), { setWindowOpenHandler: vi.fn() });
          return {
            isDestroyed: () => false,
            close: () => wEmitter.emit('closed'),
            on: (ev, fn) => wEmitter.on(ev, fn),
            loadURL: () => {
              queueMicrotask(() => {
                wWc.emit('will-navigate', { preventDefault: () => {} }, `${BIND_FAILURE_PROMPT_ORIGIN}/retry`);
              });
            },
            webContents: wWc,
          };
        },
        probeSystemTmux: async () => {
          probeCount += 1;
          return true;
        },
        fetch: wrapLegacyMintFetch(async (url: string, init?: RequestInit) => {
          const method = (init?.method ?? 'GET').toUpperCase();
          fetchCalls.push({ method, url: new URL(url).pathname });
          if (method === 'POST') {
            return Response.json({ id: 'k_retry_ok', apiKey: 'deck_retry_ok' }, { status: 201 });
          }
          return new Response('{}', { status: 200 });
        }),
        runCli: async () => {
          cliCount += 1;
          if (cliCount === 1) {
            return {
              status: null,
              signal: null,
              timedOut: false,
              spawned: false,
              stdout: '',
              stderr: '',
              error: Object.assign(new Error('spawn EACCES'), { code: 'EACCES' }),
            };
          }
          return { status: 0, signal: null, timedOut: false, stdout: 'Bound', stderr: '' };
        },
      });
      const out = await coord.maybeBind(origin, cookies);
      expect(out).toEqual({ status: 'bound' });
      expect(probeCount).toBe(2);
      expect(cliCount).toBe(2);
      expect(fetchCalls).toEqual([
        { method: 'POST', url: SHARED_USER_API_KEYS_ROUTE },
        { method: 'DELETE', url: `${SHARED_USER_API_KEYS_ROUTE}/k_retry_ok` },
      ]);
    }

    // 3. Shared reused key cancelled during second probeSystemTmux -> NEVER issues POST or DELETE
    for (const reason of ['dispose', 'logout'] as const) {
      const fetchCalls: Array<{ method: string; url: string }> = [];
      let probeCount = 0;
      let cliCount = 0;
      const imcodesHome = path.join(tempRoot, `home-retry-shared-${reason}`);
      mkdirSync(imcodesHome, { recursive: true });
      const coord = new BindCoordinator({
        platform: 'linux',
        imcodesHome,
        resourcesPath: path.join(tempRoot, 'missing-resources'),
        plistPath,
        env: { PATH: '' },
        hostname: () => `box-shared-${reason}`,
        getCurrentTrustedOrigin: () => origin,
        onDidNavigateTrustedOrigin: () => () => {},
        showMessageBox: async () => ({ response: 0 }),
        showNotification: () => {},
        createPromptWindow: () => {
          const wEmitter = new EventEmitter();
          const wWc = Object.assign(new EventEmitter(), { setWindowOpenHandler: vi.fn() });
          return {
            isDestroyed: () => false,
            close: () => wEmitter.emit('closed'),
            on: (ev, fn) => wEmitter.on(ev, fn),
            loadURL: () => {
              queueMicrotask(() => {
                wWc.emit('will-navigate', { preventDefault: () => {} }, `${BIND_FAILURE_PROMPT_ORIGIN}/retry`);
              });
            },
            webContents: wWc,
          };
        },
        probeSystemTmux: async () => {
          probeCount += 1;
          if (probeCount === 2) {
            if (reason === 'dispose') {
              coord.dispose();
            } else {
              coord.clearAskedState(origin);
            }
          }
          return true;
        },
        fetch: (async (input: string | URL | Request, init?: RequestInit) => {
          const method = (init?.method ?? 'GET').toUpperCase();
          const pathname = new URL(String(input)).pathname;
          fetchCalls.push({ method, url: pathname });
          if (pathname === SHARED_EPHEMERAL_BIND_TOKEN_ROUTE) return new Response(null, { status: 404 });
          if (pathname === SHARED_USER_API_KEYS_ROUTE && method === 'GET') {
            return Response.json({
              keys: [{ id: 'k-shared-retry', label: 'web', revokedAt: null, scope: 'bind_only', canCopyBindCommand: true }],
            });
          }
          if (pathname === `${SHARED_USER_API_KEYS_ROUTE}/k-shared-retry/bind-credential`) {
            return Response.json({ id: 'k-shared-retry', apiKey: 'deck_shared_retry' });
          }
          throw new Error(`Unexpected ${method} ${pathname}`);
        }) as typeof globalThis.fetch,
        runCli: async () => {
          cliCount += 1;
          return {
            status: null,
            signal: null,
            timedOut: false,
            spawned: false,
            stdout: '',
            stderr: '',
            error: Object.assign(new Error('spawn EACCES'), { code: 'EACCES' }),
          };
        },
      });
      const out = await coord.maybeBind(origin, cookies);
      expect(out.status, reason).toBe('failed');
      expect(probeCount, reason).toBe(2);
      expect(cliCount, reason).toBe(1);
      expect(fetchCalls, reason).toEqual([
        { method: 'POST', url: SHARED_EPHEMERAL_BIND_TOKEN_ROUTE },
        { method: 'GET', url: SHARED_USER_API_KEYS_ROUTE },
        { method: 'GET', url: `${SHARED_USER_API_KEYS_ROUTE}/k-shared-retry/bind-credential` },
      ]);
    }
  });

  it('loads shared/api-key-bind.ts cleanly when it transitively imports a JSON module', () => {
    const resolved = loadSharedApiKeyBindFromSharedTs();
    expect(resolved).toEqual({
      API_KEY_SCOPE_BIND_ONLY: SHARED_API_KEY_SCOPE_BIND_ONLY,
      EPHEMERAL_BIND_TOKEN_ROUTE: SHARED_EPHEMERAL_BIND_TOKEN_ROUTE,
      USER_API_KEYS_ROUTE: SHARED_USER_API_KEYS_ROUTE,
    });

    const dir = mkdtempSync(path.join(os.tmpdir(), 'imcodes-pc-app-json-import-'));
    try {
      const jsonPath = path.join(dir, 'endpoints.json');
      const helperPath = path.join(dir, 'helper.ts');
      const entryPath = path.join(dir, 'api-key-bind.ts');
      writeFileSync(jsonPath, JSON.stringify({ scope: 'bind_only_test' }), 'utf8');
      writeFileSync(
        helperPath,
        "import data from './endpoints.json' with { type: 'json' };\nexport const SCOPE = data.scope;\n",
        'utf8',
      );
      writeFileSync(
        entryPath,
        [
          "import { SCOPE } from './helper.js';",
          'export const API_KEY_SCOPE_BIND_ONLY = SCOPE;',
          "export const EPHEMERAL_BIND_TOKEN_ROUTE = '/api/bind-token';",
          "export const USER_API_KEYS_ROUTE = '/api/user/api-keys';",
        ].join('\n'),
        'utf8',
      );
      expect(loadSharedApiKeyBindFromSharedTs(entryPath)).toEqual({
        API_KEY_SCOPE_BIND_ONLY: 'bind_only_test',
        EPHEMERAL_BIND_TOKEN_ROUTE: '/api/bind-token',
        USER_API_KEYS_ROUTE: '/api/user/api-keys',
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('PC App same-origin binding ownership detection', () => {
  const origin = 'https://srv.example.com';

  function makeJwt(sub: string): string {
    const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(JSON.stringify({ sub })).toString('base64url');
    return `${header}.${payload}.sig`;
  }

  function writeLocalServerJson(imcodesHome: string, overrides?: Partial<{ serverId: string; workerUrl: string; serverName: string }>) {
    mkdirSync(imcodesHome, { recursive: true });
    writeFileSync(
      path.join(imcodesHome, 'server.json'),
      JSON.stringify({
        serverId: 'srv-local-1',
        token: 'tok-old',
        workerUrl: origin,
        serverName: 'My Mac',
        boundAt: 1000,
        ...overrides,
      }),
      'utf8',
    );
  }

  function makeBaseDeps(opts: {
    imcodesHome: string;
    keptBindingStorePath?: string;
    fetch: typeof globalThis.fetch;
    showMessageBox?: (opts: BindMessageBoxOptions) => Promise<{ response: number }>;
    runCli?: (command: string, args: string[], options: unknown) => Promise<CliRunResult>;
  }) {
    return {
      platform: 'darwin' as const,
      imcodesHome: opts.imcodesHome,
      keptBindingStorePath: opts.keptBindingStorePath,
      plistPath: path.join(opts.imcodesHome, 'missing.plist'),
      getCurrentTrustedOrigin: () => origin,
      onDidNavigateTrustedOrigin: () => () => {},
      fetch: opts.fetch,
      showMessageBox: opts.showMessageBox ?? (async () => ({ response: 0 })),
      showNotification: () => {},
      runCli: (opts.runCli ?? (async () => ({ status: 0, signal: null, timedOut: false, spawned: true, stdout: '', stderr: '' }))) as any,
      imcodesBinPath: '/usr/local/bin/imcodes',
      probeSystemTmux: () => true,
    };
  }

  it('silently keeps existing binding when GET /api/server confirms ownership (isOwner !== false)', async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'imcodes-own-ok-'));
    try {
      writeLocalServerJson(home);
      const showMessageBox = vi.fn(async () => ({ response: 1 }));
      const fetchCalls: string[] = [];
      const coord = new BindCoordinator(makeBaseDeps({
        imcodesHome: home,
        showMessageBox,
        fetch: (async (input: string | URL | Request) => {
          fetchCalls.push(String(input));
          return Response.json({
            servers: [{ id: 'srv-local-1', name: 'My Mac', isOwner: true }],
          });
        }) as typeof globalThis.fetch,
      }));
      const cookies = createFakeCookies({
        [origin]: [
          { name: COOKIE_SESSION, value: makeJwt('user-a'), domain: 'srv.example.com', path: '/', secure: true },
          { name: COOKIE_CSRF, value: 'csrf-a', domain: 'srv.example.com', path: '/', secure: true },
        ],
      });
      const out = await coord.maybeBind(origin, cookies);
      expect(out.status).toBe('kept_existing');
      expect(fetchCalls).toEqual([`${origin}/api/server`]);
      expect(showMessageBox).not.toHaveBeenCalled();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('prompts with accountMismatch dialog when device is deleted (empty list) or non-owner (isOwner: false), and re-binds on Replace', async () => {
    for (const [label, servers] of [
      ['deleted', []],
      ['shared_non_owner', [{ id: 'srv-local-1', name: 'My Mac', isOwner: false }]],
    ] as const) {
      const home = mkdtempSync(path.join(os.tmpdir(), `imcodes-own-${label}-`));
      try {
        writeLocalServerJson(home);
        const prompts: BindMessageBoxOptions[] = [];
        const runCli = vi.fn(async () => ({ status: 0, signal: null, timedOut: false, spawned: true, stdout: '', stderr: '' }));
        const coord = new BindCoordinator(makeBaseDeps({
          imcodesHome: home,
          showMessageBox: async (msg) => {
            prompts.push(msg);
            return { response: 1 };
          },
          runCli,
          fetch: (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(String(input));
            const method = (init?.method ?? 'GET').toUpperCase();
            if (url.pathname === '/api/server' && method === 'GET') {
              return Response.json({ servers });
            }
            if (url.pathname === SHARED_EPHEMERAL_BIND_TOKEN_ROUTE && method === 'POST') {
              return Response.json({ token: 'eph-tok-1', id: 'key-1', expiresAt: Date.now() + 300_000 });
            }
            throw new Error(`Unexpected ${method} ${url.pathname}`);
          }) as typeof globalThis.fetch,
        }));
        const cookies = createFakeCookies({
          [origin]: [
            { name: COOKIE_SESSION, value: makeJwt('user-b'), domain: 'srv.example.com', path: '/', secure: true },
            { name: COOKIE_CSRF, value: 'csrf-b', domain: 'srv.example.com', path: '/', secure: true },
          ],
        });
        const out = await coord.maybeBind(origin, cookies);
        expect(out.status, label).toBe('bound');
        expect(prompts, label).toHaveLength(1);
        expect(prompts[0]!.title, label).toBe('Re-bind This Machine to Current Account?');
        expect(prompts[0]!.message, label).toContain('different account or a removed device');
        expect(prompts[0]!.detail, label).toContain(origin);
        expect(runCli, label).toHaveBeenCalledTimes(1);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    }
  });

  it('persists Keep Existing per-account/per-serverId and still prompts a different account after restart', async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'imcodes-own-persist-'));
    const keptPath = path.join(home, 'kept-bindings.json');
    try {
      writeLocalServerJson(home, { serverId: 'srv-old-owner' });
      const fetchServers = (async () => Response.json({ servers: [] })) as typeof globalThis.fetch;
      const promptsB: BindMessageBoxOptions[] = [];
      const coordB = new BindCoordinator(makeBaseDeps({
        imcodesHome: home,
        keptBindingStorePath: keptPath,
        fetch: fetchServers,
        showMessageBox: async (msg) => {
          promptsB.push(msg);
          return { response: 0 };
        },
      }));
      const cookiesB = createFakeCookies({
        [origin]: [
          { name: COOKIE_SESSION, value: makeJwt('user-b'), domain: 'srv.example.com', path: '/', secure: true },
          { name: COOKIE_CSRF, value: 'csrf-b', domain: 'srv.example.com', path: '/', secure: true },
        ],
      });
      expect((await coordB.maybeBind(origin, cookiesB)).status).toBe('kept_existing');
      expect(promptsB).toHaveLength(1);

      // Restart with same User B -> suppressed by persisted kept binding.
      const promptsB2: BindMessageBoxOptions[] = [];
      const coordB2 = new BindCoordinator(makeBaseDeps({
        imcodesHome: home,
        keptBindingStorePath: keptPath,
        fetch: fetchServers,
        showMessageBox: async (msg) => {
          promptsB2.push(msg);
          return { response: 0 };
        },
      }));
      expect((await coordB2.maybeBind(origin, cookiesB)).status).toBe('already_asked');
      expect(promptsB2).toHaveLength(0);

      // Restart with different User C -> MUST still prompt User C.
      const promptsC: BindMessageBoxOptions[] = [];
      const coordC = new BindCoordinator(makeBaseDeps({
        imcodesHome: home,
        keptBindingStorePath: keptPath,
        fetch: fetchServers,
        showMessageBox: async (msg) => {
          promptsC.push(msg);
          return { response: 0 };
        },
      }));
      const cookiesC = createFakeCookies({
        [origin]: [
          { name: COOKIE_SESSION, value: makeJwt('user-c'), domain: 'srv.example.com', path: '/', secure: true },
          { name: COOKIE_CSRF, value: 'csrf-c', domain: 'srv.example.com', path: '/', secure: true },
        ],
      });
      expect((await coordC.maybeBind(origin, cookiesC)).status).toBe('kept_existing');
      expect(promptsC).toHaveLength(1);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('fails safe to kept_existing on indeterminate /api/server responses (network error, 500, 404, 401, malformed JSON)', async () => {
    const cases: Array<[string, () => Promise<Response>]> = [
      ['network_error', async () => { throw new Error('ECONNREFUSED'); }],
      ['http_500', async () => new Response('boom', { status: 500 })],
      ['http_404', async () => new Response('not found', { status: 404 })],
      ['http_401', async () => new Response('unauthorized', { status: 401 })],
      ['malformed_json', async () => new Response('not-json', { status: 200, headers: { 'content-type': 'application/json' } })],
      ['missing_servers_array', async () => Response.json({ ok: true })],
    ];
    for (const [label, respond] of cases) {
      const home = mkdtempSync(path.join(os.tmpdir(), `imcodes-own-indet-${label}-`));
      try {
        writeLocalServerJson(home);
        const showMessageBox = vi.fn(async () => ({ response: 1 }));
        const coord = new BindCoordinator(makeBaseDeps({
          imcodesHome: home,
          showMessageBox,
          fetch: respond as unknown as typeof globalThis.fetch,
        }));
        const cookies = createFakeCookies({
          [origin]: [
            { name: COOKIE_SESSION, value: makeJwt('user-a'), domain: 'srv.example.com', path: '/', secure: true },
            { name: COOKIE_CSRF, value: 'csrf-a', domain: 'srv.example.com', path: '/', secure: true },
          ],
        });
        expect((await coord.maybeBind(origin, cookies)).status, label).toBe('kept_existing');
        expect(showMessageBox, label).not.toHaveBeenCalled();
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    }
  });

  it('treats missing/empty serverId in local server.json as unowned and prompts without calling /api/server', async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'imcodes-own-missing-id-'));
    try {
      writeLocalServerJson(home, { serverId: '   ' });
      const fetchSpy = vi.fn(async () => Response.json({ servers: [] }));
      const showMessageBox = vi.fn(async () => ({ response: 0 }));
      const coord = new BindCoordinator(makeBaseDeps({
        imcodesHome: home,
        showMessageBox,
        fetch: fetchSpy as unknown as typeof globalThis.fetch,
      }));
      const cookies = createFakeCookies({
        [origin]: [
          { name: COOKIE_SESSION, value: makeJwt('user-a'), domain: 'srv.example.com', path: '/', secure: true },
          { name: COOKIE_CSRF, value: 'csrf-a', domain: 'srv.example.com', path: '/', secure: true },
        ],
      });
      expect((await coord.maybeBind(origin, cookies)).status).toBe('kept_existing');
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(showMessageBox).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('aborts cleanly with zero stale dialog when user logs out or switches origin during in-flight ownership probe', async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'imcodes-own-race-'));
    try {
      writeLocalServerJson(home);
      let resolveProbe!: (r: Response) => void;
      let markEntered!: () => void;
      const entered = new Promise<void>((resolve) => { markEntered = resolve; });
      const showMessageBox = vi.fn(async () => ({ response: 1 }));
      let currentOrigin = origin;
      const coord = new BindCoordinator({
        ...makeBaseDeps({
          imcodesHome: home,
          showMessageBox,
          fetch: (() => {
            markEntered();
            return new Promise<Response>((resolve) => { resolveProbe = resolve; });
          }) as typeof globalThis.fetch,
        }),
        getCurrentTrustedOrigin: () => currentOrigin,
      });
      const cookies = createFakeCookies({
        [origin]: [
          { name: COOKIE_SESSION, value: makeJwt('user-b'), domain: 'srv.example.com', path: '/', secure: true },
          { name: COOKIE_CSRF, value: 'csrf-b', domain: 'srv.example.com', path: '/', secure: true },
        ],
      });
      const pending = coord.maybeBind(origin, cookies);
      await entered;
      currentOrigin = 'https://other.example.com';
      coord.clearAskedState(origin);
      resolveProbe(Response.json({ servers: [] }));
      const out = await pending;
      expect(out.status).toBe('failed');
      expect(showMessageBox).not.toHaveBeenCalled();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('scopes same-origin mismatch suppression per (origin, account, serverId) on the same coordinator instance', async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'imcodes-own-same-inst-'));
    const keptPath = path.join(home, 'kept-bindings.json');
    try {
      const prompts: BindMessageBoxOptions[] = [];
      let nextResponse = 0;
      const coord = new BindCoordinator(makeBaseDeps({
        imcodesHome: home,
        keptBindingStorePath: keptPath,
        showMessageBox: async (msg) => {
          prompts.push(msg);
          return { response: nextResponse };
        },
        fetch: (async (input: string | URL | Request, init?: RequestInit) => {
          const url = new URL(String(input));
          const method = (init?.method ?? 'GET').toUpperCase();
          if (url.pathname === '/api/server' && method === 'GET') {
            return Response.json({ servers: [] });
          }
          if (url.pathname === SHARED_EPHEMERAL_BIND_TOKEN_ROUTE && method === 'POST') {
            return Response.json({ token: 'eph-tok-2', id: 'key-2', expiresAt: Date.now() + 300_000 });
          }
          throw new Error(`Unexpected ${method} ${url.pathname}`);
        }) as typeof globalThis.fetch,
      }));
      const cookies = createFakeCookies({
        [origin]: [
          { name: COOKIE_SESSION, value: makeJwt('user-b'), domain: 'srv.example.com', path: '/', secure: true },
          { name: COOKIE_CSRF, value: 'csrf-b', domain: 'srv.example.com', path: '/', secure: true },
        ],
      });

      writeLocalServerJson(home, { serverId: 'first' });
      expect((await coord.maybeBind(origin, cookies)).status).toBe('kept_existing');
      expect((await coord.maybeBind(origin, cookies)).status).toBe('already_asked');
      expect(prompts).toHaveLength(1);

      // Different serverId with the same login MUST prompt again.
      writeLocalServerJson(home, { serverId: 'second' });
      expect((await coord.maybeBind(origin, cookies)).status).toBe('kept_existing');
      expect(prompts).toHaveLength(2);

      // Accepting Replace clears suppression so a later deleted device prompts again.
      nextResponse = 1;
      writeLocalServerJson(home, { serverId: 'second' });
      expect((await coord.maybeBind(origin, cookies)).status).toBe('already_asked');
      writeLocalServerJson(home, { serverId: 'third' });
      expect((await coord.maybeBind(origin, cookies)).status).toBe('bound');
      expect(prompts).toHaveLength(3);
      nextResponse = 0;
      expect((await coord.maybeBind(origin, cookies)).status).toBe('kept_existing');
      expect(prompts).toHaveLength(4);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('waits for pending session verification on mid-probe account switch (no stale B dialog; reruns C cleanly)', async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'imcodes-own-switch-probe-'));
    try {
      writeLocalServerJson(home, { serverId: 'srv-local-1' });
      const prompts: BindMessageBoxOptions[] = [];
      let resolveBProbe!: (r: Response) => void;
      let markBEntered!: () => void;
      const bEntered = new Promise<void>((resolve) => { markBEntered = resolve; });
      let resolveCProbeDone!: () => void;
      const cProbeDone = new Promise<void>((resolve) => { resolveCProbeDone = resolve; });
      let fetchCount = 0;

      const cookies = createFakeCookies({
        [origin]: [
          { name: COOKIE_SESSION, value: makeJwt('user-b'), domain: 'srv.example.com', path: '/', secure: true },
          { name: COOKIE_CSRF, value: 'csrf-b', domain: 'srv.example.com', path: '/', secure: true },
        ],
      });
      const origGet = cookies.get.bind(cookies);
      let pauseNextSessionGet = false;
      let releaseVerify!: () => void;
      let markVerifyStarted!: () => void;
      const verifyStarted = new Promise<void>((resolve) => { markVerifyStarted = resolve; });
      cookies.get = async (filter) => {
        if (pauseNextSessionGet && filter.name === COOKIE_SESSION) {
          pauseNextSessionGet = false;
          markVerifyStarted();
          await new Promise<void>((resolve) => { releaseVerify = resolve; });
        }
        return origGet(filter);
      };

      const coord = new BindCoordinator(makeBaseDeps({
        imcodesHome: home,
        showMessageBox: async (msg) => {
          prompts.push(msg);
          return { response: 0 };
        },
        fetch: (async (_input: string | URL | Request, init?: RequestInit) => {
          fetchCount += 1;
          const cookieHeader = String((init?.headers as Record<string, string>)?.cookie ?? '');
          if (cookieHeader.includes(makeJwt('user-b'))) {
            markBEntered();
            return new Promise<Response>((resolve) => { resolveBProbe = resolve; });
          }
          const res = Response.json({
            servers: [{ id: 'srv-local-1', name: 'My Mac', isOwner: true }],
          });
          resolveCProbeDone();
          return res;
        }) as typeof globalThis.fetch,
      }));
      coord.attachCookies(cookies);

      const pendingB = coord.maybeBind(origin, cookies);
      await bEntered;

      // Switch cookie to User C while B's probe is still in-flight, pausing verification read.
      pauseNextSessionGet = true;
      cookies.setCookies(origin, [
        { name: COOKIE_SESSION, value: makeJwt('user-c'), domain: 'srv.example.com', path: '/', secure: true },
        { name: COOKIE_CSRF, value: 'csrf-c', domain: 'srv.example.com', path: '/', secure: true },
      ]);
      cookies.emitChanged({ name: COOKIE_SESSION, value: makeJwt('user-c'), domain: 'srv.example.com', path: '/', secure: true }, false, 'explicit');
      await verifyStarted;

      // Resolve B's empty list BEFORE verification completes -> must wait for verify, never show B's dialog.
      resolveBProbe(Response.json({ servers: [] }));
      try {
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(prompts).toHaveLength(0);
        expect(coord.isInFlight(origin)).toBe(true);
        expect(fetchCount).toBe(1);
      } finally {
        releaseVerify();
      }
      expect((await pendingB).status).toBe('failed');
      await cProbeDone;
      await vi.waitFor(() => expect(coord.isInFlight(origin)).toBe(false));
      expect(fetchCount).toBe(2);
      expect(prompts).toHaveLength(0);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('reruns C after explicit logout + new C login during B probe, prompting only C', async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'imcodes-own-logout-c-probe-'));
    try {
      writeLocalServerJson(home, { serverId: 'srv-local-1' });
      const prompts: BindMessageBoxOptions[] = [];
      let resolveBProbe!: (r: Response) => void;
      let markBEntered!: () => void;
      const bEntered = new Promise<void>((resolve) => { markBEntered = resolve; });
      let resolveCPrompted!: () => void;
      const cPrompted = new Promise<void>((resolve) => { resolveCPrompted = resolve; });
      let fetchCount = 0;

      const cookies = createFakeCookies({
        [origin]: [
          { name: COOKIE_SESSION, value: makeJwt('user-b'), domain: 'srv.example.com', path: '/', secure: true },
          { name: COOKIE_CSRF, value: 'csrf-b', domain: 'srv.example.com', path: '/', secure: true },
        ],
      });
      const coord = new BindCoordinator(makeBaseDeps({
        imcodesHome: home,
        showMessageBox: async (msg) => {
          prompts.push(msg);
          resolveCPrompted();
          return { response: 0 };
        },
        fetch: (async (_input: string | URL | Request, init?: RequestInit) => {
          fetchCount += 1;
          const cookieHeader = String((init?.headers as Record<string, string>)?.cookie ?? '');
          if (cookieHeader.includes(makeJwt('user-b'))) {
            markBEntered();
            return new Promise<Response>((resolve) => { resolveBProbe = resolve; });
          }
          return Response.json({ servers: [] });
        }) as typeof globalThis.fetch,
      }));
      coord.attachCookies(cookies);

      const pendingB = coord.maybeBind(origin, cookies);
      await bEntered;

      // Explicit logout removes B, then C's session + CSRF arrive while B is still in-flight.
      cookies.setCookies(origin, []);
      cookies.emitChanged({ name: COOKIE_SESSION, domain: 'srv.example.com', path: '/', secure: true }, true, 'explicit');
      cookies.setCookies(origin, [
        { name: COOKIE_SESSION, value: makeJwt('user-c'), domain: 'srv.example.com', path: '/', secure: true },
        { name: COOKIE_CSRF, value: 'csrf-c', domain: 'srv.example.com', path: '/', secure: true },
      ]);
      cookies.emitChanged({ name: COOKIE_SESSION, value: makeJwt('user-c'), domain: 'srv.example.com', path: '/', secure: true }, false, 'explicit');
      cookies.emitChanged({ name: COOKIE_CSRF, value: 'csrf-c', domain: 'srv.example.com', path: '/', secure: true }, false, 'explicit');

      resolveBProbe(Response.json({ servers: [] }));
      expect((await pendingB).status).toBe('failed');
      await cPrompted;
      await vi.waitFor(() => expect(coord.isInFlight(origin)).toBe(false));
      expect(fetchCount).toBe(2);
      expect(prompts).toHaveLength(1);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('does not rerun on same-account overwrite renewal or pure logout during an in-flight probe', async () => {
    // Same-account overwrite renewal.
    const homeRenew = mkdtempSync(path.join(os.tmpdir(), 'imcodes-own-renew-probe-'));
    try {
      writeLocalServerJson(homeRenew, { serverId: 'srv-local-1' });
      let resolveProbe!: (r: Response) => void;
      let markEntered!: () => void;
      const entered = new Promise<void>((resolve) => { markEntered = resolve; });
      let fetchCount = 0;
      const prompts: BindMessageBoxOptions[] = [];
      const jwtB1 = makeJwt('user-b');
      const jwtB2 = `${jwtB1.slice(0, -3)}sig2`;
      const cookies = createFakeCookies({
        [origin]: [
          { name: COOKIE_SESSION, value: jwtB1, domain: 'srv.example.com', path: '/', secure: true },
          { name: COOKIE_CSRF, value: 'csrf-b', domain: 'srv.example.com', path: '/', secure: true },
        ],
      });
      const coord = new BindCoordinator(makeBaseDeps({
        imcodesHome: homeRenew,
        showMessageBox: async (msg) => {
          prompts.push(msg);
          return { response: 0 };
        },
        fetch: (async () => {
          fetchCount += 1;
          markEntered();
          return new Promise<Response>((resolve) => { resolveProbe = resolve; });
        }) as typeof globalThis.fetch,
      }));
      coord.attachCookies(cookies);

      const pending = coord.maybeBind(origin, cookies);
      await entered;
      cookies.emitChanged({ name: COOKIE_SESSION, domain: 'srv.example.com', path: '/', secure: true }, true, 'overwrite');
      cookies.setCookies(origin, [
        { name: COOKIE_SESSION, value: jwtB2, domain: 'srv.example.com', path: '/', secure: true },
        { name: COOKIE_CSRF, value: 'csrf-b', domain: 'srv.example.com', path: '/', secure: true },
      ]);
      cookies.emitChanged({ name: COOKIE_SESSION, value: jwtB2, domain: 'srv.example.com', path: '/', secure: true }, false, 'explicit');
      resolveProbe(Response.json({ servers: [{ id: 'srv-local-1', name: 'My Mac', isOwner: true }] }));
      expect((await pending).status).toBe('kept_existing');
      await new Promise((r) => setTimeout(r, 20));
      expect(fetchCount).toBe(1);
      expect(prompts).toHaveLength(0);
    } finally {
      rmSync(homeRenew, { recursive: true, force: true });
    }

    // Pure logout during in-flight probe.
    const homeLogout = mkdtempSync(path.join(os.tmpdir(), 'imcodes-own-pure-logout-'));
    try {
      writeLocalServerJson(homeLogout, { serverId: 'srv-local-1' });
      let resolveProbe!: (r: Response) => void;
      let markEntered!: () => void;
      const entered = new Promise<void>((resolve) => { markEntered = resolve; });
      let fetchCount = 0;
      const prompts: BindMessageBoxOptions[] = [];
      const cookies = createFakeCookies({
        [origin]: [
          { name: COOKIE_SESSION, value: makeJwt('user-b'), domain: 'srv.example.com', path: '/', secure: true },
          { name: COOKIE_CSRF, value: 'csrf-b', domain: 'srv.example.com', path: '/', secure: true },
        ],
      });
      const coord = new BindCoordinator(makeBaseDeps({
        imcodesHome: homeLogout,
        showMessageBox: async (msg) => {
          prompts.push(msg);
          return { response: 0 };
        },
        fetch: (async () => {
          fetchCount += 1;
          markEntered();
          return new Promise<Response>((resolve) => { resolveProbe = resolve; });
        }) as typeof globalThis.fetch,
      }));
      coord.attachCookies(cookies);

      const pending = coord.maybeBind(origin, cookies);
      await entered;
      cookies.setCookies(origin, []);
      cookies.emitChanged({ name: COOKIE_SESSION, domain: 'srv.example.com', path: '/', secure: true }, true, 'explicit');
      resolveProbe(Response.json({ servers: [] }));
      expect((await pending).status).toBe('failed');
      await new Promise((r) => setTimeout(r, 20));
      expect(fetchCount).toBe(1);
      expect(prompts).toHaveLength(0);
    } finally {
      rmSync(homeLogout, { recursive: true, force: true });
    }
  });
});
