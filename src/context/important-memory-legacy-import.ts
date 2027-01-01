/**
 * One-time lossless background import of local legacy `context_observations`
 * into cloud-authoritative Important Memory (`project` + `on_demand`).
 *
 * Guarantees:
 * - Requires an explicit authenticated `userId` (never falls back to `'default'`).
 * - Uses the shared `LegacyObservationImportItemDto` (`projectKey`).
 * - Imports ONLY valid (`active` / `promoted`) observations from namespaces
 *   owned by this user that resolve to a real canonical `projectId` (never
 *   imports `rejected`/`superseded` as `active`, never falls back to raw `namespaceId`).
 * - Paginates through ALL rows (handles 2,001+ observations safely).
 * - Never deletes or mutates legacy `context_observations` rows.
 * - Only marks done when `failedBatches === 0 && rejected === 0 && unmappedActive === 0`.
 */

import {
  IMPORTANT_MEMORY_API_PATH,
  IMPORTANT_MEMORY_LEGACY_IMPORT_VERSION,
  IMPORTANT_MEMORY_MAX_IMPORT_BATCH,
  type ImportantMemoryImportResponse,
  type LegacyObservationImportItemDto,
} from '../../shared/important-memory.js';
import { observationContentText, observationSummaryText } from '../../shared/memory-observation.js';
import { getContextStoreClient } from '../store/context-store-worker-client.js';
import type { ContextNamespaceRow, ContextObservationRow } from '../store/context-store.js';
import {
  getLegacyImportWatermark,
  setLegacyImportWatermark,
} from './important-memory-cache.js';

export type LegacyObservationImportPayloadItem = LegacyObservationImportItemDto;

export interface RunLegacyObservationImportOptions {
  workerUrl: string;
  serverId: string;
  token: string;
  userId?: string;
  fetchImpl?: typeof fetch;
  authHeaders?: Record<string, string>;
  dbPath?: string;
  force?: boolean;
  pageSize?: number;
  observationsOverride?: readonly ContextObservationRow[];
  projectKeyByNamespaceId?: ReadonlyMap<string, string>;
}

export interface RunLegacyObservationImportResult {
  skipped: boolean;
  totalFound: number;
  imported: number;
  duplicates: number;
  rejected: number;
  unmappedActive: number;
  skippedInactive: number;
  /** Back-compat alias (`duplicates + rejected`). */
  alreadyExisted: number;
  failedBatches: number;
  watermarkKey: string;
}

const DEFAULT_PAGE_SIZE = 500;

export function buildLegacyImportWatermarkKey(serverId: string, userId: string): string {
  const cleanUser = userId.trim();
  const cleanServer = serverId.trim() || 'default';
  return `legacy_observations_import_${IMPORTANT_MEMORY_LEGACY_IMPORT_VERSION}:${cleanUser}:${cleanServer}`;
}

function buildObservationTitle(row: ContextObservationRow): string {
  const summary = observationSummaryText(row.content).trim();
  if (summary) return [...summary].slice(0, 120).join('');
  const text = observationContentText(row.content).trim();
  if (text) return [...text.replace(/\s+/gu, ' ')].slice(0, 80).join('');
  return `Legacy observation ${row.id.slice(0, 8)}`;
}

function mapCategory(row: ContextObservationRow): string {
  const cls = String(row.class || '').toLowerCase();
  if (cls.includes('preference')) return 'preference';
  if (cls.includes('rule') || cls.includes('constraint')) return 'rule';
  if (cls.includes('decision')) return 'decision';
  if (cls.includes('workflow')) return 'workflow';
  return 'fact';
}

function isImportableObservationState(state: string | undefined | null): boolean {
  return state === 'active' || state === 'promoted';
}

export async function collectLegacyObservationImportItems(options: {
  userId: string;
  observationsOverride?: readonly ContextObservationRow[];
  projectKeyByNamespaceId?: ReadonlyMap<string, string>;
  pageSize?: number;
}): Promise<{
  items: LegacyObservationImportPayloadItem[];
  unmappedActive: number;
  skippedInactive: number;
  namespaceLoadFailed: boolean;
}> {
  const cleanUserId = options.userId.trim();
  const client = getContextStoreClient();
  const nsMap = new Map<string, string>();
  const foreignNsIds = new Set<string>();
  let namespaceLoadFailed = false;

  if (options.projectKeyByNamespaceId) {
    for (const [k, v] of options.projectKeyByNamespaceId) {
      if (v.trim()) nsMap.set(k, v.trim());
    }
  } else {
    try {
      const namespaces = await client.run<ContextNamespaceRow[]>('listContextNamespaces', []);
      if (!Array.isArray(namespaces)) {
        namespaceLoadFailed = true;
      } else {
        for (const ns of namespaces) {
          const nsOwner = typeof ns.userId === 'string' ? ns.userId.trim() : '';
          if (nsOwner && nsOwner !== cleanUserId) {
            foreignNsIds.add(ns.id);
            continue;
          }
          if (ns.projectId?.trim()) nsMap.set(ns.id, ns.projectId.trim());
        }
      }
    } catch {
      namespaceLoadFailed = true;
    }
  }

  if (namespaceLoadFailed) {
    return { items: [], unmappedActive: 0, skippedInactive: 0, namespaceLoadFailed: true };
  }

  let rows: ContextObservationRow[];
  if (options.observationsOverride) {
    rows = [...options.observationsOverride];
  } else {
    const pageSize = Math.max(1, Math.min(1_000, Math.trunc(options.pageSize ?? DEFAULT_PAGE_SIZE)));
    rows = [];
    let offset = 0;
    while (true) {
      const page = await client.run<ContextObservationRow[]>('listContextObservations', [
        { limit: pageSize, offset },
      ]);
      if (!Array.isArray(page) || page.length === 0) break;
      rows.push(...page);
      if (page.length < pageSize) break;
      offset += page.length;
    }
  }

  const items: LegacyObservationImportPayloadItem[] = [];
  let unmappedActive = 0;
  let skippedInactive = 0;
  for (const row of rows) {
    if (foreignNsIds.has(row.namespaceId)) continue;
    if (!isImportableObservationState(row.state)) {
      skippedInactive += 1;
      continue;
    }
    const content = observationContentText(row.content).trim();
    if (!content) continue;
    // Never fall back to raw namespaceId — unmapped namespaces stay pending for retry.
    const projectKey = nsMap.get(row.namespaceId)?.trim();
    if (!projectKey) {
      unmappedActive += 1;
      continue;
    }
    items.push({
      legacySourceId: `obs:${row.id}`,
      projectKey,
      title: buildObservationTitle(row),
      content,
      category: mapCategory(row),
      ...(Number.isFinite(row.createdAt) ? { createdAt: row.createdAt } : {}),
      ...(Number.isFinite(row.updatedAt) ? { updatedAt: row.updatedAt } : {}),
    });
  }
  return { items, unmappedActive, skippedInactive, namespaceLoadFailed: false };
}

export async function runOneTimeLegacyObservationImport(
  options: RunLegacyObservationImportOptions,
): Promise<RunLegacyObservationImportResult> {
  const cleanUserId = options.userId?.trim() || '';
  if (!cleanUserId) {
    // Do not run or record a watermark without a real authenticated userId.
    return {
      skipped: true,
      totalFound: 0,
      imported: 0,
      duplicates: 0,
      rejected: 0,
      unmappedActive: 0,
      skippedInactive: 0,
      alreadyExisted: 0,
      failedBatches: 0,
      watermarkKey: '',
    };
  }
  const watermarkKey = buildLegacyImportWatermarkKey(options.serverId, cleanUserId);
  if (!options.force && getLegacyImportWatermark(watermarkKey, options.dbPath) === 'done') {
    return {
      skipped: true,
      totalFound: 0,
      imported: 0,
      duplicates: 0,
      rejected: 0,
      unmappedActive: 0,
      skippedInactive: 0,
      alreadyExisted: 0,
      failedBatches: 0,
      watermarkKey,
    };
  }

  let collected: Awaited<ReturnType<typeof collectLegacyObservationImportItems>>;
  try {
    collected = await collectLegacyObservationImportItems({
      userId: cleanUserId,
      observationsOverride: options.observationsOverride,
      projectKeyByNamespaceId: options.projectKeyByNamespaceId,
      pageSize: options.pageSize,
    });
  } catch {
    return {
      skipped: false,
      totalFound: 0,
      imported: 0,
      duplicates: 0,
      rejected: 0,
      unmappedActive: 0,
      skippedInactive: 0,
      alreadyExisted: 0,
      failedBatches: 1,
      watermarkKey,
    };
  }

  if (collected.namespaceLoadFailed) {
    return {
      skipped: false,
      totalFound: 0,
      imported: 0,
      duplicates: 0,
      rejected: 0,
      unmappedActive: 0,
      skippedInactive: 0,
      alreadyExisted: 0,
      failedBatches: 1,
      watermarkKey,
    };
  }

  const { items, unmappedActive, skippedInactive } = collected;
  if (items.length === 0) {
    if (unmappedActive === 0) {
      setLegacyImportWatermark('done', watermarkKey, options.dbPath);
    }
    return {
      skipped: false,
      totalFound: 0,
      imported: 0,
      duplicates: 0,
      rejected: 0,
      unmappedActive,
      skippedInactive,
      alreadyExisted: 0,
      failedBatches: 0,
      watermarkKey,
    };
  }

  const fetchFn = options.fetchImpl ?? fetch;
  const url = `${options.workerUrl.replace(/\/+$/, '')}${IMPORTANT_MEMORY_API_PATH}/import-legacy?serverId=${encodeURIComponent(options.serverId)}`;
  let imported = 0;
  let duplicates = 0;
  let rejected = 0;
  let failedBatches = 0;

  for (let i = 0; i < items.length; i += IMPORTANT_MEMORY_MAX_IMPORT_BATCH) {
    const batch = items.slice(i, i + IMPORTANT_MEMORY_MAX_IMPORT_BATCH);
    try {
      const resp = await fetchFn(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${options.token}`,
          ...(options.authHeaders ?? {}),
        },
        body: JSON.stringify({ items: batch }),
      });
      if (!resp.ok) {
        failedBatches += 1;
        continue;
      }
      const data = await resp.json() as Partial<ImportantMemoryImportResponse>;
      const batchImported = Number(data.imported ?? 0);
      const batchDuplicates = Number(data.duplicates ?? 0);
      const batchRejected = Number(data.rejected ?? (data.rejectedItems?.length ?? 0));
      imported += batchImported;
      duplicates += batchDuplicates;
      rejected += batchRejected;
      if (batchImported + batchDuplicates + batchRejected < batch.length) {
        failedBatches += 1;
      }
    } catch {
      failedBatches += 1;
    }
  }

  if (failedBatches === 0 && rejected === 0 && unmappedActive === 0) {
    setLegacyImportWatermark('done', watermarkKey, options.dbPath);
  }

  return {
    skipped: false,
    totalFound: items.length,
    imported,
    duplicates,
    rejected,
    unmappedActive,
    skippedInactive,
    alreadyExisted: duplicates + rejected,
    failedBatches,
    watermarkKey,
  };
}
