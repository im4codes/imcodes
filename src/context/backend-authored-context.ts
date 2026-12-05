import { daemonServerAuthHeaders } from '../../shared/daemon-server-auth.js';
import type { ContextNamespace, RuntimeAuthoredContextBinding } from '../../shared/context-types.js';

export interface BackendAuthoredContextCredentials {
  workerUrl: string;
  serverId: string;
  token: string;
}

export interface BackendAuthoredContextQuery {
  namespace: ContextNamespace;
  language?: string;
  filePath?: string;
}

interface BackendAuthoredContextResponse {
  bindings: RuntimeAuthoredContextBinding[];
}

export async function fetchBackendManagedAuthoredContext(
  credentials: BackendAuthoredContextCredentials,
  query: BackendAuthoredContextQuery,
): Promise<RuntimeAuthoredContextBinding[]> {
  if (query.namespace.scope === 'personal' || !query.namespace.enterpriseId) return [];

  const response = await fetch(`${credentials.workerUrl}/api/server/${credentials.serverId}/shared-context/authored-bindings`, {
    method: 'POST',
    headers: daemonServerAuthHeaders(credentials, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      namespace: query.namespace,
      language: query.language,
      filePath: query.filePath,
    }),
  });
  if (!response.ok) {
    throw new Error(`backend_authored_context_fetch_failed:${response.status}`);
  }
  const body = await response.json() as BackendAuthoredContextResponse;
  return Array.isArray(body.bindings) ? body.bindings : [];
}
