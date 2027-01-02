/**
 * Local daemon HTTP IPC endpoint (`/mini-apps/rpc`) and client helper.
 *
 * Ensures both the stdio MCP server (`mini_apps_manage`) and the `imcodes apps`
 * CLI operate on the single live `MiniAppsRuntimeManager` inside the daemon
 * process — zero split-brain and zero duplicate unmanaged child processes.
 */
import type http from 'node:http';
import {
  MINI_APP_ERROR_CODE,
  MINI_APPS_FILES,
  MINI_APPS_HOOK_MAX_BODY_BYTES,
  MINI_APPS_HOOK_PATH,
  MINI_APPS_LIMITS,
  MINI_APPS_MCP_ACTIONS,
  MiniAppError,
  isValidMiniAppId,
  validateMiniAppRelativeEntryPath,
  type MiniAppBookmarkConfig,
  type MiniAppMcpAction,
} from '../../../shared/mini-apps.js';
import {
  hookCredentialMatches,
  sameHookCredential,
} from '../hook-session-credential.js';
import {
  HOOK_SESSION_CREDENTIAL_ERROR,
  HOOK_SESSION_CREDENTIAL_HEADER,
  hookCredentialHeaders,
} from '../../../shared/hook-session-credential.js';
import { readLocalDaemonServerToken, resolveHookAuthority } from '../hook-port.js';
import { fetchMiniAppSchema, probeMiniAppHealth } from './health-probe.js';
import { getMiniAppsRuntimeManager, type MiniAppsRuntimeManager } from './index.js';

export type MiniAppsRpcResponse =
  | { ok: true; [key: string]: unknown }
  | { ok: false; code: string; error: string };

export interface MiniAppsHookClientOptions {
  home?: string;
  sessionName?: string;
  token?: string;
  hookCredential?: string;
  /** Caller environment supplying `IMCODES_HOOK_CREDENTIAL` for scoped session calls. */
  env?: NodeJS.ProcessEnv;
  /** Trusted in-process hook port resolver (used by the HTTP MCP bridge). */
  resolveHookPort?: () => Promise<number | null>;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

const DEFAULT_RPC_TIMEOUT_MS = 30_000;
const ACTION_SET: ReadonlySet<string> = new Set(MINI_APPS_MCP_ACTIONS);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseBookmarkConfig(raw: unknown): { ok: true; value: MiniAppBookmarkConfig | undefined } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, value: undefined };
  if (!isPlainRecord(raw)) return { ok: false, error: 'bookmark must be an object' };
  const out: MiniAppBookmarkConfig = {};
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== 'boolean') return { ok: false, error: 'bookmark.enabled must be boolean' };
    out.enabled = raw.enabled;
  }
  if (raw.pinned !== undefined) {
    if (typeof raw.pinned !== 'boolean') return { ok: false, error: 'bookmark.pinned must be boolean' };
    out.pinned = raw.pinned;
  }
  if (raw.path !== undefined) {
    if (typeof raw.path !== 'string') return { ok: false, error: 'bookmark.path must be string' };
    out.path = raw.path;
  }
  return { ok: true, value: out };
}

function parseInlineFiles(raw: unknown): { ok: true; value: Record<string, string> | undefined } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, value: undefined };
  if (!isPlainRecord(raw)) return { ok: false, error: 'files must be an object mapping relative paths to strings' };
  const out: Record<string, string> = {};
  for (const [relPath, content] of Object.entries(raw)) {
    const check = validateMiniAppRelativeEntryPath(relPath);
    if (!check.ok) return { ok: false, error: check.error };
    if (check.value === MINI_APPS_FILES.MANIFEST) {
      return { ok: false, error: `Refusing to overwrite reserved ${MINI_APPS_FILES.MANIFEST}` };
    }
    if (typeof content !== 'string') {
      return { ok: false, error: `File content for "${relPath}" must be a string` };
    }
    out[check.value] = content;
  }
  return { ok: true, value: out };
}

function parseEnv(raw: unknown): { ok: true; value: Record<string, string> | undefined } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, value: undefined };
  if (!isPlainRecord(raw)) return { ok: false, error: 'env must be an object mapping keys to strings' };
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== 'string') return { ok: false, error: `env.${k} must be a string` };
    out[k] = v;
  }
  return { ok: true, value: out };
}

function requireAppId(raw: unknown): { ok: true; value: string } | { ok: false; response: MiniAppsRpcResponse } {
  if (!isValidMiniAppId(raw)) {
    return {
      ok: false,
      response: { ok: false, code: 'invalid_app_id', error: 'appId must match ^[a-z0-9][a-z0-9-]{1,47}$' },
    };
  }
  return { ok: true, value: raw };
}

export async function executeMiniAppsRpc(
  manager: MiniAppsRuntimeManager,
  rawRequest: unknown,
): Promise<MiniAppsRpcResponse> {
  if (!isPlainRecord(rawRequest)) {
    return { ok: false, code: MINI_APP_ERROR_CODE.INVALID_REQUEST, error: 'request body must be a JSON object' };
  }
  const action = typeof rawRequest.action === 'string' ? rawRequest.action.trim() : '';
  if (!ACTION_SET.has(action)) {
    return { ok: false, code: 'invalid_action', error: `action must be one of: ${MINI_APPS_MCP_ACTIONS.join(', ')}` };
  }

  try {
    switch (action as MiniAppMcpAction) {
      case 'list': {
        const apps = await manager.listApps();
        return { ok: true, apps };
      }

      case 'get': {
        const idCheck = requireAppId(rawRequest.appId);
        if (!idCheck.ok) return idCheck.response;
        const app = await manager.getApp(idCheck.value);
        return { ok: true, app };
      }

      case 'create': {
        const idCheck = requireAppId(rawRequest.appId);
        if (!idCheck.ok) return idCheck.response;
        const name = typeof rawRequest.name === 'string' && rawRequest.name.trim()
          ? rawRequest.name.trim()
          : idCheck.value;
        const bookmarkCheck = parseBookmarkConfig(rawRequest.bookmark);
        if (!bookmarkCheck.ok) return { ok: false, code: 'invalid_manifest', error: bookmarkCheck.error };
        const filesCheck = parseInlineFiles(rawRequest.files);
        if (!filesCheck.ok) return { ok: false, code: 'invalid_path', error: filesCheck.error };
        const envCheck = parseEnv(rawRequest.env);
        if (!envCheck.ok) return { ok: false, code: 'invalid_env_key', error: envCheck.error };
        if (rawRequest.port !== undefined && (typeof rawRequest.port !== 'number' || !Number.isInteger(rawRequest.port))) {
          return { ok: false, code: 'invalid_manifest', error: 'port must be an integer' };
        }
        const app = await manager.createApp({
          id: idCheck.value,
          name,
          ...(typeof rawRequest.version === 'string' ? { version: rawRequest.version } : {}),
          ...(typeof rawRequest.description === 'string' ? { description: rawRequest.description } : {}),
          ...(typeof rawRequest.entry === 'string' ? { entry: rawRequest.entry } : {}),
          ...(typeof rawRequest.port === 'number' ? { port: rawRequest.port } : {}),
          ...(typeof rawRequest.healthPath === 'string' ? { healthPath: rawRequest.healthPath } : {}),
          ...(typeof rawRequest.schemaPath === 'string' ? { schemaPath: rawRequest.schemaPath } : {}),
          ...(typeof rawRequest.autoStart === 'boolean' ? { autoStart: rawRequest.autoStart } : {}),
          ...(envCheck.value ? { env: envCheck.value } : {}),
          ...(bookmarkCheck.value ? { bookmark: bookmarkCheck.value } : {}),
          ...(filesCheck.value ? { files: filesCheck.value } : {}),
          startImmediately: rawRequest.startImmediately === true,
        });
        return { ok: true, app };
      }

      case 'start': {
        const idCheck = requireAppId(rawRequest.appId);
        if (!idCheck.ok) return idCheck.response;
        const runtime = await manager.startApp(idCheck.value);
        return { ok: true, runtime };
      }

      case 'stop': {
        const idCheck = requireAppId(rawRequest.appId);
        if (!idCheck.ok) return idCheck.response;
        const runtime = await manager.stopApp(idCheck.value);
        return { ok: true, runtime };
      }

      case 'restart': {
        const idCheck = requireAppId(rawRequest.appId);
        if (!idCheck.ok) return idCheck.response;
        const runtime = await manager.restartApp(idCheck.value);
        return { ok: true, runtime };
      }

      case 'logs': {
        const idCheck = requireAppId(rawRequest.appId);
        if (!idCheck.ok) return idCheck.response;
        const rawLines = rawRequest.lines;
        const lines = typeof rawLines === 'number' && Number.isFinite(rawLines)
          ? Math.max(1, Math.min(MINI_APPS_LIMITS.LOG_MAX_TAIL_LINES, Math.trunc(rawLines)))
          : MINI_APPS_LIMITS.LOG_DEFAULT_TAIL_LINES;
        const entries = await manager.readLogs(idCheck.value, lines);
        return { ok: true, appId: idCheck.value, lines: entries };
      }

      case 'health': {
        const idCheck = requireAppId(rawRequest.appId);
        if (!idCheck.ok) return idCheck.response;
        const app = await manager.getApp(idCheck.value);
        if (!manager.isAppRunning(idCheck.value) || app.runtime.port === null) {
          return {
            ok: true,
            appId: idCheck.value,
            state: app.runtime.state,
            running: false,
            health: {
              ok: false,
              statusCode: null,
              latencyMs: 0,
              body: null,
              error: 'Mini-app is not running',
            },
          };
        }
        const health = await probeMiniAppHealth(app.runtime.port, app.manifest.healthPath);
        return {
          ok: true,
          appId: idCheck.value,
          state: app.runtime.state,
          running: true,
          port: app.runtime.port,
          health,
        };
      }

      case 'schema': {
        const idCheck = requireAppId(rawRequest.appId);
        if (!idCheck.ok) return idCheck.response;
        const app = await manager.getApp(idCheck.value);
        if (!manager.isAppRunning(idCheck.value) || app.runtime.port === null) {
          return { ok: false, code: 'app_not_running', error: `Mini-app "${idCheck.value}" is not running` };
        }
        const schema = await fetchMiniAppSchema(app.runtime.port, app.manifest.schemaPath);
        if (!schema.ok) {
          return { ok: false, code: 'schema_unavailable', error: schema.error ?? `Schema probe failed (${schema.statusCode ?? 'no response'})` };
        }
        return { ok: true, appId: idCheck.value, port: app.runtime.port, schema: schema.body };
      }

      case 'backup': {
        const idCheck = requireAppId(rawRequest.appId);
        if (!idCheck.ok) return idCheck.response;
        const outputPath = typeof rawRequest.outputPath === 'string' && rawRequest.outputPath.trim()
          ? rawRequest.outputPath.trim()
          : undefined;
        const backup = await manager.exportBackup(idCheck.value, outputPath);
        return { ok: true, backup };
      }

      case 'uninstall': {
        const idCheck = requireAppId(rawRequest.appId);
        if (!idCheck.ok) return idCheck.response;
        await manager.uninstallApp(idCheck.value, {
          keepBookmark: rawRequest.keepBookmark === true,
        });
        return { ok: true, appId: idCheck.value, uninstalled: true };
      }

      case 'deploy_remote': {
        const idCheck = requireAppId(rawRequest.appId);
        if (!idCheck.ok) return idCheck.response;
        const targetServerId = typeof rawRequest.targetServerId === 'string'
          ? rawRequest.targetServerId.trim()
          : '';
        if (!targetServerId) {
          return { ok: false, code: MINI_APP_ERROR_CODE.INVALID_REQUEST, error: 'targetServerId is required for deploy_remote' };
        }
        const deploy = await manager.deployToRemote({
          appId: idCheck.value,
          targetServerId,
          ...(typeof rawRequest.preserveData === 'boolean' ? { preserveData: rawRequest.preserveData } : {}),
          ...(typeof rawRequest.autoStart === 'boolean' ? { autoStart: rawRequest.autoStart } : {}),
          ...(typeof rawRequest.pinned === 'boolean' ? { pinned: rawRequest.pinned } : {}),
          ...(typeof rawRequest.startImmediately === 'boolean' ? { startImmediately: rawRequest.startImmediately } : {}),
        });
        return { ok: true, deploy };
      }
    }
  } catch (err) {
    if (err instanceof MiniAppError) {
      return { ok: false, code: err.code, error: err.message };
    }
    return { ok: false, code: MINI_APP_ERROR_CODE.INTERNAL_ERROR, error: err instanceof Error ? err.message : String(err) };
  }
}

export interface HandleMiniAppsHookRequestOptions {
  authorityHome?: string;
  expectedToken?: string | null;
  readBody: (req: http.IncomingMessage, maxBytes: number) => Promise<string>;
  readToken: (headers: http.IncomingHttpHeaders) => string | null;
  isParticipantTurn?: (sessionName: string) => boolean;
  manageMiniApps?: (req: Record<string, unknown>) => Promise<MiniAppsRpcResponse>;
}

export async function handleMiniAppsHookRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  options: HandleMiniAppsHookRequestOptions,
): Promise<void> {
  if (req.method !== 'POST') {
    res.writeHead(405, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, code: 'method_not_allowed', error: 'POST required' }));
    return;
  }

  const senderHeader = req.headers['x-imcodes-session'];
  const senderSessionName = (Array.isArray(senderHeader) ? senderHeader[0] : senderHeader)?.trim() || undefined;
  const expectedToken = options.expectedToken !== undefined
    ? options.expectedToken
    : readLocalDaemonServerToken(options.authorityHome);
  const presentedToken = options.readToken(req.headers);
  const tokenAuthorized = Boolean(
    expectedToken && presentedToken && sameHookCredential(expectedToken, presentedToken),
  );
  const sessionAuthorized = Boolean(senderSessionName && hookCredentialMatches(senderSessionName, req.headers));
  if (!tokenAuthorized && !sessionAuthorized) {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, code: 'unauthorized', error: 'mini-apps IPC unauthorized' }));
    return;
  }

  // Independently of how the request authenticated (daemon token or session credential),
  // any request carrying a session header must pass the live participant-turn check.
  // Standalone CLI invocations omit `x-imcodes-session` and remain owner-authorized.
  if (senderSessionName && options.isParticipantTurn?.(senderSessionName)) {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, code: 'scope_forbidden', error: 'mini-apps are owner-scoped and forbidden during participant turns' }));
    return;
  }

  let body: Record<string, unknown>;
  try {
    const parsed = JSON.parse(await options.readBody(req, MINI_APPS_HOOK_MAX_BODY_BYTES)) as unknown;
    if (!isPlainRecord(parsed)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, code: MINI_APP_ERROR_CODE.INVALID_REQUEST, error: 'JSON object required' }));
      return;
    }
    body = parsed;
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    const status = msg === 'body too large' ? 413 : 400;
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: false,
      code: status === 413 ? 'payload_too_large' : 'invalid_json',
      error: status === 413 ? 'request body too large' : 'invalid JSON body',
    }));
    return;
  }

  try {
    let result: MiniAppsRpcResponse;
    if (options.manageMiniApps) {
      result = await options.manageMiniApps(body);
    } else {
      const manager = getMiniAppsRuntimeManager();
      if (!manager) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, code: 'runtime_unavailable', error: 'Mini-Apps runtime is not initialized' }));
        return;
      }
      result = await executeMiniAppsRpc(manager, body);
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: false,
      code: MINI_APP_ERROR_CODE.INTERNAL_ERROR,
      error: err instanceof Error ? err.message : String(err),
    }));
  }
}

export async function callMiniAppsHookRpc(
  request: Record<string, unknown>,
  options: MiniAppsHookClientOptions = {},
): Promise<MiniAppsRpcResponse> {
  let port: number;
  try {
    if (options.resolveHookPort) {
      const resolvedPort = await options.resolveHookPort();
      if (!resolvedPort) {
        return {
          ok: false,
          code: 'daemon_unavailable',
          error: 'IM.codes daemon is not running',
        };
      }
      port = resolvedPort;
    } else {
      const resolved = await resolveHookAuthority(options.home ? { home: options.home } : undefined);
      if (!resolved.ok || !resolved.owner) {
        return {
          ok: false,
          code: 'daemon_unavailable',
          error: resolved.ok
            ? 'hook_owner_unverified: refusing to send credentials to an unverified daemon listener'
            : (resolved.detail ? `${resolved.reason}: ${resolved.detail}` : resolved.reason),
        };
      }
      port = resolved.port;
    }
  } catch (err) {
    return {
      ok: false,
      code: 'daemon_unavailable',
      error: err instanceof Error ? err.message : 'IM.codes daemon is not running',
    };
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };

  const sessionName = options.sessionName?.trim() || undefined;
  const envHookCredential = sessionName
    ? (hookCredentialHeaders(options.env ?? process.env)[HOOK_SESSION_CREDENTIAL_HEADER]?.trim() || undefined)
    : undefined;
  const hookCredential = options.hookCredential?.trim() || envHookCredential;
  const daemonToken = options.token?.trim()
    || readLocalDaemonServerToken(options.home)
    || undefined;

  if (sessionName) {
    headers['x-imcodes-session'] = sessionName;
  }
  if (sessionName && hookCredential) {
    // Prefer per-session credential when present so daemon-side participant-turn checks run.
    headers[HOOK_SESSION_CREDENTIAL_HEADER] = hookCredential;
  } else if (daemonToken) {
    headers.Authorization = `Bearer ${daemonToken}`;
  } else if (hookCredential) {
    headers[HOOK_SESSION_CREDENTIAL_HEADER] = hookCredential;
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const effectiveTimeoutMs = options.timeoutMs
    ?? (request.action === 'deploy_remote'
      ? MINI_APPS_LIMITS.DEPLOY_RPC_TIMEOUT_MS + 10_000
      : DEFAULT_RPC_TIMEOUT_MS);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), effectiveTimeoutMs);
  timer.unref?.();
  try {
    const res = await fetchImpl(`http://127.0.0.1:${port}${MINI_APPS_HOOK_PATH}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(request),
      signal: controller.signal,
    });
    let parsed: unknown = null;
    try {
      parsed = await res.json();
    } catch {
      parsed = null;
    }
    if (isPlainRecord(parsed) && typeof parsed.ok === 'boolean') {
      if (parsed.ok) {
        return parsed as MiniAppsRpcResponse;
      }
      const error = typeof parsed.error === 'string' && parsed.error.trim().length > 0
        ? parsed.error
        : `Mini-apps daemon IPC failed (HTTP ${res.status})`;
      const code = typeof parsed.code === 'string' && parsed.code.trim().length > 0
        ? parsed.code
        : (error === HOOK_SESSION_CREDENTIAL_ERROR ? HOOK_SESSION_CREDENTIAL_ERROR : `http_${res.status}`);
      return { ok: false, code, error };
    }
    return {
      ok: false,
      code: res.ok ? 'invalid_response' : `http_${res.status}`,
      error: `Mini-apps daemon IPC failed (HTTP ${res.status})`,
    };
  } catch (err) {
    return {
      ok: false,
      code: 'daemon_unavailable',
      error: err instanceof Error ? err.message : 'Failed to reach daemon mini-apps IPC',
    };
  } finally {
    clearTimeout(timer);
  }
}
