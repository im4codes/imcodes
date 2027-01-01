/**
 * Scoped Knowledge Base L2 search integration helper for the existing
 * `search_memory` MCP tool (zero new MCP tools, zero schema growth).
 */

import { searchScopedKnowledgeClient } from './knowledge-mounts-sync.js';
import type { RefreshSharedMachineAuthorityFn } from './shared-machine-authority.js';

export interface SearchMemoryKnowledgeHit {
  id: string;
  docId: string;
  recordKind: 'knowledge_doc';
  name: string;
  citation: string;
  headingPath: string;
  locationLabel: string;
  excerpt: string;
  summary: string;
  relevanceScore: number;
  vectorScore: number | null;
  lexicalScore: number | null;
  indexStatus: string;
  updatedAt: number;
  source: 'knowledge';
}

export async function searchMountedKnowledgeForMemoryTool(params: {
  query: string;
  limit: number;
  orgUnitIds: readonly string[];
  projectKey: string | null;
  sessionName?: string;
  sharedSession: boolean;
  credentials: { workerUrl: string; serverId: string; token: string } | null;
  loadSharedMachineAuthority?: () => Promise<string | null>;
  refreshSharedMachineAuthority?: RefreshSharedMachineAuthorityFn;
  requireSharedMachineAuthority?: boolean;
  fetchImpl?: typeof fetch;
}): Promise<{ hits: SearchMemoryKnowledgeHit[]; degradedReason?: string }> {
  if (!params.credentials?.workerUrl || !params.credentials.serverId || !params.credentials.token) {
    return { hits: [], degradedReason: 'knowledge_credentials_unavailable' };
  }
  const authority = params.loadSharedMachineAuthority
    ? await params.loadSharedMachineAuthority().catch(() => null)
    : null;
  if (params.requireSharedMachineAuthority && !authority) {
    return { hits: [], degradedReason: 'knowledge_authority_unavailable' };
  }
  const res = await searchScopedKnowledgeClient(
    {
      serverUrl: params.credentials.workerUrl,
      serverId: params.credentials.serverId,
      token: params.credentials.token,
      ...(authority ? { sharedMachineAuthority: authority } : {}),
      refreshSharedMachineAuthority: params.refreshSharedMachineAuthority,
      sessionName: params.sessionName,
      fetchImpl: params.fetchImpl,
      timeoutMs: 8_000,
    },
    {
      query: params.query,
      orgUnitIds: params.orgUnitIds,
      projectKey: params.projectKey,
      sessionName: params.sessionName,
      sharedSession: params.sharedSession,
      mode: 'hybrid',
      limit: params.limit,
    },
  );
  if (!res.ok) {
    return { hits: [], degradedReason: res.error || 'knowledge_search_failed' };
  }
  if (res.data.visibility === 'shared_common' && (res.data as { audienceDigest?: string }).audienceDigest === 'fail_closed') {
    return { hits: [], degradedReason: 'knowledge_shared_audience_unavailable' };
  }
  const hits: SearchMemoryKnowledgeHit[] = (res.data.hits ?? []).map((h) => ({
    id: `${h.docId}:${h.headingPath || h.locationLabel || '0'}`,
    docId: h.docId,
    recordKind: 'knowledge_doc' as const,
    name: h.name,
    citation: h.citation,
    headingPath: h.headingPath,
    locationLabel: h.locationLabel,
    excerpt: h.excerpt,
    summary: `${h.citation}${h.headingPath ? ` [${h.headingPath}]` : ''}: ${h.excerpt}`,
    relevanceScore: h.score,
    vectorScore: h.vectorScore,
    lexicalScore: h.lexicalScore,
    indexStatus: h.indexStatus,
    updatedAt: h.updatedAt,
    source: 'knowledge' as const,
  }));
  return { hits };
}
