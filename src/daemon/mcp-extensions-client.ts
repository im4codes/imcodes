import { createHash } from 'node:crypto';
import type {
  RemoteMcpExtensionCatalogResponse,
  RemoteMcpExtensionInvokeRequest,
  RemoteMcpExtensionInvokeResponse,
} from '../../shared/mcp-extensions.js';
import {
  MCP_EXTENSIONS_API_PATH,
  MCP_EXTENSIONS_INVOKE_API_PATH,
} from '../../shared/mcp-extensions.js';
import { daemonApiUrl } from '../../shared/daemon-token-routes.js';
import { daemonServerAuthHeaders } from '../../shared/daemon-server-auth.js';
import { SHARED_MACHINE_AUTHORITY_HEADER } from '../../shared/shared-machine-authority.js';
import { loadCloudDocsDaemonCredential } from './cloud-docs-mcp-deps.js';
import type { DaemonCredential } from './machine-mcp-deps.js';
import { isRealImcodesPath, isUnderTestRunner } from '../util/test-home-guard.js';
import { resolveImcodesHome } from '../util/windows-daemon-lock.js';
import {
  createSharedMemoryAclSignal,
  getCrossProcessAclEpochToken,
  getSharedMemoryAclEpoch,
  onCrossProcessAclEpochChanged,
  onSharedMemoryAclInvalidated,
} from './shared-context-acl-state.js';

export type RemoteMcpExtensionListOutcome =
  | { status: 'ok'; catalog: RemoteMcpExtensionCatalogResponse }
  | { status: 'denied'; httpStatus: number }
  | { status: 'error'; httpStatus?: number; error: string };

export interface RemoteMcpExtensionsClient {
  list: () => Promise<RemoteMcpExtensionListOutcome | RemoteMcpExtensionCatalogResponse | null>;
  invoke: (req: RemoteMcpExtensionInvokeRequest) => Promise<RemoteMcpExtensionInvokeResponse>;
  invalidate?: (reason?: string) => void;
  onInvalidated?: (listener: (reason?: string) => void) => () => void;
  dispose?: () => void;
}

export interface RemoteMcpExtensionsClientOptions {
  home?: string;
  env?: Record<string, string | undefined>;
  serverUrl?: string;
  serverId?: string;
  token?: string;
  loadCredential?: (homeDir?: string) => Promise<DaemonCredential | null>;
  loadSharedMachineAuthority?: () => Promise<string | null>;
  resolveCallerPartitionKey?: () => string;
  actorUserId?: string;
  resolveActorUserId?: () => string | undefined;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

const DEFAULT_REMOTE_MCP_TIMEOUT_MS = 10_000;
const EMPTY_CATALOG: RemoteMcpExtensionCatalogResponse = { groups: [], tools: [] };

function digestAuthority(authority: string | null): string {
  if (!authority) return 'owner-or-none';
  return createHash('sha256').update(authority).digest('hex');
}

export function createRemoteMcpExtensionsClient(
  options: RemoteMcpExtensionsClientOptions = {},
): RemoteMcpExtensionsClient {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_REMOTE_MCP_TIMEOUT_MS;

  let clientGeneration = 0;
  const cache = new Map<string, {
    aclEpoch: number;
    aclEpochToken: string;
    clientGeneration: number;
    catalog: RemoteMcpExtensionCatalogResponse;
  }>();
  const inflightControllers = new Set<AbortController>();
  const invalidationListeners = new Set<(reason?: string) => void>();

  const invalidate = (reason = 'manual'): void => {
    clientGeneration += 1;
    cache.clear();
    for (const controller of inflightControllers) {
      try {
        controller.abort(new Error(reason));
      } catch {
        // Ignore abort error
      }
    }
    inflightControllers.clear();
    for (const listener of invalidationListeners) {
      try {
        listener(reason);
      } catch {
        // Ignore listener failure
      }
    }
  };

  const resolveActorSelector = () => {
    const actor = options.resolveActorUserId?.()?.trim() || options.actorUserId?.trim();
    return actor ? { actorUserId: actor } : undefined;
  };

  const unsubscribeAcl = onSharedMemoryAclInvalidated((_epoch, selector) => {
    const currentActor = resolveActorSelector()?.actorUserId;
    if (!selector?.actorUserId || !currentActor || selector.actorUserId === currentActor) {
      invalidate('acl_invalidated');
    }
  });
  const unsubscribeCrossProcessAcl = onCrossProcessAclEpochChanged(() => {
    invalidate('cross_process_acl_invalidated');
  }, resolveActorSelector);

  const isStaleGeneration = (
    startGeneration: number,
    startAclEpoch: number,
    startAclToken: string,
    actorSel: { actorUserId: string } | undefined,
    aclSignal?: AbortSignal,
  ): boolean => (
    Boolean(aclSignal?.aborted)
    || clientGeneration !== startGeneration
    || getSharedMemoryAclEpoch(actorSel) !== startAclEpoch
    || getCrossProcessAclEpochToken(actorSel) !== startAclToken
  );

  const resolveCreds = async (): Promise<DaemonCredential | null> => {
    let serverUrl = options.serverUrl?.trim() || env.IMCODES_SERVER_URL?.trim() || '';
    let serverId = options.serverId?.trim() || env.IMCODES_SERVER_ID?.trim() || '';
    let token = options.token?.trim() || env.IMCODES_TOKEN?.trim() || '';
    if (!serverUrl || !serverId || !token) {
      const explicitHome = options.home?.trim() || env.IMCODES_HOME?.trim();
      if (!options.loadCredential && isUnderTestRunner() && !explicitHome) {
        const candidateHome = resolveImcodesHome(env);
        if (isRealImcodesPath(candidateHome)) return null;
      }
      const stored = options.loadCredential
        ? await options.loadCredential(explicitHome || undefined)
        : await loadCloudDocsDaemonCredential(explicitHome || undefined, env);
      if (stored) {
        if (!serverUrl) serverUrl = stored.serverUrl.trim();
        if (!serverId) serverId = stored.serverId.trim();
        if (!token) token = stored.token.trim();
      }
    }
    if (!serverUrl || !serverId || !token) return null;
    return { serverUrl, serverId, token };
  };

  const resolveAuthority = async (): Promise<{ ok: true; authority: string | null } | { ok: false }> => {
    if (!options.loadSharedMachineAuthority) return { ok: true, authority: null };
    try {
      const authority = await options.loadSharedMachineAuthority();
      return { ok: true, authority: authority ?? null };
    } catch {
      return { ok: false };
    }
  };

  const buildHeaders = (creds: DaemonCredential, authority: string | null, hasBody: boolean): Record<string, string> => ({
    ...daemonServerAuthHeaders({ serverId: creds.serverId, token: creds.token }),
    ...(authority ? { [SHARED_MACHINE_AUTHORITY_HEADER]: authority } : {}),
    ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
  });

  const buildPartitionKey = (creds: DaemonCredential, authority: string | null): string => JSON.stringify([
    creds.serverUrl,
    creds.serverId,
    options.resolveCallerPartitionKey?.() ?? '',
    digestAuthority(authority),
  ]);

  return {
    invalidate,
    onInvalidated: (listener) => {
      invalidationListeners.add(listener);
      return () => {
        invalidationListeners.delete(listener);
      };
    },
    dispose: () => {
      invalidate('disposed');
      unsubscribeAcl();
      unsubscribeCrossProcessAcl();
      invalidationListeners.clear();
    },
    list: async () => {
      const startGeneration = clientGeneration;
      const actorSel = resolveActorSelector();
      const startAclEpoch = getSharedMemoryAclEpoch(actorSel);
      const startAclToken = getCrossProcessAclEpochToken(actorSel);
      const creds = await resolveCreds();
      if (!creds) {
        cache.clear();
        return { status: 'error', error: 'remote_mcp_extensions_credentials_unavailable' };
      }
      const auth = await resolveAuthority();
      if (!auth.ok) {
        cache.clear();
        return { status: 'error', error: 'remote_mcp_extensions_authority_unavailable' };
      }
      if (isStaleGeneration(startGeneration, startAclEpoch, startAclToken, actorSel)) {
        cache.clear();
        return { status: 'error', error: 'stale_catalog_discarded' };
      }
      const partitionKey = buildPartitionKey(creds, auth.authority);
      const cached = cache.get(partitionKey);
      if (
        cached
        && cached.aclEpoch === startAclEpoch
        && cached.aclEpochToken === startAclToken
        && cached.clientGeneration === startGeneration
      ) {
        return { status: 'ok', catalog: cached.catalog };
      }

      const timeoutController = new AbortController();
      inflightControllers.add(timeoutController);
      const aclSignal = createSharedMemoryAclSignal(timeoutController.signal, actorSel);
      const timer = setTimeout(() => timeoutController.abort(), timeoutMs);
      timer.unref?.();
      try {
        const url = daemonApiUrl(creds.serverUrl, 'GET', MCP_EXTENSIONS_API_PATH);
        const res = await fetchImpl(url, {
          method: 'GET',
          headers: buildHeaders(creds, auth.authority, false),
          signal: aclSignal.signal,
        });
        if (isStaleGeneration(startGeneration, startAclEpoch, startAclToken, actorSel, aclSignal.signal)) {
          cache.clear();
          return { status: 'error', error: 'stale_catalog_discarded' };
        }
        // Version skew: older server without /api/mcp/extensions returns 404 -> treat as empty catalog.
        if (res.status === 404) {
          cache.set(partitionKey, {
            aclEpoch: startAclEpoch,
            aclEpochToken: startAclToken,
            clientGeneration: startGeneration,
            catalog: EMPTY_CATALOG,
          });
          return { status: 'ok', catalog: EMPTY_CATALOG };
        }
        if (res.status === 401 || res.status === 403) {
          cache.delete(partitionKey);
          return { status: 'denied', httpStatus: res.status };
        }
        if (!res.ok) {
          cache.delete(partitionKey);
          return { status: 'error', httpStatus: res.status, error: `remote_mcp_extension_http_${res.status}` };
        }
        const parsed = (await res.json()) as Partial<RemoteMcpExtensionCatalogResponse> | null;
        if (isStaleGeneration(startGeneration, startAclEpoch, startAclToken, actorSel, aclSignal.signal)) {
          cache.clear();
          return { status: 'error', error: 'stale_catalog_discarded' };
        }
        const catalog: RemoteMcpExtensionCatalogResponse = {
          groups: Array.isArray(parsed?.groups) ? parsed.groups : [],
          tools: Array.isArray(parsed?.tools) ? parsed.tools : [],
        };
        cache.set(partitionKey, {
          aclEpoch: startAclEpoch,
          aclEpochToken: startAclToken,
          clientGeneration: startGeneration,
          catalog,
        });
        return { status: 'ok', catalog };
      } catch (err) {
        cache.delete(partitionKey);
        return { status: 'error', error: err instanceof Error ? err.message : String(err) };
      } finally {
        clearTimeout(timer);
        aclSignal.cleanup();
        inflightControllers.delete(timeoutController);
      }
    },
    invoke: async (req: RemoteMcpExtensionInvokeRequest) => {
      const startGeneration = clientGeneration;
      const actorSel = resolveActorSelector();
      const startAclEpoch = getSharedMemoryAclEpoch(actorSel);
      const startAclToken = getCrossProcessAclEpochToken(actorSel);
      const creds = await resolveCreds();
      if (!creds) {
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ status: 'error', error: 'remote_mcp_extensions_unavailable' }) }],
        };
      }
      const auth = await resolveAuthority();
      if (!auth.ok) {
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ status: 'error', error: 'remote_mcp_extensions_authority_unavailable' }) }],
        };
      }
      if (isStaleGeneration(startGeneration, startAclEpoch, startAclToken, actorSel)) {
        return {
          isError: true,
          structuredContent: { status: 'error', error: 'acl_invalidated_during_invoke' },
          content: [{ type: 'text', text: JSON.stringify({ status: 'error', error: 'acl_invalidated_during_invoke' }) }],
        };
      }
      const timeoutController = new AbortController();
      inflightControllers.add(timeoutController);
      const aclSignal = createSharedMemoryAclSignal(timeoutController.signal, actorSel);
      const timer = setTimeout(() => timeoutController.abort(), timeoutMs);
      timer.unref?.();
      try {
        const url = daemonApiUrl(creds.serverUrl, 'POST', MCP_EXTENSIONS_INVOKE_API_PATH);
        const res = await fetchImpl(url, {
          method: 'POST',
          headers: buildHeaders(creds, auth.authority, true),
          body: JSON.stringify(req),
          signal: aclSignal.signal,
        });
        const payload = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        if (isStaleGeneration(startGeneration, startAclEpoch, startAclToken, actorSel, aclSignal.signal)) {
          return {
            isError: true,
            structuredContent: { status: 'error', error: 'acl_invalidated_during_invoke' },
            content: [{ type: 'text', text: JSON.stringify({ status: 'error', error: 'acl_invalidated_during_invoke' }) }],
          };
        }
        if (!res.ok) {
          const message = payload && typeof payload.error === 'string'
            ? payload.error
            : `remote_mcp_extension_http_${res.status}`;
          return {
            isError: true,
            structuredContent: { status: 'error', error: message, httpStatus: res.status },
            content: [{ type: 'text', text: JSON.stringify({ status: 'error', error: message, httpStatus: res.status }) }],
          };
        }
        if (payload && Array.isArray(payload.content)) {
          return payload as unknown as RemoteMcpExtensionInvokeResponse;
        }
        return {
          structuredContent: payload ?? {},
          content: [{ type: 'text', text: JSON.stringify(payload ?? {}) }],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          structuredContent: { status: 'error', error: message },
          content: [{ type: 'text', text: JSON.stringify({ status: 'error', error: message }) }],
        };
      } finally {
        clearTimeout(timer);
        aclSignal.cleanup();
        inflightControllers.delete(timeoutController);
      }
    },
  };
}
