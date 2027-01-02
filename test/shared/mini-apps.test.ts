import { describe, expect, it } from 'vitest';
import {
  MINI_APPS_API_PATH,
  MINI_APPS_ERROR_CODES,
  MINI_APPS_LIMITS,
  MINI_APPS_LOOPBACK_HOST,
  MINI_APPS_MANIFEST_VERSION,
  MINI_APPS_MCP_GROUP,
  MINI_APPS_MCP_TOOL,
  MINI_APPS_PORT_RANGE,
  MINI_APPS_STATES,
  MINI_APPS_WS_MESSAGE_TYPES,
  buildMiniAppLoopbackUrl,
  isSafeLoopbackOrigin,
  isSecretMiniAppEnvKey,
  isValidMiniAppId,
  isValidMiniAppPort,
  normalizeMiniAppManifest,
  sanitizeMiniAppStaticEnv,
  validateMiniAppHttpPath,
  validateMiniAppRelativeEntryPath,
} from '../../shared/mini-apps.js';

describe('shared/mini-apps contract', () => {
  it('defines canonical port range, host, states, errors, and identifiers', () => {
    expect(MINI_APPS_PORT_RANGE).toEqual({ MIN: 18400, MAX: 18999, COUNT: 600 });
    expect(MINI_APPS_PORT_RANGE.MAX - MINI_APPS_PORT_RANGE.MIN + 1).toBe(MINI_APPS_PORT_RANGE.COUNT);
    expect(MINI_APPS_LOOPBACK_HOST).toBe('127.0.0.1');
    expect(MINI_APPS_MANIFEST_VERSION).toBe(1);
    expect(MINI_APPS_API_PATH).toBe('/api/mini-apps');
    expect(MINI_APPS_MCP_TOOL).toBe('mini_apps_manage');
    expect(MINI_APPS_MCP_GROUP).toBe('mini-apps');
    expect(MINI_APPS_STATES).toEqual(['stopped', 'starting', 'healthy', 'unhealthy', 'crash_loop_backoff']);
    expect(MINI_APPS_ERROR_CODES).toContain('port_exhausted');
    expect(MINI_APPS_ERROR_CODES).toContain('symlink_escape');
    expect(MINI_APPS_WS_MESSAGE_TYPES.START).toBe('mini_apps.start');
    expect(MINI_APPS_WS_MESSAGE_TYPES.EVENT_PORT_CHANGED).toBe('mini_apps.port_changed');
    expect(buildMiniAppLoopbackUrl(18401)).toBe('http://127.0.0.1:18401');
  });

  it('validates appId strictly', () => {
    expect(isValidMiniAppId('ab')).toBe(true);
    expect(isValidMiniAppId('todo-tracker-01')).toBe(true);
    expect(isValidMiniAppId('a'.repeat(48))).toBe(true);

    expect(isValidMiniAppId('a')).toBe(false);
    expect(isValidMiniAppId('a'.repeat(49))).toBe(false);
    expect(isValidMiniAppId('-bad')).toBe(false);
    expect(isValidMiniAppId('Upper')).toBe(false);
    expect(isValidMiniAppId('has_underscore')).toBe(false);
    expect(isValidMiniAppId('../escape')).toBe(false);
    expect(isValidMiniAppId('foo/bar')).toBe(false);
    expect(isValidMiniAppId('foo.bar')).toBe(false);
    expect(isValidMiniAppId(123)).toBe(false);
  });

  it('validates ports within 18400-18999 inclusive', () => {
    expect(isValidMiniAppPort(18400)).toBe(true);
    expect(isValidMiniAppPort(18999)).toBe(true);
    expect(isValidMiniAppPort(18399)).toBe(false);
    expect(isValidMiniAppPort(19000)).toBe(false);
    expect(isValidMiniAppPort(18400.5)).toBe(false);
    expect(isValidMiniAppPort('18400')).toBe(false);
  });

  it('rejects traversal, absolute, drive-prefix, backslash, and control-char entry paths', () => {
    expect(validateMiniAppRelativeEntryPath('server.mjs')).toEqual({ ok: true, value: 'server.mjs' });
    expect(validateMiniAppRelativeEntryPath('static/index.html')).toEqual({ ok: true, value: 'static/index.html' });

    for (const bad of [
      '',
      ' server.mjs',
      'server.mjs ',
      '/etc/passwd',
      '\\windows\\system32\\cmd.exe',
      'C:\\Windows\\System32\\cmd.exe',
      'C:relative.mjs',
      '../escape.mjs',
      'sub/../../escape.mjs',
      './server.mjs',
      'a//b.mjs',
      'a\\b.mjs',
      'bad\0name.mjs',
      'bad\nname.mjs',
    ]) {
      expect(validateMiniAppRelativeEntryPath(bad).ok, `expected reject for ${JSON.stringify(bad)}`).toBe(false);
    }
  });

  it('strips secret, reserved, invalid, and excess static env entries', () => {
    expect(isSecretMiniAppEnvKey('IMCODES_DAEMON_TOKEN')).toBe(true);
    expect(isSecretMiniAppEnvKey('JWT_SIGNING_KEY')).toBe(true);
    expect(isSecretMiniAppEnvKey('ANTHROPIC_API_KEY')).toBe(true);
    expect(isSecretMiniAppEnvKey('FOO_SECRET')).toBe(true);
    expect(isSecretMiniAppEnvKey('DB_PASSWORD')).toBe(true);
    expect(isSecretMiniAppEnvKey('AWS_REGION')).toBe(true);
    expect(isSecretMiniAppEnvKey('APP_THEME')).toBe(false);

    const raw: Record<string, unknown> = {
      APP_THEME: 'light',
      LOG_LEVEL: 'info',
      IMCODES_DAEMON_TOKEN: 'leaked',
      JWT_SIGNING_KEY: 'leaked',
      ANTHROPIC_API_KEY: 'leaked',
      FOO_SECRET: 'leaked',
      HOST: '0.0.0.0',
      PORT: '9999',
      IMCODES_APP_ID: 'spoof',
      IMCODES_HOME: '/tmp/spoof',
      BAD_CTL: 'a\nb',
      NON_STR: 42,
      '1INVALID': 'x',
    };
    for (let i = 0; i < MINI_APPS_LIMITS.MAX_STATIC_ENV_ENTRIES + 5; i += 1) {
      raw[`CUSTOM_${i}`] = `v${i}`;
    }

    const { env, strippedKeys } = sanitizeMiniAppStaticEnv(raw);
    expect(Object.keys(env).length).toBe(MINI_APPS_LIMITS.MAX_STATIC_ENV_ENTRIES);
    expect(env.APP_THEME).toBe('light');
    expect(env.IMCODES_DAEMON_TOKEN).toBeUndefined();
    expect(env.HOST).toBeUndefined();
    expect(env.PORT).toBeUndefined();
    expect(env.IMCODES_HOME).toBeUndefined();
    expect(strippedKeys).toContain('IMCODES_DAEMON_TOKEN');
    expect(strippedKeys).toContain('JWT_SIGNING_KEY');
    expect(strippedKeys).toContain('ANTHROPIC_API_KEY');
    expect(strippedKeys).toContain('FOO_SECRET');
    expect(strippedKeys).toContain('HOST');
    expect(strippedKeys).toContain('BAD_CTL');
  });

  it('normalizes valid manifests and rejects invalid fields', () => {
    const ok = normalizeMiniAppManifest({
      id: 'notes-app',
      name: 'Notes App',
      port: 18420,
      autoStart: true,
      env: { APP_MODE: 'demo', FOO_SECRET: 'strip-me' },
    }, 1000);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.value).toMatchObject({
        manifestVersion: 1,
        id: 'notes-app',
        name: 'Notes App',
        version: '1.0.0',
        entry: 'server.mjs',
        port: 18420,
        healthPath: '/api/health',
        schemaPath: '/api/schema',
        autoStart: true,
        env: { APP_MODE: 'demo' },
        createdAt: 1000,
        updatedAt: 1000,
      });
    }

    expect(normalizeMiniAppManifest({ id: 'notes-app', name: 'X', manifestVersion: 99 }).ok).toBe(false);
    expect(normalizeMiniAppManifest({ id: 'BAD', name: 'X' }).ok).toBe(false);
    expect(normalizeMiniAppManifest({ id: 'notes-app', name: 'X', port: 1234 }).ok).toBe(false);
    expect(normalizeMiniAppManifest({ id: 'notes-app', name: 'X', entry: '../bad.mjs' }).ok).toBe(false);
    expect(validateMiniAppHttpPath('/api/health', '/api/health')).toEqual({ ok: true, value: '/api/health' });
    expect(validateMiniAppHttpPath('/api/health%20check', '/api/health')).toEqual({ ok: true, value: '/api/health%20check' });
    expect(validateMiniAppHttpPath('//evil.com', '/api/health').ok).toBe(false);
    expect(validateMiniAppHttpPath('/api/../secret', '/api/health').ok).toBe(false);
    expect(validateMiniAppHttpPath('/api/health?x=1', '/api/health').ok).toBe(false);
    expect(validateMiniAppHttpPath('/api/health#frag', '/api/health').ok).toBe(false);
    expect(validateMiniAppHttpPath('/health check', '/api/health').ok).toBe(false);
    expect(validateMiniAppHttpPath('/健康检查', '/api/health').ok).toBe(false);
    expect(validateMiniAppHttpPath('/a\tb', '/api/health').ok).toBe(false);
    expect(validateMiniAppHttpPath('/bad%ZZ', '/api/health').ok).toBe(false);
    expect(normalizeMiniAppManifest({ id: 'notes-app', name: 'X', schemaPath: '/schema check' }).ok).toBe(false);
  });

  it('accepts only strict loopback origins for CORS', () => {
    expect(isSafeLoopbackOrigin('http://127.0.0.1:18400')).toBe(true);
    expect(isSafeLoopbackOrigin('http://localhost:5173')).toBe(true);
    expect(isSafeLoopbackOrigin('https://[::1]:8443')).toBe(true);

    expect(isSafeLoopbackOrigin('*')).toBe(false);
    expect(isSafeLoopbackOrigin('null')).toBe(false);
    expect(isSafeLoopbackOrigin('https://evil.example')).toBe(false);
    expect(isSafeLoopbackOrigin('http://127.0.0.1.evil.example')).toBe(false);
    expect(isSafeLoopbackOrigin('http://localhost@evil.example')).toBe(false);
    expect(isSafeLoopbackOrigin('http://127.0.0.1:18400/path')).toBe(false);
    expect(isSafeLoopbackOrigin('ftp://127.0.0.1:21')).toBe(false);
  });
});
