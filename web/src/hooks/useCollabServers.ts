/**
 * Shared FULL-server list hook (web) for cross-server `@` mentions.
 *
 * Fetches the signed-in user's FULL IM.codes servers from `/api/server` via a
 * single shared resource, normalizing online presence and remarks. Filtering
 * runs in memory over server name, serverId, remark, or pasted
 * `::(<serverId>)-(<name>)` markers.
 */
import { useMemo } from 'preact/hooks';
import { nfc } from '@shared/machine-reference.js';
import {
  buildServerComposerReference,
  isValidServerReferenceId,
  parseServerReferenceTag,
  type ServerReferenceItem,
} from '@shared/server-reference.js';
import { sanitizeServerRemarkForRead } from '@shared/server-remark.js';
import { apiFetch } from '../api.js';
import { isServerOnline, type OnlineServerInfo } from '../server-selection.js';
import { createSharedResource } from '../stores/shared-resource.js';

export interface CollabServerOption extends ServerReferenceItem {
  serverId: string;
  name: string;
  online: boolean;
  remark: string | null;
  status: string;
  lastHeartbeatAt: number | null;
}

interface RawServerEntry extends Omit<OnlineServerInfo, 'name'> {
  name?: string;
}

function normalizeServerList(raw: unknown): CollabServerOption[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: CollabServerOption[] = [];
  for (const entry of raw as RawServerEntry[]) {
    if (!entry || typeof entry.id !== 'string' || !isValidServerReferenceId(entry.id)) continue;
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    const name = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : entry.id;
    const remark = sanitizeServerRemarkForRead(entry.remark);
    out.push({
      serverId: entry.id,
      name,
      online: isServerOnline(entry),
      remark,
      status: typeof entry.status === 'string' ? entry.status : '',
      lastHeartbeatAt: typeof entry.lastHeartbeatAt === 'number' ? entry.lastHeartbeatAt : null,
    });
  }
  out.sort((a, b) => (
    Number(b.online) - Number(a.online)
    || a.name.localeCompare(b.name)
    || a.serverId.localeCompare(b.serverId)
  ));
  return out;
}

const collabServerResource = createSharedResource<CollabServerOption[]>({
  fetcher: async (): Promise<CollabServerOption[]> => {
    const response = await apiFetch<{ servers?: RawServerEntry[] }>('/api/server');
    return normalizeServerList(response?.servers);
  },
});

/** Filter FULL servers by name, remark, serverId, or pasted `::(<id>)-(<name>)` tag. */
export function filterCollabServers(
  list: readonly CollabServerOption[],
  query?: string,
): CollabServerOption[] {
  const trimmed = (query ?? '').trim();
  if (!trimmed) return [...list];

  const parsedTag = parseServerReferenceTag(trimmed);
  if (parsedTag) {
    return list.filter((s) => s.serverId === parsedTag.serverId);
  }

  const needle = nfc(trimmed).toLowerCase();
  return list.filter((s) => {
    if (nfc(s.name).toLowerCase().includes(needle)) return true;
    if (s.serverId.toLowerCase().includes(needle)) return true;
    if (s.remark && nfc(s.remark).toLowerCase().includes(needle)) return true;
    if (nfc(buildServerComposerReference(s.serverId, s.name)).toLowerCase().includes(needle)) return true;
    return false;
  });
}

export interface UseCollabServersResult {
  servers: CollabServerOption[];
  filtered: CollabServerOption[];
  loaded: boolean;
  loading: boolean;
  error: unknown | null;
  stale: boolean;
  refetch: () => Promise<CollabServerOption[] | null>;
}

const EMPTY_SERVERS: CollabServerOption[] = [];

/** Shared FULL-server list hook. Pass an optional `query` for filtered results. */
export function useCollabServers(query?: string): UseCollabServersResult {
  const snapshot = collabServerResource.use();
  const servers = snapshot.value ?? EMPTY_SERVERS;
  const filtered = useMemo(() => filterCollabServers(servers, query), [servers, query]);
  return {
    servers,
    filtered,
    loaded: snapshot.loaded,
    loading: snapshot.loading,
    error: snapshot.error,
    stale: snapshot.stale,
    refetch: collabServerResource.reload,
  };
}

/** Reload FULL servers into the shared cache. */
export function reloadCollabServers(): Promise<CollabServerOption[] | null> {
  return collabServerResource.reload();
}

/** Test-only: dispose the shared server resource between test cases. */
export function __resetCollabServersForTests(): void {
  collabServerResource.disposeForTests();
}
