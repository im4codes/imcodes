import { CLOUD_DOCS_API_PATH, type CloudDocFolder, type CloudDocItem, type SharedCloudDocItem, type SharedCloudFolderItem } from '@shared/cloud-docs.js';
import {
  KNOWLEDGE_MOUNT_API_PATH,
  type KnowledgeL0Resolution,
  type KnowledgeMountEnrichedItem,
  type KnowledgeMountMode,
  type KnowledgeMountRecord,
  type KnowledgeMountScopeType,
  type KnowledgeMountTargetType,
} from '@shared/knowledge-mounts.js';
import { ApiError, apiFetch } from '../../api.js';

export interface KnowledgeMountOverviewResponse {
  scopeType: KnowledgeMountScopeType;
  scopeId: string;
  inheritUserMounts: boolean;
  explicitInheritPrefAtCurrentScope: boolean;
  ownMounts: KnowledgeMountEnrichedItem[];
  inheritedMounts: KnowledgeMountEnrichedItem[];
  legacyPins: KnowledgeMountEnrichedItem[];
  effectiveL0: KnowledgeL0Resolution;
  visibility: 'actor_private' | 'shared_common';
  audienceDigest?: string;
}

export interface FolderOutlineResponse {
  ok: true;
  folderId: string | null;
  folderName: string;
  docCount: number;
  folderCount: number;
  indexedCount: number;
  lexicalOnlyCount: number;
  pendingCount: number;
  unsupportedCount: number;
  totalChunks: number;
  docs: Array<{
    docId: string;
    name: string;
    ext: string;
    citation: string;
    folderId: string | null;
    groupPath: string;
    summary: string;
    indexStatus: string;
    indexedChunks: number;
    headings: string[];
    updatedAt: number;
  }>;
  markdown: string;
  visibility: 'actor_private' | 'shared_common';
}

export interface CloudDocsCatalogResponse {
  folders: CloudDocFolder[];
  docs: CloudDocItem[];
  sharedFolders: SharedCloudFolderItem[];
  sharedDocs: SharedCloudDocItem[];
}

export interface KnowledgeMountRequestOptions {
  serverId?: string | null;
  accountUserId?: string | null;
  sharedSession?: boolean;
}

type InvalidationListener = () => void;
const listeners = new Set<InvalidationListener>();

export function subscribeKnowledgeMountsUpdated(listener: InvalidationListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function notifyKnowledgeMountsUpdated(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // Ignore individual subscriber errors.
    }
  }
}

function formatApiError(err: unknown): Error {
  if (err instanceof ApiError) {
    return new Error(err.message || `HTTP ${err.status}`);
  }
  return err instanceof Error ? err : new Error(String(err));
}

function expectedUserOpt(accountUserId?: string | null): { expectedUserId?: string } {
  const clean = accountUserId?.trim();
  return clean ? { expectedUserId: clean } : {};
}

function appendServerId(params: URLSearchParams, serverId?: string | null): void {
  if (serverId?.trim()) params.set('serverId', serverId.trim());
}

export async function fetchKnowledgeMountOverview(query: {
  scopeType: KnowledgeMountScopeType;
  scopeId?: string;
  orgUnitIds?: readonly string[];
  projectKey?: string | null;
  sessionName?: string | null;
  serverId?: string | null;
  accountUserId?: string | null;
  sharedSession?: boolean;
}): Promise<KnowledgeMountOverviewResponse> {
  const params = new URLSearchParams();
  appendServerId(params, query.serverId);
  params.set('scopeType', query.scopeType);
  if (query.scopeId !== undefined && query.scopeId !== '') params.set('scopeId', query.scopeId);
  if (query.orgUnitIds && query.orgUnitIds.length > 0) params.set('orgUnitIds', query.orgUnitIds.join(','));
  if (query.projectKey?.trim()) params.set('projectKey', query.projectKey.trim());
  if (query.sessionName?.trim()) params.set('sessionName', query.sessionName.trim());
  if (query.sharedSession) params.set('sharedSession', '1');
  try {
    return await apiFetch<KnowledgeMountOverviewResponse>(
      `${KNOWLEDGE_MOUNT_API_PATH}?${params.toString()}`,
      { method: 'GET', ...expectedUserOpt(query.accountUserId) },
    );
  } catch (err) {
    throw formatApiError(err);
  }
}

export async function saveKnowledgeMountApi(
  body: {
    scopeType: KnowledgeMountScopeType;
    scopeId?: string;
    targetType: KnowledgeMountTargetType;
    targetId: string;
    mountMode: KnowledgeMountMode;
    note?: string;
  },
  opts: KnowledgeMountRequestOptions = {},
): Promise<{ mount: KnowledgeMountRecord }> {
  const params = new URLSearchParams();
  appendServerId(params, opts.serverId);
  const qs = params.toString();
  try {
    const res = await apiFetch<{ mount: KnowledgeMountRecord }>(
      `${KNOWLEDGE_MOUNT_API_PATH}${qs ? `?${qs}` : ''}`,
      { method: 'POST', body: JSON.stringify(body), ...expectedUserOpt(opts.accountUserId) },
    );
    notifyKnowledgeMountsUpdated();
    return res;
  } catch (err) {
    throw formatApiError(err);
  }
}

export async function deleteKnowledgeMountApi(
  mountId: string,
  opts: KnowledgeMountRequestOptions = {},
): Promise<{ ok: boolean }> {
  const params = new URLSearchParams();
  appendServerId(params, opts.serverId);
  const qs = params.toString();
  try {
    const res = await apiFetch<{ ok: boolean }>(
      `${KNOWLEDGE_MOUNT_API_PATH}/${encodeURIComponent(mountId)}${qs ? `?${qs}` : ''}`,
      { method: 'DELETE', ...expectedUserOpt(opts.accountUserId) },
    );
    notifyKnowledgeMountsUpdated();
    return res;
  } catch (err) {
    throw formatApiError(err);
  }
}

export async function updateKnowledgeScopePrefsApi(
  body: {
    scopeType: KnowledgeMountScopeType;
    scopeId: string;
    inheritUserMounts: boolean;
  },
  opts: KnowledgeMountRequestOptions = {},
): Promise<{ pref: { inheritUserMounts: boolean } }> {
  const params = new URLSearchParams();
  appendServerId(params, opts.serverId);
  const qs = params.toString();
  try {
    const res = await apiFetch<{ pref: { inheritUserMounts: boolean } }>(
      `${KNOWLEDGE_MOUNT_API_PATH}/prefs${qs ? `?${qs}` : ''}`,
      { method: 'PUT', body: JSON.stringify(body), ...expectedUserOpt(opts.accountUserId) },
    );
    notifyKnowledgeMountsUpdated();
    return res;
  } catch (err) {
    throw formatApiError(err);
  }
}

export async function migrateLegacyPinApi(
  body: {
    targetType: KnowledgeMountTargetType;
    targetId: string;
    targetScopeType: KnowledgeMountScopeType;
    targetScopeId: string;
  },
  opts: KnowledgeMountRequestOptions = {},
): Promise<{ mount: KnowledgeMountRecord; clearedLegacyPin: boolean }> {
  const params = new URLSearchParams();
  appendServerId(params, opts.serverId);
  const qs = params.toString();
  try {
    const res = await apiFetch<{ mount: KnowledgeMountRecord; clearedLegacyPin: boolean }>(
      `${KNOWLEDGE_MOUNT_API_PATH}/migrate-legacy-pin${qs ? `?${qs}` : ''}`,
      { method: 'POST', body: JSON.stringify(body), ...expectedUserOpt(opts.accountUserId) },
    );
    notifyKnowledgeMountsUpdated();
    return res;
  } catch (err) {
    throw formatApiError(err);
  }
}

export async function fetchFolderOutlineApi(
  folderId: string,
  opts: KnowledgeMountRequestOptions & {
    sessionName?: string | null;
    orgUnitIds?: readonly string[];
    projectKey?: string | null;
  } = {},
): Promise<FolderOutlineResponse> {
  const params = new URLSearchParams();
  appendServerId(params, opts.serverId);
  if (opts.sessionName?.trim()) params.set('sessionName', opts.sessionName.trim());
  if (opts.orgUnitIds && opts.orgUnitIds.length > 0) params.set('orgUnitIds', opts.orgUnitIds.join(','));
  if (opts.projectKey?.trim()) params.set('projectKey', opts.projectKey.trim());
  if (opts.sharedSession) params.set('sharedSession', '1');
  const qs = params.toString();
  try {
    return await apiFetch<FolderOutlineResponse>(
      `${KNOWLEDGE_MOUNT_API_PATH}/folder-outline/${encodeURIComponent(folderId)}${qs ? `?${qs}` : ''}`,
      { method: 'GET', ...expectedUserOpt(opts.accountUserId) },
    );
  } catch (err) {
    throw formatApiError(err);
  }
}

export async function fetchCloudDocsCatalogApi(
  accountUserId?: string | null,
): Promise<CloudDocsCatalogResponse> {
  try {
    return await apiFetch<CloudDocsCatalogResponse>(
      `${CLOUD_DOCS_API_PATH}?folderId=*`,
      { method: 'GET', ...expectedUserOpt(accountUserId) },
    );
  } catch (err) {
    throw formatApiError(err);
  }
}

export interface KnowledgeProjectSessionLike {
  name?: string | null;
  label?: string | null;
  project?: string | null;
  parentSession?: string | null;
  contextNamespace?: { projectId?: string | null } | null;
}

/**
 * Build project selector options for the Knowledge Mount tab:
 * - The explicit active session keeps its real `sessionName`/`parentSession` so
 *   its exact department inheritance chain is never overwritten by a sibling session.
 * - Other projects omit arbitrary sibling session identity so their org chains
 *   resolve strictly from project-level bindings.
 */
export function buildKnowledgeProjectOptions(
  sessions: readonly KnowledgeProjectSessionLike[],
  activeSession: KnowledgeProjectSessionLike | null | undefined,
  serverId: string | null | undefined,
): Array<{
  key: string;
  label: string;
  projectName?: string | null;
  canonicalProjectKey?: string | null;
  sessionName?: string | null;
  parentSession?: string | null;
  serverId?: string | null;
}> {
  const byKey = new Map<string, {
    key: string;
    label: string;
    projectName?: string | null;
    canonicalProjectKey?: string | null;
    sessionName?: string | null;
    parentSession?: string | null;
    serverId?: string | null;
  }>();
  const activeKey = (activeSession?.contextNamespace?.projectId || activeSession?.project || '').trim();
  if (activeSession && activeKey) {
    const pName = activeSession.project?.trim() || null;
    const cKey = activeSession.contextNamespace?.projectId?.trim() || null;
    byKey.set(activeKey, {
      key: activeKey,
      label: pName ? (pName !== activeKey ? `${pName} (${activeKey})` : pName) : (activeSession.label || activeKey),
      projectName: pName,
      canonicalProjectKey: cKey,
      sessionName: activeSession.name?.trim() || null,
      parentSession: activeSession.parentSession?.trim() || null,
      serverId: serverId ?? null,
    });
  }
  for (const s of sessions) {
    const key = (s.contextNamespace?.projectId || s.project || '').trim();
    if (!key || byKey.has(key)) continue;
    const pName = s.project?.trim() || null;
    const cKey = s.contextNamespace?.projectId?.trim() || null;
    byKey.set(key, {
      key,
      label: pName ? (pName !== key ? `${pName} (${key})` : pName) : (s.label || key),
      projectName: pName,
      canonicalProjectKey: cKey,
      sessionName: null,
      parentSession: null,
      serverId: serverId ?? null,
    });
  }
  return [...byKey.values()];
}
