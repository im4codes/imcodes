import { daemonServerAuthHeaders } from '../../shared/daemon-server-auth.js';
import type { SharedContextNamespaceResolution } from '../../shared/context-types.js';
import type { BackendAuthoredContextCredentials } from './backend-authored-context.js';
import { backendContextFetchSignal } from './backend-fetch-timeout.js';

type BackendNamespaceResolutionResponse = SharedContextNamespaceResolution;

export async function fetchBackendSharedContextNamespace(
  credentials: BackendAuthoredContextCredentials,
  canonicalRepoId: string,
  options: { timeoutMs?: number } = {},
): Promise<SharedContextNamespaceResolution | null> {
  const response = await fetch(`${credentials.workerUrl}/api/server/${credentials.serverId}/shared-context/resolve-namespace`, {
    method: 'POST',
    headers: daemonServerAuthHeaders(credentials, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ canonicalRepoId }),
    signal: backendContextFetchSignal(options.timeoutMs),
  });
  if (!response.ok) {
    throw new Error(`backend_context_namespace_resolution_failed:${response.status}`);
  }
  const body = await response.json() as Partial<BackendNamespaceResolutionResponse>;
  if (!body || typeof body.canonicalRepoId !== 'string') return null;
  return {
    namespace: body.namespace ?? null,
    canonicalRepoId: body.canonicalRepoId,
    visibilityState: body.visibilityState ?? 'unenrolled',
    remoteProcessedFreshness: body.remoteProcessedFreshness ?? 'missing',
    retryExhausted: body.retryExhausted ?? true,
    sharedPolicyOverride: body.sharedPolicyOverride,
    diagnostics: Array.isArray(body.diagnostics) ? body.diagnostics : [],
  };
}
