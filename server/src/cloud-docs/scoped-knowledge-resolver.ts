/**
 * Strict-ACL, zero-LLM 3-layer Knowledge Base resolver (`user` -> `org_unit`
 * ancestor chain -> `project`).
 *
 * Security & privacy invariants (Mount != Permission):
 * - Every resolved doc ID passes live `resolveAccessibleCloudDocsForSearch`
 *   (including multi-user shared-session audience intersection, fail-closed).
 * - Inaccessible or deleted/trashed docs and folders are silently dropped
 *   BEFORE computing L0 counts, sample names, outlines, or L2 search results.
 * - `user`-scope mounts AND legacy `ai_index_mode='pin'` global pins are
 *   STRICTLY excluded in multi-user shared sessions AND whenever
 *   `inheritUserMounts === false` on the active project or org_unit chain.
 * - Folders with `> KNOWLEDGE_MOUNT_INLINE_DOC_LIMIT` (15) effective accessible
 *   docs auto-collapse to a 1-line deterministic `[KnowledgeBase: ...]` entry.
 */

import { createHash } from 'node:crypto';
import {
  CLOUD_DOC_AUDIENCE_DIGEST_FAIL_CLOSED,
  CLOUD_DOC_SEARCH_VISIBILITY,
  CLOUD_DOC_VECTOR_INDEX_STATUSES,
  type CloudDocSearchMode,
  type CloudDocSearchResponse,
  type CloudDocVectorIndexStatus,
} from '../../../shared/cloud-doc-search.js';
import {
  KNOWLEDGE_MOUNT_INLINE_DOC_LIMIT,
  KNOWLEDGE_MOUNT_L0_MAX_TOKENS,
  KNOWLEDGE_MOUNT_LEGACY_ID_PREFIX,
  KNOWLEDGE_MOUNT_MODES,
  KNOWLEDGE_MOUNT_SAMPLE_DOCS_COUNT,
  KNOWLEDGE_MOUNT_SCOPE_TYPES,
  KNOWLEDGE_MOUNT_TARGET_TYPES,
  formatKnowledgeScopeLabel,
  renderKnowledgeDocsBlock,
  type KnowledgeL0DocEntry,
  type KnowledgeL0Entry,
  type KnowledgeL0FolderEntry,
  type KnowledgeMountEnrichedItem,
  type KnowledgeMountMode,
  type KnowledgeMountRecord,
  type KnowledgeMountScopeType,
  type KnowledgeMountTargetType,
} from '../../../shared/knowledge-mounts.js';
import { estimateMemoryTokens } from '../../../shared/important-memory.js';
import type { Database } from '../db/client.js';
import {
  listCloudDocFolders,
  listSharedCloudItemsForUser,
} from '../db/cloud-docs.js';
import {
  listKnowledgeMountsForUser,
  listKnowledgeScopePrefsForUser,
  listLegacyPinnedItemsForUser,
  resolveEffectiveInheritUserMounts,
} from '../db/knowledge-mounts.js';
import {
  resolveAccessibleCloudDocsForSearch,
  searchCloudDocChunks,
  type AccessibleCloudDocEntry,
  type CloudDocSharedSessionAudience,
} from './vector-index.js';

interface AccessibleFolderNode {
  id: string;
  name: string;
  parentId: string | null;
  shared: boolean;
}

export interface ResolveScopedKnowledgeParams {
  ownerUserId: string;
  actorUserId: string;
  sharedAudience?: CloudDocSharedSessionAudience;
  /** Explicit shared-session flag decoupled from audience list length so incomplete audiences fail closed. */
  sharedMode?: boolean;
  orgUnitAncestorIds?: readonly string[];
  projectKey?: string | null;
  maxTokens?: number;
}

export interface ResolvedScopedKnowledgeResult {
  entries: KnowledgeL0Entry[];
  effectiveDocIds: string[];
  effectiveDocCount: number;
  foldedFolderCount: number;
  inheritUserMounts: boolean;
  explicitInheritPrefAtCurrentScope: boolean;
  visibility: 'actor_private' | 'shared_common';
  audienceDigest?: string;
  fingerprint: string;
  renderedBlock: string;
  estimatedTokens: number;
}

interface EffectiveDocAttribution {
  doc: AccessibleCloudDocEntry;
  included: boolean;
  sourceMountId: string;
  sourceScopeType: KnowledgeMountScopeType;
  sourceScopeId: string;
  sourceTargetType: KnowledgeMountTargetType;
  sourceFolderId: string | null;
  fromLegacyPin: boolean;
}

function isMultiUserAudience(sharedAudience?: CloudDocSharedSessionAudience, explicitSharedMode?: boolean): boolean {
  if (explicitSharedMode) return true;
  if (!sharedAudience) return false;
  if (!sharedAudience.ownerUserId) return true;
  const uniq = new Set(
    [
      sharedAudience.ownerUserId,
      sharedAudience.actingUserId,
      ...sharedAudience.collaboratorUserIds,
    ]
      .map((s) => s.trim())
      .filter(Boolean),
  );
  return uniq.size > 1;
}

function hasCompleteSharedAudience(sharedAudience?: CloudDocSharedSessionAudience): boolean {
  if (!sharedAudience || !sharedAudience.ownerUserId) return false;
  const uniq = new Set(
    [
      sharedAudience.ownerUserId,
      sharedAudience.actingUserId,
      ...sharedAudience.collaboratorUserIds,
    ]
      .map((s) => s.trim())
      .filter(Boolean),
  );
  return uniq.size > 1 && uniq.size <= 20;
}

async function collectAccessibleFoldersForUser(
  db: Database,
  userId: string,
): Promise<Map<string, AccessibleFolderNode>> {
  const [ownFolders, shared] = await Promise.all([
    listCloudDocFolders(db, userId),
    listSharedCloudItemsForUser(db, userId, { allFolders: true }),
  ]);
  const map = new Map<string, AccessibleFolderNode>();
  for (const f of ownFolders) {
    map.set(f.id, { id: f.id, name: f.name, parentId: f.parentId ?? null, shared: false });
  }
  for (const f of shared.sharedFolders) {
    if (!map.has(f.id)) {
      map.set(f.id, { id: f.id, name: f.name, parentId: f.parentId ?? null, shared: true });
    }
  }
  return map;
}

async function collectAccessibleFoldersForAudience(
  db: Database,
  actorUserId: string,
  sharedAudience?: CloudDocSharedSessionAudience,
  explicitSharedMode?: boolean,
): Promise<Map<string, AccessibleFolderNode>> {
  const sharedMode = isMultiUserAudience(sharedAudience, explicitSharedMode);
  if (!sharedMode) {
    return collectAccessibleFoldersForUser(db, actorUserId);
  }
  if (!hasCompleteSharedAudience(sharedAudience)) {
    return new Map();
  }
  const audience = [...new Set(
    [
      sharedAudience!.ownerUserId!,
      sharedAudience!.actingUserId,
      ...sharedAudience!.collaboratorUserIds,
    ]
      .map((s) => s.trim())
      .filter(Boolean),
  )];
  const perUser = await Promise.all(audience.map((uid) => collectAccessibleFoldersForUser(db, uid)));
  const base = perUser[0]!;
  const actingIdx = Math.max(0, audience.indexOf(sharedAudience!.actingUserId));
  const actingMap = perUser[actingIdx]!;
  const out = new Map<string, AccessibleFolderNode>();
  for (const [id, node] of base.entries()) {
    const views = perUser.map((m) => m.get(id));
    if (views.some((v) => !v)) continue;
    const actingNode = actingMap.get(id) ?? node;
    const sameParent = views.every((v) => v!.parentId === actingNode.parentId);
    out.set(id, {
      id: actingNode.id,
      name: actingNode.name,
      parentId: sameParent ? actingNode.parentId : null,
      shared: true,
    });
  }
  return out;
}

function collectFolderSubtreeIds(
  rootFolderId: string,
  folders: ReadonlyMap<string, AccessibleFolderNode>,
): Set<string> | null {
  if (!folders.has(rootFolderId)) return null;
  const childrenByParent = new Map<string, string[]>();
  for (const f of folders.values()) {
    if (!f.parentId) continue;
    const list = childrenByParent.get(f.parentId) ?? [];
    list.push(f.id);
    childrenByParent.set(f.parentId, list);
  }
  const visited = new Set<string>();
  const queue = [rootFolderId];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (visited.has(cur)) continue;
    visited.add(cur);
    for (const childId of childrenByParent.get(cur) ?? []) {
      if (!visited.has(childId)) queue.push(childId);
    }
  }
  return visited;
}

/**
 * Validate caller-supplied org unit IDs against `org_units` owned by `ownerUserId`
 * and expand every leaf node upward to complete the full root->leaf ancestor chain.
 */
export async function expandOrgUnitAncestorChain(
  db: Database,
  ownerUserId: string,
  rawIds?: readonly string[],
): Promise<string[]> {
  const clean = [...new Set((rawIds ?? []).map((s) => s.trim()).filter(Boolean))];
  if (clean.length === 0) return [];
  try {
    const rows = await db.query<{ id: string; parent_id: string | null }>(
      `SELECT id, parent_id FROM org_units WHERE user_id = $1`,
      [ownerUserId],
    );
    const byId = new Map(rows.map((r) => [r.id, r.parent_id]));
    const expanded = new Set<string>();
    for (const seed of clean) {
      if (!byId.has(seed)) continue;
      let cur: string | null = seed;
      const seen = new Set<string>();
      let steps = 0;
      while (cur && !seen.has(cur) && steps < 32) {
        if (!byId.has(cur)) break;
        seen.add(cur);
        expanded.add(cur);
        cur = byId.get(cur) ?? null;
        steps += 1;
      }
    }
    if (expanded.size === 0) return [];
    const depthOf = (id: string): number => {
      let depth = 0;
      let cur: string | null = id;
      const seen = new Set<string>();
      while (cur && !seen.has(cur) && depth < 32) {
        seen.add(cur);
        const parent: string | null = byId.get(cur) ?? null;
        if (!parent || !byId.has(parent)) break;
        depth += 1;
        cur = parent;
      }
      return depth;
    };
    return [...expanded].sort((a, b) => depthOf(a) - depthOf(b) || a.localeCompare(b));
  } catch {
    return [];
  }
}

function makeVirtualLegacyMount(
  ownerUserId: string,
  targetType: KnowledgeMountTargetType,
  targetId: string,
  updatedAt: number,
): KnowledgeMountRecord {
  return {
    id: `${KNOWLEDGE_MOUNT_LEGACY_ID_PREFIX}${targetType}:${targetId}`,
    userId: ownerUserId,
    scopeType: KNOWLEDGE_MOUNT_SCOPE_TYPES.USER,
    scopeId: '',
    targetType,
    targetId,
    mountMode: KNOWLEDGE_MOUNT_MODES.ACTIVE,
    note: '',
    createdAt: updatedAt,
    updatedAt,
  };
}

function computeL0Fingerprint(entries: readonly KnowledgeL0Entry[], docIds: readonly string[]): string {
  const payload = JSON.stringify({
    e: entries.map((e) => (
      e.kind === 'folder'
        ? ['f', e.folderId, e.name, e.accessibleDocCount, e.sampleDocNames, e.scopeType, e.scopeId]
        : ['d', e.docId, e.name, e.summary, e.scopeType, e.scopeId, e.updatedAt]
    )),
    ids: [...docIds].sort(),
  });
  return createHash('sha256').update(payload, 'utf8').digest('hex').slice(0, 16);
}

function buildEmptyFailClosedResult(): ResolvedScopedKnowledgeResult {
  return {
    entries: [],
    effectiveDocIds: [],
    effectiveDocCount: 0,
    foldedFolderCount: 0,
    inheritUserMounts: false,
    explicitInheritPrefAtCurrentScope: false,
    visibility: CLOUD_DOC_SEARCH_VISIBILITY.SHARED_COMMON,
    audienceDigest: CLOUD_DOC_AUDIENCE_DIGEST_FAIL_CLOSED,
    fingerprint: 'fail_closed',
    renderedBlock: '',
    estimatedTokens: 0,
  };
}

/**
 * Resolve effective scoped mounts and zero-LLM L0 catalog for a given
 * actor/session context, strictly respecting live Cloud Docs ACLs and
 * multi-user shared-session audience intersections.
 */
interface ComputedMountEvaluation {
  sharedMode: boolean;
  orgUnitAncestorIds: string[];
  inheritUserMounts: boolean;
  explicitAtCurrentScope: boolean;
  accessible: Awaited<ReturnType<typeof resolveAccessibleCloudDocsForSearch>>;
  accessibleFolders: Map<string, AccessibleFolderNode>;
  attributions: Map<string, EffectiveDocAttribution>;
  effectiveDocs: EffectiveDocAttribution[];
  effectiveDocIds: string[];
  docMode: Map<string, KnowledgeMountMode>;
  folderMode: Map<string, KnowledgeMountMode>;
  docFolderIdByDocId: Map<string, string>;
  otherScopeDocs: Set<string>;
  otherScopeFolders: Set<string>;
}

/**
 * Shared single-source layer evaluator for both `<knowledge-docs>` L0 and
 * legacy `/cloud-docs/skill-index` filtering so precedence, folder excludes,
 * shared-session user-layer skipping, and migrated-pin containment never drift.
 */
async function computeKnowledgeMountEvaluation(
  db: Database,
  params: {
    ownerUserId: string;
    actorUserId: string;
    orgUnitAncestorIds?: readonly string[];
    projectKey?: string | null;
    sharedAudience?: CloudDocSharedSessionAudience;
    sharedMode?: boolean;
  },
): Promise<ComputedMountEvaluation | null> {
  const sharedMode = isMultiUserAudience(params.sharedAudience, params.sharedMode);
  if (sharedMode && !hasCompleteSharedAudience(params.sharedAudience)) {
    return null;
  }

  let orgUnitAncestorIds: string[] = [];
  let mounts: KnowledgeMountRecord[] = [];
  let prefs: Awaited<ReturnType<typeof listKnowledgeScopePrefsForUser>> = [];
  let legacyPins: Awaited<ReturnType<typeof listLegacyPinnedItemsForUser>> = { docs: [], folders: [] };
  let accessible: Awaited<ReturnType<typeof resolveAccessibleCloudDocsForSearch>>;
  let accessibleFolders: Map<string, AccessibleFolderNode>;

  [orgUnitAncestorIds, mounts, prefs, legacyPins, accessible, accessibleFolders] = await Promise.all([
    expandOrgUnitAncestorChain(db, params.ownerUserId, params.orgUnitAncestorIds),
    listKnowledgeMountsForUser(db, params.ownerUserId),
    listKnowledgeScopePrefsForUser(db, params.ownerUserId),
    listLegacyPinnedItemsForUser(db, params.ownerUserId),
    resolveAccessibleCloudDocsForSearch(db, {
      userId: params.actorUserId,
      sharedAudience: params.sharedAudience,
    }),
    collectAccessibleFoldersForAudience(db, params.actorUserId, params.sharedAudience, sharedMode),
  ]);

  if (accessible.audienceDigest === CLOUD_DOC_AUDIENCE_DIGEST_FAIL_CLOSED) {
    return null;
  }

  const cleanProjectKey = params.projectKey?.trim() || '';
  const { inheritUserMounts, explicitAtCurrentScope } = resolveEffectiveInheritUserMounts(prefs, {
    orgUnitAncestorIds,
    projectKey: cleanProjectKey || null,
  });

  // Never include user-scope mounts or legacy global pins in shared sessions or when opted out.
  const includeUserLayer = !sharedMode && inheritUserMounts;

  const layers: Array<{ scopeType: KnowledgeMountScopeType; scopeId: string; mounts: Array<KnowledgeMountRecord & { fromLegacyPin?: boolean }> }> = [];

  if (includeUserLayer) {
    const explicitUserMounts = mounts.filter((m) => m.scopeType === KNOWLEDGE_MOUNT_SCOPE_TYPES.USER);
    const explicitKeys = new Set(explicitUserMounts.map((m) => `${m.targetType}\0${m.targetId}`));
    const virtualLegacy: Array<KnowledgeMountRecord & { fromLegacyPin?: boolean }> = [];
    for (const f of legacyPins.folders) {
      const k = `${KNOWLEDGE_MOUNT_TARGET_TYPES.CLOUD_FOLDER}\0${f.id}`;
      if (!explicitKeys.has(k)) {
        virtualLegacy.push({
          ...makeVirtualLegacyMount(params.ownerUserId, KNOWLEDGE_MOUNT_TARGET_TYPES.CLOUD_FOLDER, f.id, Number(f.updated_at || 0)),
          fromLegacyPin: true,
        });
      }
    }
    for (const d of legacyPins.docs) {
      const k = `${KNOWLEDGE_MOUNT_TARGET_TYPES.CLOUD_DOC}\0${d.id}`;
      if (!explicitKeys.has(k)) {
        virtualLegacy.push({
          ...makeVirtualLegacyMount(params.ownerUserId, KNOWLEDGE_MOUNT_TARGET_TYPES.CLOUD_DOC, d.id, Number(d.updated_at || 0)),
          fromLegacyPin: true,
        });
      }
    }
    layers.push({
      scopeType: KNOWLEDGE_MOUNT_SCOPE_TYPES.USER,
      scopeId: '',
      mounts: [...virtualLegacy, ...explicitUserMounts],
    });
  }

  for (const unitId of orgUnitAncestorIds) {
    layers.push({
      scopeType: KNOWLEDGE_MOUNT_SCOPE_TYPES.ORG_UNIT,
      scopeId: unitId,
      mounts: mounts.filter((m) => m.scopeType === KNOWLEDGE_MOUNT_SCOPE_TYPES.ORG_UNIT && m.scopeId === unitId),
    });
  }

  if (cleanProjectKey) {
    layers.push({
      scopeType: KNOWLEDGE_MOUNT_SCOPE_TYPES.PROJECT,
      scopeId: cleanProjectKey,
      mounts: mounts.filter((m) => m.scopeType === KNOWLEDGE_MOUNT_SCOPE_TYPES.PROJECT && m.scopeId === cleanProjectKey),
    });
  }

  const accessibleDocMap = new Map<string, AccessibleCloudDocEntry>(
    accessible.docs.map((d) => [d.id, d]),
  );
  const docsByFolder = new Map<string, AccessibleCloudDocEntry[]>();
  const docFolderIdByDocId = new Map<string, string>();
  for (const d of accessible.docs) {
    const scopeFolderId = d.internalFolderId ?? d.folderId;
    if (!scopeFolderId) continue;
    docFolderIdByDocId.set(d.id, scopeFolderId);
    const list = docsByFolder.get(scopeFolderId) ?? [];
    list.push(d);
    docsByFolder.set(scopeFolderId, list);
  }

  const folderSubtreeCache = new Map<string, Set<string> | null>();
  const getSubtree = (folderId: string): Set<string> | null => {
    if (folderSubtreeCache.has(folderId)) return folderSubtreeCache.get(folderId)!;
    const sub = collectFolderSubtreeIds(folderId, accessibleFolders);
    folderSubtreeCache.set(folderId, sub);
    return sub;
  };

  const attributions = new Map<string, EffectiveDocAttribution>();
  const docMode = new Map<string, KnowledgeMountMode>();
  const folderMode = new Map<string, KnowledgeMountMode>();

  for (const layer of layers) {
    // Apply active mounts first, then excludes within the same layer so explicit exclude wins.
    const sorted = [...layer.mounts].sort((a, b) => (
      (a.mountMode === KNOWLEDGE_MOUNT_MODES.ACTIVE ? 0 : 1)
      - (b.mountMode === KNOWLEDGE_MOUNT_MODES.ACTIVE ? 0 : 1)
      || (a.targetType === KNOWLEDGE_MOUNT_TARGET_TYPES.CLOUD_FOLDER ? 0 : 1)
      - (b.targetType === KNOWLEDGE_MOUNT_TARGET_TYPES.CLOUD_FOLDER ? 0 : 1)
    ));
    for (const m of sorted) {
      if (m.targetType === KNOWLEDGE_MOUNT_TARGET_TYPES.CLOUD_DOC) {
        docMode.set(m.targetId, m.mountMode);
        const doc = accessibleDocMap.get(m.targetId);
        if (!doc) continue; // Silently skip inaccessible / deleted / trashed docs.
        attributions.set(doc.id, {
          doc,
          included: m.mountMode === KNOWLEDGE_MOUNT_MODES.ACTIVE,
          sourceMountId: m.id,
          sourceScopeType: layer.scopeType,
          sourceScopeId: layer.scopeId,
          sourceTargetType: KNOWLEDGE_MOUNT_TARGET_TYPES.CLOUD_DOC,
          sourceFolderId: null,
          fromLegacyPin: Boolean(m.fromLegacyPin),
        });
      } else {
        const subtree = getSubtree(m.targetId);
        if (!subtree) {
          folderMode.set(m.targetId, m.mountMode);
          continue; // Silently skip inaccessible / deleted / trashed folders.
        }
        for (const fId of subtree) {
          folderMode.set(fId, m.mountMode);
          for (const doc of docsByFolder.get(fId) ?? []) {
            attributions.set(doc.id, {
              doc,
              included: m.mountMode === KNOWLEDGE_MOUNT_MODES.ACTIVE,
              sourceMountId: m.id,
              sourceScopeType: layer.scopeType,
              sourceScopeId: layer.scopeId,
              sourceTargetType: KNOWLEDGE_MOUNT_TARGET_TYPES.CLOUD_FOLDER,
              sourceFolderId: m.targetId,
              fromLegacyPin: Boolean(m.fromLegacyPin),
            });
          }
        }
      }
    }
  }

  // Track active mounts outside the current scope chain so migrated pins do not bleed back via `auto`.
  const currentScopeKeys = new Set<string>();
  if (includeUserLayer) {
    currentScopeKeys.add(`${KNOWLEDGE_MOUNT_SCOPE_TYPES.USER}\0`);
  }
  for (const unitId of orgUnitAncestorIds) {
    currentScopeKeys.add(`${KNOWLEDGE_MOUNT_SCOPE_TYPES.ORG_UNIT}\0${unitId}`);
  }
  if (cleanProjectKey) {
    currentScopeKeys.add(`${KNOWLEDGE_MOUNT_SCOPE_TYPES.PROJECT}\0${cleanProjectKey}`);
  }

  const otherScopeDocs = new Set<string>();
  const otherScopeFolders = new Set<string>();
  for (const m of mounts) {
    if (m.mountMode !== KNOWLEDGE_MOUNT_MODES.ACTIVE) continue;
    const k = `${m.scopeType}\0${m.scopeId}`;
    if (currentScopeKeys.has(k)) continue;
    if (m.targetType === KNOWLEDGE_MOUNT_TARGET_TYPES.CLOUD_DOC) {
      otherScopeDocs.add(m.targetId);
    } else {
      const sub = getSubtree(m.targetId);
      if (sub) {
        for (const fId of sub) otherScopeFolders.add(fId);
      } else {
        otherScopeFolders.add(m.targetId);
      }
    }
  }

  const effectiveDocs = [...attributions.values()].filter((a) => a.included);
  const effectiveDocIds = effectiveDocs.map((a) => a.doc.id).sort();

  return {
    sharedMode,
    orgUnitAncestorIds,
    inheritUserMounts,
    explicitAtCurrentScope,
    accessible,
    accessibleFolders,
    attributions,
    effectiveDocs,
    effectiveDocIds,
    docMode,
    folderMode,
    docFolderIdByDocId,
    otherScopeDocs,
    otherScopeFolders,
  };
}

export async function resolveScopedKnowledgeL0(
  db: Database,
  params: ResolveScopedKnowledgeParams,
): Promise<ResolvedScopedKnowledgeResult> {
  const sharedMode = isMultiUserAudience(params.sharedAudience, params.sharedMode);
  let evaluated: ComputedMountEvaluation | null;
  try {
    evaluated = await computeKnowledgeMountEvaluation(db, params);
  } catch {
    if (sharedMode) return buildEmptyFailClosedResult();
    throw new Error('knowledge_mounts_resolve_failed');
  }
  if (!evaluated) {
    return buildEmptyFailClosedResult();
  }
  const {
    inheritUserMounts,
    explicitAtCurrentScope,
    accessible,
    accessibleFolders,
    effectiveDocs,
    effectiveDocIds,
  } = evaluated;

  // Group folder-sourced docs by their contributing mounted folder so large folders (>15) auto-fold.
  const docsByMountedFolder = new Map<string, EffectiveDocAttribution[]>();
  const standaloneDocs: EffectiveDocAttribution[] = [];

  for (const attr of effectiveDocs) {
    if (attr.sourceTargetType === KNOWLEDGE_MOUNT_TARGET_TYPES.CLOUD_FOLDER && attr.sourceFolderId) {
      const list = docsByMountedFolder.get(attr.sourceFolderId) ?? [];
      list.push(attr);
      docsByMountedFolder.set(attr.sourceFolderId, list);
    } else {
      standaloneDocs.push(attr);
    }
  }

  const entries: KnowledgeL0Entry[] = [];
  let foldedFolderCount = 0;

  for (const [folderId, folderAttrs] of docsByMountedFolder.entries()) {
    const folderNode = accessibleFolders.get(folderId);
    if (!folderNode) continue;
    const sampleAttr = folderAttrs[0]!;
    if (folderAttrs.length > KNOWLEDGE_MOUNT_INLINE_DOC_LIMIT) {
      foldedFolderCount += 1;
      const orderedNames = [...folderAttrs]
        .sort((a, b) => (b.doc.updatedAt - a.doc.updatedAt) || a.doc.name.localeCompare(b.doc.name))
        .slice(0, KNOWLEDGE_MOUNT_SAMPLE_DOCS_COUNT)
        .map((a) => a.doc.name);
      const entry: KnowledgeL0FolderEntry = {
        kind: 'folder',
        folderId: folderNode.id,
        name: folderNode.name,
        accessibleDocCount: folderAttrs.length,
        sampleDocNames: orderedNames,
        scopeType: sampleAttr.sourceScopeType,
        scopeId: sampleAttr.sourceScopeId,
        scopeLabel: formatKnowledgeScopeLabel(sampleAttr.sourceScopeType, sampleAttr.sourceScopeId),
        shared: folderNode.shared || folderAttrs.some((a) => a.doc.shared),
      };
      entries.push(entry);
    } else {
      for (const attr of folderAttrs) {
        const docEntry: KnowledgeL0DocEntry = {
          kind: 'doc',
          docId: attr.doc.id,
          name: attr.doc.name,
          folderPath: attr.doc.folderPath,
          summary: attr.doc.aiSummary ?? '',
          scopeType: attr.sourceScopeType,
          scopeId: attr.sourceScopeId,
          scopeLabel: formatKnowledgeScopeLabel(attr.sourceScopeType, attr.sourceScopeId),
          shared: attr.doc.shared,
          indexStatus: attr.doc.indexStatus,
          updatedAt: attr.doc.updatedAt,
        };
        entries.push(docEntry);
      }
    }
  }

  for (const attr of standaloneDocs) {
    const docEntry: KnowledgeL0DocEntry = {
      kind: 'doc',
      docId: attr.doc.id,
      name: attr.doc.name,
      folderPath: attr.doc.folderPath,
      summary: attr.doc.aiSummary ?? '',
      scopeType: attr.sourceScopeType,
      scopeId: attr.sourceScopeId,
      scopeLabel: formatKnowledgeScopeLabel(attr.sourceScopeType, attr.sourceScopeId),
      shared: attr.doc.shared,
      indexStatus: attr.doc.indexStatus,
      updatedAt: attr.doc.updatedAt,
    };
    entries.push(docEntry);
  }

  const maxTokens = params.maxTokens ?? KNOWLEDGE_MOUNT_L0_MAX_TOKENS;
  const renderedBlock = renderKnowledgeDocsBlock(entries, {
    maxTokens,
    visibility: accessible.visibility,
  });
  const fingerprint = computeL0Fingerprint(entries, effectiveDocIds);

  return {
    entries,
    effectiveDocIds,
    effectiveDocCount: effectiveDocIds.length,
    foldedFolderCount,
    inheritUserMounts,
    explicitInheritPrefAtCurrentScope: explicitAtCurrentScope,
    visibility: accessible.visibility,
    ...(accessible.audienceDigest ? { audienceDigest: accessible.audienceDigest } : {}),
    fingerprint,
    renderedBlock,
    estimatedTokens: estimateMemoryTokens(renderedBlock),
  };
}

/**
 * Perform scoped hybrid L2 search (384-dim pgvector + CJK-friendly lexical RRF)
 * restricted strictly to the effective ACL-filtered mounted doc IDs.
 */
export async function searchScopedKnowledge(
  db: Database,
  params: ResolveScopedKnowledgeParams & {
    query: string;
    mode?: CloudDocSearchMode;
    limit?: number;
    maxChunksPerDoc?: number;
  },
): Promise<CloudDocSearchResponse & { mountedDocCount: number; inheritUserMounts: boolean }> {
  const l0 = await resolveScopedKnowledgeL0(db, params);
  if (l0.effectiveDocIds.length === 0) {
    return {
      query: params.query.trim(),
      requestedMode: params.mode ?? 'hybrid',
      effectiveMode: params.mode === 'lexical' ? 'lexical' : 'lexical_fallback',
      embeddingAvailable: false,
      visibility: l0.visibility,
      ...(l0.audienceDigest ? { audienceDigest: l0.audienceDigest } : {}),
      totalAccessibleDocs: 0,
      hits: [],
      mountedDocCount: 0,
      inheritUserMounts: l0.inheritUserMounts,
    };
  }
  const allowedDocIds = new Set(l0.effectiveDocIds);
  const res = await searchCloudDocChunks(db, {
    userId: params.actorUserId,
    query: params.query,
    mode: params.mode,
    limit: params.limit,
    maxChunksPerDoc: params.maxChunksPerDoc,
    sharedAudience: params.sharedAudience,
    allowedDocIds,
  });
  return {
    ...res,
    mountedDocCount: l0.effectiveDocCount,
    inheritUserMounts: l0.inheritUserMounts,
  };
}

/**
 * Build the enriched management view for Tab 2 (`GET /api/knowledge-mounts`).
 */
export async function buildKnowledgeMountOverview(
  db: Database,
  params: {
    ownerUserId: string;
    actorUserId: string;
    scopeType: KnowledgeMountScopeType;
    scopeId: string;
    orgUnitAncestorIds?: readonly string[];
    projectKey?: string | null;
    sharedAudience?: CloudDocSharedSessionAudience;
    sharedMode?: boolean;
  },
): Promise<{
  scopeType: KnowledgeMountScopeType;
  scopeId: string;
  inheritUserMounts: boolean;
  explicitInheritPrefAtCurrentScope: boolean;
  ownMounts: KnowledgeMountEnrichedItem[];
  inheritedMounts: KnowledgeMountEnrichedItem[];
  legacyPins: KnowledgeMountEnrichedItem[];
  effectiveL0: ResolvedScopedKnowledgeResult;
  visibility: 'actor_private' | 'shared_common';
  audienceDigest?: string;
}> {
  const sharedMode = isMultiUserAudience(params.sharedAudience, params.sharedMode);
  if (sharedMode && !hasCompleteSharedAudience(params.sharedAudience)) {
    const emptyL0 = buildEmptyFailClosedResult();
    return {
      scopeType: params.scopeType,
      scopeId: params.scopeId,
      inheritUserMounts: false,
      explicitInheritPrefAtCurrentScope: false,
      ownMounts: [],
      inheritedMounts: [],
      legacyPins: [],
      effectiveL0: emptyL0,
      visibility: CLOUD_DOC_SEARCH_VISIBILITY.SHARED_COMMON,
      audienceDigest: CLOUD_DOC_AUDIENCE_DIGEST_FAIL_CLOSED,
    };
  }

  // Strictly slice scope context per selected management layer so sibling/child
  // layers never leak preferences or mounts into a broader view.
  const rawScopeOrgs = params.scopeType === KNOWLEDGE_MOUNT_SCOPE_TYPES.USER
    ? []
    : params.scopeType === KNOWLEDGE_MOUNT_SCOPE_TYPES.ORG_UNIT
      ? (params.scopeId ? [params.scopeId] : [])
      : (params.orgUnitAncestorIds ?? []);
  const effectiveProjectKey = params.scopeType === KNOWLEDGE_MOUNT_SCOPE_TYPES.PROJECT
    ? (params.scopeId.trim() || null)
    : null;

  const [effectiveOrgAncestors, mounts, prefs, legacyPinsRaw, accessible, accessibleFolders] = await Promise.all([
    expandOrgUnitAncestorChain(db, params.ownerUserId, rawScopeOrgs),
    listKnowledgeMountsForUser(db, params.ownerUserId),
    listKnowledgeScopePrefsForUser(db, params.ownerUserId),
    listLegacyPinnedItemsForUser(db, params.ownerUserId),
    resolveAccessibleCloudDocsForSearch(db, {
      userId: params.actorUserId,
      sharedAudience: params.sharedAudience,
    }),
    collectAccessibleFoldersForAudience(db, params.actorUserId, params.sharedAudience, sharedMode),
  ]);

  if (accessible.audienceDigest === CLOUD_DOC_AUDIENCE_DIGEST_FAIL_CLOSED) {
    const emptyL0 = buildEmptyFailClosedResult();
    return {
      scopeType: params.scopeType,
      scopeId: params.scopeId,
      inheritUserMounts: false,
      explicitInheritPrefAtCurrentScope: false,
      ownMounts: [],
      inheritedMounts: [],
      legacyPins: [],
      effectiveL0: emptyL0,
      visibility: CLOUD_DOC_SEARCH_VISIBILITY.SHARED_COMMON,
      audienceDigest: CLOUD_DOC_AUDIENCE_DIGEST_FAIL_CLOSED,
    };
  }

  const docMap = new Map(accessible.docs.map((d) => [d.id, d]));
  const docsByFolder = new Map<string, AccessibleCloudDocEntry[]>();
  const docFolderIdByDocId = new Map<string, string>();
  for (const d of accessible.docs) {
    const scopeFolderId = d.internalFolderId ?? d.folderId;
    if (!scopeFolderId) continue;
    docFolderIdByDocId.set(d.id, scopeFolderId);
    const list = docsByFolder.get(scopeFolderId) ?? [];
    list.push(d);
    docsByFolder.set(scopeFolderId, list);
  }

  const enrich = (
    m: KnowledgeMountRecord,
    extra?: {
      fromLegacyPin?: boolean;
      sourceScopeType?: KnowledgeMountScopeType;
      sourceScopeId?: string;
      effectiveMode?: KnowledgeMountMode;
      overriddenByMountId?: string | null;
    },
  ): KnowledgeMountEnrichedItem => {
    if (m.targetType === KNOWLEDGE_MOUNT_TARGET_TYPES.CLOUD_DOC) {
      const doc = docMap.get(m.targetId);
      if (!doc) {
        return {
          ...m,
          targetName: m.targetId,
          missing: true,
          accessibleDocCount: 0,
          ...extra,
        };
      }
      return {
        ...m,
        targetName: doc.name,
        targetExt: doc.ext,
        targetSummary: doc.aiSummary ?? '',
        folderPath: doc.folderPath,
        indexStatus: doc.indexStatus,
        indexedChunks: doc.indexedChunks,
        accessibleDocCount: 1,
        missing: false,
        shared: doc.shared,
        ...extra,
      };
    }
    const folder = accessibleFolders.get(m.targetId);
    if (!folder) {
      return {
        ...m,
        targetName: m.targetId,
        missing: true,
        accessibleDocCount: 0,
        ...extra,
      };
    }
    const subtree = collectFolderSubtreeIds(folder.id, accessibleFolders);
    let count = 0;
    let indexedCount = 0;
    let chunksSum = 0;
    if (subtree) {
      for (const fId of subtree) {
        for (const d of docsByFolder.get(fId) ?? []) {
          count += 1;
          if (d.indexStatus === CLOUD_DOC_VECTOR_INDEX_STATUSES.INDEXED) indexedCount += 1;
          chunksSum += d.indexedChunks;
        }
      }
    }
    const summaryStatus: CloudDocVectorIndexStatus = count === 0
      ? CLOUD_DOC_VECTOR_INDEX_STATUSES.EMPTY
      : indexedCount === count
        ? CLOUD_DOC_VECTOR_INDEX_STATUSES.INDEXED
        : indexedCount > 0
          ? CLOUD_DOC_VECTOR_INDEX_STATUSES.LEXICAL_ONLY
          : CLOUD_DOC_VECTOR_INDEX_STATUSES.PENDING;
    return {
      ...m,
      targetName: folder.name,
      targetSummary: '',
      indexStatus: summaryStatus,
      indexedChunks: chunksSum,
      accessibleDocCount: count,
      missing: false,
      shared: folder.shared,
      ...extra,
    };
  };

  // In shared sessions, strictly exclude user-scope mounts AND inaccessible targets
  // even if the target document itself is mutually readable.
  const ownRaw = sharedMode && params.scopeType === KNOWLEDGE_MOUNT_SCOPE_TYPES.USER
    ? []
    : mounts.filter((m) => m.scopeType === params.scopeType && m.scopeId === params.scopeId);
  const ownByTargetKey = new Map(ownRaw.map((m) => [`${m.targetType}\0${m.targetId}`, m]));
  const ownMounts = ownRaw
    .map((m) => enrich(m))
    .filter((item) => (!sharedMode || !item.missing));

  const { inheritUserMounts, explicitAtCurrentScope } = params.scopeType === KNOWLEDGE_MOUNT_SCOPE_TYPES.USER
    ? { inheritUserMounts: !sharedMode, explicitAtCurrentScope: false }
    : resolveEffectiveInheritUserMounts(prefs, {
        orgUnitAncestorIds: effectiveOrgAncestors,
        projectKey: effectiveProjectKey,
      });

  const inheritedRaw: Array<{ record: KnowledgeMountRecord; fromLegacyPin?: boolean }> = [];
  if (params.scopeType !== KNOWLEDGE_MOUNT_SCOPE_TYPES.USER && !sharedMode && inheritUserMounts) {
    const userMounts = mounts.filter((m) => m.scopeType === KNOWLEDGE_MOUNT_SCOPE_TYPES.USER);
    const seen = new Set<string>();
    for (const m of userMounts) {
      seen.add(`${m.targetType}\0${m.targetId}`);
      inheritedRaw.push({ record: m });
    }
    for (const f of legacyPinsRaw.folders) {
      const k = `${KNOWLEDGE_MOUNT_TARGET_TYPES.CLOUD_FOLDER}\0${f.id}`;
      if (!seen.has(k)) {
        inheritedRaw.push({
          record: makeVirtualLegacyMount(params.ownerUserId, KNOWLEDGE_MOUNT_TARGET_TYPES.CLOUD_FOLDER, f.id, Number(f.updated_at || 0)),
          fromLegacyPin: true,
        });
      }
    }
    for (const d of legacyPinsRaw.docs) {
      const k = `${KNOWLEDGE_MOUNT_TARGET_TYPES.CLOUD_DOC}\0${d.id}`;
      if (!seen.has(k)) {
        inheritedRaw.push({
          record: makeVirtualLegacyMount(params.ownerUserId, KNOWLEDGE_MOUNT_TARGET_TYPES.CLOUD_DOC, d.id, Number(d.updated_at || 0)),
          fromLegacyPin: true,
        });
      }
    }
  }

  const parentOrgIds = params.scopeType === KNOWLEDGE_MOUNT_SCOPE_TYPES.ORG_UNIT
    ? effectiveOrgAncestors.filter((id) => id !== params.scopeId)
    : effectiveOrgAncestors;
  for (const unitId of parentOrgIds) {
    for (const m of mounts) {
      if (m.scopeType === KNOWLEDGE_MOUNT_SCOPE_TYPES.ORG_UNIT && m.scopeId === unitId) {
        inheritedRaw.push({ record: m });
      }
    }
  }

  // Keep only the narrowest inherited entry per target for clean display.
  const inheritedDedup = new Map<string, { record: KnowledgeMountRecord; fromLegacyPin?: boolean }>();
  for (const entry of inheritedRaw) {
    inheritedDedup.set(`${entry.record.targetType}\0${entry.record.targetId}`, entry);
  }

  const inheritedMounts = [...inheritedDedup.values()]
    .map(({ record, fromLegacyPin }) => {
      const override = ownByTargetKey.get(`${record.targetType}\0${record.targetId}`);
      const effectiveMode: KnowledgeMountMode = override
        ? override.mountMode
        : record.mountMode;
      return enrich(record, {
        ...(fromLegacyPin ? { fromLegacyPin: true } : {}),
        sourceScopeType: record.scopeType,
        sourceScopeId: record.scopeId,
        effectiveMode,
        overriddenByMountId: override?.id ?? null,
      });
    })
    .filter((item) => (!sharedMode || !item.missing));

  // Legacy global pins list (owner-only management view for one-click migration).
  const legacyPins: KnowledgeMountEnrichedItem[] = [];
  if (!sharedMode && params.ownerUserId === params.actorUserId) {
    for (const f of legacyPinsRaw.folders) {
      legacyPins.push(enrich(
        makeVirtualLegacyMount(params.ownerUserId, KNOWLEDGE_MOUNT_TARGET_TYPES.CLOUD_FOLDER, f.id, Number(f.updated_at || 0)),
        { fromLegacyPin: true },
      ));
    }
    for (const d of legacyPinsRaw.docs) {
      legacyPins.push(enrich(
        makeVirtualLegacyMount(params.ownerUserId, KNOWLEDGE_MOUNT_TARGET_TYPES.CLOUD_DOC, d.id, Number(d.updated_at || 0)),
        { fromLegacyPin: true },
      ));
    }
  }

  const effectiveL0 = await resolveScopedKnowledgeL0(db, {
    ownerUserId: params.ownerUserId,
    actorUserId: params.actorUserId,
    sharedAudience: params.sharedAudience,
    sharedMode,
    orgUnitAncestorIds: effectiveOrgAncestors,
    projectKey: effectiveProjectKey,
  });

  return {
    scopeType: params.scopeType,
    scopeId: params.scopeId,
    inheritUserMounts,
    explicitInheritPrefAtCurrentScope: explicitAtCurrentScope,
    ownMounts,
    inheritedMounts,
    legacyPins,
    effectiveL0,
    visibility: effectiveL0.visibility,
    ...(effectiveL0.audienceDigest ? { audienceDigest: effectiveL0.audienceDigest } : {}),
  };
}

function isCandidateKeptForLegacyIndex(
  doc: {
    id: string;
    folderId: string | null;
    internalFolderId?: string | null;
    aiIndexMode?: string | null;
    includedByPinnedFolder?: boolean;
  },
  evaluated: ComputedMountEvaluation,
): boolean {
  const attr = evaluated.attributions.get(doc.id);
  if (attr) {
    // Either explicitly excluded by current scope chain, or already delivered by `<knowledge-docs>` L0.
    return false;
  }
  // Personal legacy pin (single doc, or ancestor pinned folder in shared mode)
  // not active in this scope. Team-shared pinned folders owned by another user
  // remain visible in a non-shared viewer's private legacy index because they are
  // not present in the viewer's own `user` L0 layer.
  if (doc.aiIndexMode === 'pin') return false;
  if (doc.includedByPinnedFolder === true && evaluated.sharedMode) return false;
  const scopeFolderId = doc.internalFolderId ?? doc.folderId ?? evaluated.docFolderIdByDocId.get(doc.id) ?? null;
  // Explicitly excluded folder even if doc wasn't indexed in accessible snapshot or display path was hidden.
  if (scopeFolderId && evaluated.folderMode.get(scopeFolderId) === KNOWLEDGE_MOUNT_MODES.EXCLUDE) return false;
  // Explicitly mounted only in another org_unit/project/skipped-user layer.
  if (evaluated.otherScopeDocs.has(doc.id)) return false;
  if (scopeFolderId && evaluated.otherScopeFolders.has(scopeFolderId)) return false;
  return true;
}

/**
 * Filter raw legacy skill-index candidate docs BEFORE packing so folded overflow
 * folders are recomputed strictly from remaining unconfigured `auto` docs.
 */
export async function filterLegacySkillCandidates<
  TDoc extends {
    id: string;
    folderId: string | null;
    internalFolderId?: string | null;
    aiIndexMode?: string | null;
    includedByPinnedFolder?: boolean;
  },
>(
  db: Database,
  params: {
    ownerUserId: string;
    actorUserId: string;
    orgUnitAncestorIds?: readonly string[];
    projectKey?: string | null;
    sharedAudience?: CloudDocSharedSessionAudience;
    sharedMode?: boolean;
    candidates: readonly TDoc[];
  },
): Promise<{ candidates: TDoc[]; optedOut: boolean; failClosed: boolean }> {
  const evaluated = await computeKnowledgeMountEvaluation(db, params);
  if (!evaluated) {
    return { candidates: [], optedOut: false, failClosed: true };
  }
  if (!evaluated.inheritUserMounts) {
    return { candidates: [], optedOut: true, failClosed: false };
  }
  return {
    candidates: params.candidates.filter((doc) => isCandidateKeptForLegacyIndex(doc, evaluated)),
    optedOut: false,
    failClosed: false,
  };
}

/**
 * Filter a legacy `/cloud-docs/skill-index` response so it strictly obeys the
 * same canonical project/org-unit `inheritUserMounts`, per-item `exclude`
 * overrides, migrated-pin containment, shared-session user-layer skipping, and
 * deduplication against `<knowledge-docs>`.
 */
export async function applyKnowledgeMountsToLegacySkillIndex<
  TDoc extends { id: string; folderId: string | null; aiIndexMode?: string | null },
  TFolder extends { id: string; docCount: number },
>(
  db: Database,
  params: {
    ownerUserId: string;
    actorUserId: string;
    orgUnitAncestorIds?: readonly string[];
    projectKey?: string | null;
    sharedAudience?: CloudDocSharedSessionAudience;
    sharedMode?: boolean;
    docs: readonly TDoc[];
    foldedFolders: readonly TFolder[];
  },
): Promise<{ docs: TDoc[]; foldedFolders: TFolder[]; totalMatched: number; optedOut: boolean; failClosed?: boolean }> {
  const evaluated = await computeKnowledgeMountEvaluation(db, params);
  if (!evaluated) {
    return { docs: [], foldedFolders: [], totalMatched: 0, optedOut: false, failClosed: true };
  }
  if (!evaluated.inheritUserMounts) {
    return { docs: [], foldedFolders: [], totalMatched: 0, optedOut: true };
  }

  const filteredDocs = params.docs.filter((d) => isCandidateKeptForLegacyIndex(d, evaluated));
  const filteredFolders = params.foldedFolders.filter((f) => {
    const fMode = evaluated.folderMode.get(f.id);
    if (fMode === KNOWLEDGE_MOUNT_MODES.EXCLUDE || fMode === KNOWLEDGE_MOUNT_MODES.ACTIVE) return false;
    if (evaluated.otherScopeFolders.has(f.id)) return false;
    return true;
  });

  return {
    docs: filteredDocs,
    foldedFolders: filteredFolders,
    totalMatched: filteredDocs.length + filteredFolders.reduce((acc, f) => acc + (f.docCount || 0), 0),
    optedOut: false,
  };
}
