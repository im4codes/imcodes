import {
  DELIVERABLE_ITEM_KINDS,
  DELIVERABLE_SOURCES,
  classifyDeliverableMediaCategory,
  computeDeliverableSingleDedupKey,
  type DeliverableItem,
  type DeliverableItemInput,
  type DeliverableRecord,
  type RecordDeliverableInput,
  type UpdateDeliverableInput,
} from '@shared/deliverables.js';
import type { WsClient } from '../ws-client.js';
import type { ChatDeliverableBookmarkTarget } from '../components/ChatFileCapsule.js';
import { inspectLocalPathMetadata } from './deliverable-file-download.js';

export type DeliverableBookmarkLookup =
  | { kind: 'cloud_doc'; cloudDocId: string }
  | { kind: 'local'; serverId: string; resolvedPath: string };

export type DeliverableBookmarkRemovalAction =
  | { kind: 'delete'; id: string }
  | { kind: 'prune'; id: string; items: DeliverableItemInput[] };

export interface DeliverableBookmarkStore {
  sessionDeliverables: readonly DeliverableRecord[];
  record: (input: RecordDeliverableInput) => Promise<DeliverableRecord | null>;
  update: (id: string, patch: UpdateDeliverableInput) => Promise<DeliverableRecord | null>;
  remove: (id: string) => Promise<boolean>;
  refresh: () => Promise<unknown>;
}

export interface ToggleDeliverableBookmarkOptions {
  target: ChatDeliverableBookmarkTarget;
  sourceEventId?: string;
  sourceEventTs?: number;
  deliverablesEnabled: boolean;
  serverId: string | null | undefined;
  sessionId: string | null | undefined;
  workdir?: string | null;
  fileScopeSessionName?: string | null;
  ws?: WsClient | null;
  deliverables: DeliverableBookmarkStore;
  resolvePath: (path: string) => string;
  showNotice: (text: string, level: 'info' | 'error') => void;
  t: (key: string, opts?: Record<string, unknown>) => string;
}

interface SessionToggleQueueEntry {
  tail: Promise<void>;
  pendingCount: number;
  overrides: Map<string, DeliverableRecord | null>;
}

const inflightBookmarkToggles = new Set<string>();
const sessionToggleQueues = new Map<string, SessionToggleQueueEntry>();

function applyRecordOverrides(
  base: readonly DeliverableRecord[],
  overrides: ReadonlyMap<string, DeliverableRecord | null>,
): DeliverableRecord[] {
  if (overrides.size === 0) return [...base];
  const seen = new Set<string>();
  const out: DeliverableRecord[] = [];
  for (const rec of base) {
    seen.add(rec.id);
    if (overrides.has(rec.id)) {
      const next = overrides.get(rec.id);
      if (next) out.push(next);
    } else {
      out.push(rec);
    }
  }
  for (const [id, rec] of overrides) {
    if (!seen.has(id) && rec) out.push(rec);
  }
  return out;
}

function enqueueSessionToggle(
  sessionQueueKey: string,
  task: (overrides: Map<string, DeliverableRecord | null>) => Promise<void>,
): Promise<void> {
  let entry = sessionToggleQueues.get(sessionQueueKey);
  const isIdle = !entry;
  if (!entry) {
    entry = { tail: Promise.resolve(), pendingCount: 0, overrides: new Map() };
    sessionToggleQueues.set(sessionQueueKey, entry);
  }
  entry.pendingCount += 1;
  const currentEntry = entry;
  let run: Promise<void>;
  if (isIdle) {
    try {
      run = Promise.resolve(task(currentEntry.overrides));
    } catch (err) {
      run = Promise.reject(err);
    }
  } else {
    run = currentEntry.tail
      .catch(() => undefined)
      .then(() => task(currentEntry.overrides));
  }
  const wrapped = run.finally(() => {
    currentEntry.pendingCount -= 1;
    if (currentEntry.pendingCount <= 0 && sessionToggleQueues.get(sessionQueueKey) === currentEntry) {
      sessionToggleQueues.delete(sessionQueueKey);
    }
  });
  currentEntry.tail = wrapped;
  return wrapped;
}

export function matchesDeliverableBookmarkItem(
  item: Pick<DeliverableItem, 'kind' | 'serverId' | 'targetPath' | 'cloudDocId'>,
  lookup: DeliverableBookmarkLookup,
): boolean {
  if (lookup.kind === 'cloud_doc') {
    if (!lookup.cloudDocId) return false;
    return item.kind === DELIVERABLE_ITEM_KINDS.CLOUD_DOC
      && (item.cloudDocId?.trim() ?? '') === lookup.cloudDocId;
  }
  if (!lookup.serverId || !lookup.resolvedPath) return false;
  return (item.kind === DELIVERABLE_ITEM_KINDS.LOCAL_FILE || item.kind === DELIVERABLE_ITEM_KINDS.LOCAL_DIR)
    && item.serverId === lookup.serverId
    && (item.targetPath?.trim() ?? '') === lookup.resolvedPath;
}

export function deliverableItemToInput(item: DeliverableItem): DeliverableItemInput {
  return {
    kind: item.kind,
    name: item.name,
    note: item.note,
    // Always pass serverId explicitly (including null for deleted machines) so the
    // server never rewrites a surviving bundle sub-item to the parent's server_id.
    serverId: item.serverId,
    serverName: item.serverName,
    targetPath: item.targetPath,
    cloudDocId: item.cloudDocId,
    targetUrl: item.targetUrl,
    mediaCategory: item.mediaCategory,
    mimeType: item.mimeType,
    sizeBytes: item.sizeBytes,
  };
}

export function planDeliverableBookmarkRemoval(
  sessionDeliverables: readonly DeliverableRecord[],
  lookup: DeliverableBookmarkLookup,
): DeliverableBookmarkRemovalAction[] {
  const actions: DeliverableBookmarkRemovalAction[] = [];
  for (const rec of sessionDeliverables) {
    let matched = false;
    const remaining: DeliverableItem[] = [];
    for (const item of rec.items) {
      if (matchesDeliverableBookmarkItem(item, lookup)) {
        matched = true;
      } else {
        remaining.push(item);
      }
    }
    if (!matched) continue;
    if (remaining.length === 0) {
      actions.push({ kind: 'delete', id: rec.id });
    } else {
      actions.push({ kind: 'prune', id: rec.id, items: remaining.map(deliverableItemToInput) });
    }
  }
  return actions;
}

function buildLookupAndFlightKey(
  target: ChatDeliverableBookmarkTarget,
  serverId: string,
  sessionId: string,
  resolvePath: (path: string) => string,
): { lookup: DeliverableBookmarkLookup | null; flightKey: string | null } {
  if (target.kind === DELIVERABLE_ITEM_KINDS.CLOUD_DOC) {
    const cloudDocId = target.cloudDocId?.trim() ?? '';
    if (!cloudDocId) return { lookup: null, flightKey: null };
    return {
      lookup: { kind: 'cloud_doc', cloudDocId },
      flightKey: `${serverId}\0${sessionId}\0cdoc\0${cloudDocId}`,
    };
  }
  const rawPath = target.targetPath?.trim() ?? '';
  if (!rawPath) return { lookup: null, flightKey: null };
  const resolvedPath = resolvePath(rawPath).trim();
  if (!resolvedPath) return { lookup: null, flightKey: null };
  return {
    lookup: { kind: 'local', serverId, resolvedPath },
    flightKey: `${serverId}\0${sessionId}\0local\0${resolvedPath}`,
  };
}

export async function toggleDeliverableBookmarkFromMessage({
  target,
  sourceEventId,
  sourceEventTs,
  deliverablesEnabled,
  serverId,
  sessionId,
  workdir,
  fileScopeSessionName,
  ws,
  deliverables,
  resolvePath,
  showNotice,
  t,
}: ToggleDeliverableBookmarkOptions): Promise<void> {
  if (!deliverablesEnabled || !serverId || !sessionId) return;
  const isLocal = target.kind === 'local_auto'
    || target.kind === DELIVERABLE_ITEM_KINDS.LOCAL_FILE
    || target.kind === DELIVERABLE_ITEM_KINDS.LOCAL_DIR;

  const { lookup, flightKey } = buildLookupAndFlightKey(target, serverId, sessionId, resolvePath);
  if (!lookup || !flightKey) {
    if (isLocal) {
      showNotice(t('deliverables.fileMissing'), 'error');
    } else {
      showNotice(t('deliverables.requestFailed'), 'error');
    }
    return;
  }

  if (inflightBookmarkToggles.has(flightKey)) return;
  inflightBookmarkToggles.add(flightKey);
  const sessionQueueKey = `${serverId}\0${sessionId}`;
  try {
    await enqueueSessionToggle(sessionQueueKey, async (overrides) => {
      // Check existing bookmarks BEFORE calling daemon stat so offline machines or
      // deleted source files can always be unbookmarked cleanly. Overlay latest records
      // returned by earlier queued toggles in the same session so concurrent removals
      // from a shared bundle never resurrect an item from a stale render snapshot.
      const effectiveDeliverables = applyRecordOverrides(deliverables.sessionDeliverables, overrides);
      const removalActions = planDeliverableBookmarkRemoval(effectiveDeliverables, lookup);
      if (removalActions.length > 0) {
        let allOk = true;
        for (const action of removalActions) {
          let ok = false;
          if (action.kind === 'delete') {
            ok = await deliverables.remove(action.id);
            if (ok) overrides.set(action.id, null);
          } else {
            const updated = await deliverables.update(action.id, { items: action.items });
            ok = Boolean(updated);
            if (updated) overrides.set(updated.id, updated);
          }
          if (!ok) {
            allOk = false;
          }
        }
        if (allOk) {
          showNotice(t('deliverables.removedToast', { title: target.name }), 'info');
        } else {
          showNotice(t('deliverables.requestFailed'), 'error');
          void deliverables.refresh();
        }
        return;
      }

      let resolvedKind: DeliverableItem['kind'] = lookup.kind === 'cloud_doc'
        ? DELIVERABLE_ITEM_KINDS.CLOUD_DOC
        : DELIVERABLE_ITEM_KINDS.LOCAL_FILE;
      let resolvedPath: string | undefined = lookup.kind === 'local' ? lookup.resolvedPath : undefined;
      let resolvedSizeBytes: number | undefined;

      if (lookup.kind === 'local') {
        if (!ws) {
          showNotice(t('deliverables.serverOffline', { server: serverId }), 'error');
          return;
        }
        try {
          const meta = await inspectLocalPathMetadata(ws, lookup.resolvedPath, fileScopeSessionName ?? undefined);
          if (!meta.exists) {
            showNotice(t('deliverables.fileMissing'), 'error');
            return;
          }
          resolvedKind = meta.isDir ? DELIVERABLE_ITEM_KINDS.LOCAL_DIR : DELIVERABLE_ITEM_KINDS.LOCAL_FILE;
          resolvedPath = meta.resolvedPath || lookup.resolvedPath;
          resolvedSizeBytes = meta.sizeBytes;
        } catch {
          showNotice(t('deliverables.saveStatFailed'), 'error');
          return;
        }
      }

      const itemInput: DeliverableItemInput = {
        kind: resolvedKind,
        name: target.name,
        serverId,
        ...(lookup.kind === 'local' && resolvedPath ? { targetPath: resolvedPath } : {}),
        ...(lookup.kind === 'local' && typeof resolvedSizeBytes === 'number' ? { sizeBytes: resolvedSizeBytes } : {}),
        ...(lookup.kind === 'cloud_doc' ? { cloudDocId: lookup.cloudDocId } : {}),
        mediaCategory: classifyDeliverableMediaCategory(resolvedKind, resolvedPath ?? target.name),
      };
      const dedupKey = computeDeliverableSingleDedupKey(itemInput, serverId);
      const saved = await deliverables.record({
        title: target.name,
        ...(dedupKey ? { dedupKey } : {}),
        source: DELIVERABLE_SOURCES.MANUAL,
        serverId,
        sessionName: sessionId,
        ...(workdir ? { projectDir: workdir } : {}),
        ...(sourceEventId ? { sourceEventId } : {}),
        ...(typeof sourceEventTs === 'number' && Number.isFinite(sourceEventTs) && sourceEventTs > 0
          ? { sourceEventTs: Math.floor(sourceEventTs) }
          : {}),
        items: [itemInput],
      });
      if (saved) {
        overrides.set(saved.id, saved);
        showNotice(t('deliverables.savedToast', { title: saved.title }), 'info');
      } else {
        showNotice(t('deliverables.requestFailed'), 'error');
        void deliverables.refresh();
      }
    });
  } finally {
    inflightBookmarkToggles.delete(flightKey);
  }
}
