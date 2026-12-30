import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildApp } from '../src/index.js';
import { DAEMON_TOKEN_ROUTES, matchDaemonTokenRoute } from '../../shared/daemon-token-routes.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';
import { R2_RELAY_API } from '../../shared/r2-relay.js';
import { CHANNEL_DAEMON_BOTS_SUBPATH } from '../../shared/channel-plugins.js';
import { scanApiPaths, scanImportedApiPaths, sourceFiles, isNonDaemonApiUse } from '../../test/helpers/daemon-route-inventory.js';

const root = fileURLToPath(new URL('../..', import.meta.url));
const normalized = (path: string) => path.replace(/:[^/]+/g, ':param');
const isCovered = (path: string, method?: string, importedPrefix = false) => DAEMON_TOKEN_ROUTES.some(route =>
  (!method || route.method === method) && (normalized(route.path) === normalized(path)
    || (importedPrefix && normalized(route.path).startsWith(`${normalized(path)}/`))));

describe('daemon route inventory guards', () => {
  it('every daemon source API path and imported shared path has explicit admission', () => {
    const missing: string[] = [];
    for (const file of sourceFiles(resolve(root, 'src'))) {
      const text = readFileSync(file, 'utf8');
      const name = relative(root, file);
      const uses = [
        ...scanApiPaths(name, text).map(use => ({ use, importedPrefix: false })),
        ...scanImportedApiPaths(file, text).map(use => ({ use: { ...use, file: name }, importedPrefix: true })),
      ];
      for (const { use, importedPrefix } of uses) {
        if (isNonDaemonApiUse(use)) continue;
        if (!isCovered(use.path, use.method, importedPrefix)) {
          missing.push(`${name}: ${use.method ?? '(dynamic)'} ${use.path}`);
        }
      }
    }
    expect(missing).toEqual([]);
  }, 30_000);

  it('every allowlisted method+path exists in the actual mounted server route table', () => {
    const app = buildApp({ DB: {}, BOT_ENCRYPTION_KEY: 'a'.repeat(32), JWT_SIGNING_KEY: 'test', TRUSTED_PROXIES: '', SERVER_URL: 'http://localhost' } as never);
    const routes = new Set(app.routes.map(r => `${r.method} ${normalized(r.path)}`));
    expect(DAEMON_TOKEN_ROUTES.filter(r => !routes.has(`${r.method} ${normalized(r.path)}`))).toEqual([]);
    expect(new Set(DAEMON_TOKEN_ROUTES.map(r => `${r.method} ${r.path}`)).size).toBe(DAEMON_TOKEN_ROUTES.length);
  });

  it('catches a new literal call, a changed method, and ignores comments', () => {
    expect(scanApiPaths('src/daemon/new.ts', "// fetch('/api/account')\nfetch(`${base}/api/account`, {method: 'POST'})"))
      .toEqual([{ file: 'src/daemon/new.ts', path: '/api/account', method: 'POST' }]);
    expect(matchDaemonTokenRoute('POST', '/api/account', NODE_ROLE.FULL)).toBeUndefined();
    expect(matchDaemonTokenRoute('DELETE', '/api/machines', NODE_ROLE.FULL)).toBeUndefined();
    // An admitted child does not grant a newly introduced literal parent URL.
    expect(isCovered('/api/server/:id', 'GET')).toBe(false);
    expect(isCovered('/api/capabilities/operations', 'GET')).toBe(false);
    expect(isCovered('/api/capabilities/operations', 'GET', true)).toBe(true);
    expect(isCovered('/api/machines', 'DELETE')).toBe(false);
    // Loopback /api/daemon/logs is admitted only under src/node/, never outside it.
    expect(isNonDaemonApiUse({ file: 'src/node/local-panel-page.ts', path: '/api/daemon/logs' })).toBe(true);
    expect(isNonDaemonApiUse({ file: 'src/daemon/other.ts', path: '/api/daemon/logs' })).toBe(false);
    // CodeBuddy local loopback gateway paths are exempted strictly for codebuddy-streamable-http.ts.
    expect(isNonDaemonApiUse({ file: 'src/agent/providers/codebuddy-streamable-http.ts', path: '/api/v1/acp' })).toBe(true);
    expect(isNonDaemonApiUse({ file: 'src/agent/providers/codebuddy-streamable-http.ts', path: '/api/v1/acp/connect' })).toBe(true);
    expect(isNonDaemonApiUse({ file: 'src/daemon/other.ts', path: '/api/v1/acp' })).toBe(false);
    expect(isNonDaemonApiUse({ file: 'src/daemon/other.ts', path: '/api/v1/acp/connect' })).toBe(false);
    // R2_RELAY_API template segments resolve statically rather than degrading to :param.
    expect(scanApiPaths(
      'src/daemon/machine-r2-relay-client.ts',
      [
        'fetch(`${base}/api/server/${id}/${R2_RELAY_API.ROOT}/${R2_RELAY_API.UPLOADS}`, { method: "POST" });',
        'fetch(`${base}/api/server/${id}/${R2_RELAY_API.ROOT}/${R2_RELAY_API.UPLOADS}/${up}/parts`, { method: "POST" });',
        'fetch(`${base}/api/server/${id}/${R2_RELAY_API.ROOT}/${R2_RELAY_API.UPLOADS}/${up}/commit`, { method: "POST" });',
        'fetch(`${base}/api/server/${id}/${R2_RELAY_API.ROOT}/${R2_RELAY_API.DOWNLOADS}/${att}`, { method: "POST" });',
      ].join('\n'),
    ).map((u) => u.path)).toEqual([
      `/api/server/:param/${R2_RELAY_API.ROOT}/${R2_RELAY_API.UPLOADS}`,
      `/api/server/:param/${R2_RELAY_API.ROOT}/${R2_RELAY_API.UPLOADS}/:param/parts`,
      `/api/server/:param/${R2_RELAY_API.ROOT}/${R2_RELAY_API.UPLOADS}/:param/commit`,
      `/api/server/:param/${R2_RELAY_API.ROOT}/${R2_RELAY_API.DOWNLOADS}/:param`,
    ]);
    // Mattermost external /api/v4/* exemptions are strictly scoped to mattermost.ts.
    const mattermostPaths = ['/api/v4/websocket', '/api/v4/users/me', '/api/v4/files', '/api/v4/files/:param', '/api/v4/posts'];
    for (const p of mattermostPaths) {
      expect(isNonDaemonApiUse({ file: 'src/daemon/channels/plugins/mattermost.ts', path: p })).toBe(true);
      expect(isNonDaemonApiUse({ file: 'src/daemon/other.ts', path: p })).toBe(false);
    }
    expect(isNonDaemonApiUse({ file: 'src/daemon/channels/plugins/mattermost.ts', path: '/api/v4/other' })).toBe(false);
    expect(isNonDaemonApiUse({ file: 'src/daemon/channels/plugins/mattermost.ts', path: '/api/server/srv1/sessions' })).toBe(false);
    // CHANNEL_DAEMON_BOTS_SUBPATH expands statically and is FULL-role only.
    expect(scanApiPaths(
      'src/daemon/channels/manager.ts',
      [
        'const u1 = `${base}/api/server/${id}${CHANNEL_DAEMON_BOTS_SUBPATH}`;',
        'const u2 = `${base}/api/server/${id}${CHANNEL_DAEMON_BOTS_SUBPATH}/${botId}/outbound`;',
        'const u3 = `${base}/api/server/${id}${CHANNEL_DAEMON_BOTS_SUBPATH}/${botId}/status`;',
      ].join('\n'),
    ).map((u) => u.path)).toEqual([
      `/api/server/:param${CHANNEL_DAEMON_BOTS_SUBPATH}`,
      `/api/server/:param${CHANNEL_DAEMON_BOTS_SUBPATH}/:param/outbound`,
      `/api/server/:param${CHANNEL_DAEMON_BOTS_SUBPATH}/:param/status`,
    ]);
    expect(matchDaemonTokenRoute('GET', `/api/server/s1${CHANNEL_DAEMON_BOTS_SUBPATH}`, NODE_ROLE.FULL)).toBeTruthy();
    expect(matchDaemonTokenRoute('POST', `/api/server/s1${CHANNEL_DAEMON_BOTS_SUBPATH}/b1/status`, NODE_ROLE.FULL)).toBeTruthy();
    expect(matchDaemonTokenRoute('POST', `/api/server/s1${CHANNEL_DAEMON_BOTS_SUBPATH}/b1/outbound`, NODE_ROLE.FULL)).toBeTruthy();
    expect(matchDaemonTokenRoute('GET', `/api/server/s1${CHANNEL_DAEMON_BOTS_SUBPATH}`, NODE_ROLE.CONTROLLED)).toBeUndefined();
    expect(matchDaemonTokenRoute('POST', `/api/server/s1${CHANNEL_DAEMON_BOTS_SUBPATH}/b1/status`, NODE_ROLE.CONTROLLED)).toBeUndefined();
    expect(matchDaemonTokenRoute('POST', `/api/server/s1${CHANNEL_DAEMON_BOTS_SUBPATH}/b1/outbound`, NODE_ROLE.CONTROLLED)).toBeUndefined();
  });
});
