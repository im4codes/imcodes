import { createHash } from 'node:crypto';
import type { Database } from '../db/client.js';
import {
  SESSION_IDENTITY_SCOPES,
  normalizeSessionIdentityContent,
  sessionIdentityContentLength,
  truncateSessionIdentityForSync,
  type SessionIdentityProfile,
} from '../../../shared/session-identity.js';
import {
  SESSION_IDENTITY_CHANGE_SUMMARY_MAX_CHARS,
  SESSION_IDENTITY_GUARD_ERROR,
  SESSION_IDENTITY_INTERNAL_MANAGED_BLOCKS,
  SESSION_IDENTITY_SET_MODES,
  applySessionIdentityAddRules,
  checkSessionIdentityGuard,
  isSessionIdentityOnlyManagedBlock,
  validateSessionIdentityClearReview,
  type SessionIdentityInternalManagedBlock,
  type SessionIdentitySetMode,
} from '../../../shared/session-identity-guard.js';
import type { SessionIdentityReportAck } from '../../../shared/session-identity-ws.js';
import {
  deleteSessionIdentityMetadata,
  emitSessionIdentityNotify,
  getSessionIdentityProfileState,
  runIdentityTransaction,
  upsertSessionIdentityMetadata,
} from '../db/session-identity-queries.js';
import { recordServerIdentityHistoryInTx } from '../db/session-identity-history-queries.js';

export interface ParsedServerIdentityReportMeta {
  requestId?: string;
  source: 'web' | 'mcp';
  sourceFile?: string;
  baseContentHash?: string | null;
  baseRevision?: number | null;
  mode?: SessionIdentitySetMode;
  changeSummary?: string;
  changeReason?: string;
  keptSummary?: string;
  removedSummary?: string;
  clearReason?: string;
  previousContentReview?: string;
  addRules?: string[];
  internalManagedBlock?: SessionIdentityInternalManagedBlock;
}

/** Parse and bound optional CAS/guard metadata fields on WS identity reports. */
export function parseServerIdentityReportMeta(msg: Record<string, unknown>): ParsedServerIdentityReportMeta {
  const requestId = typeof msg.requestId === 'string' && msg.requestId.trim() ? msg.requestId.trim() : undefined;
  const source: 'web' | 'mcp' = msg.source === 'web' ? 'web' : 'mcp';
  const sourceFile = typeof msg.sourceFile === 'string' && msg.sourceFile.trim() ? msg.sourceFile.trim() : undefined;
  let baseContentHash: string | null | undefined;
  if (msg.baseContentHash === null) {
    baseContentHash = null;
  } else if (typeof msg.baseContentHash === 'string') {
    baseContentHash = msg.baseContentHash.trim() || null;
  }
  let baseRevision: number | null | undefined;
  if (msg.baseRevision === null) {
    baseRevision = null;
  } else if (typeof msg.baseRevision === 'number' && Number.isFinite(msg.baseRevision) && msg.baseRevision >= 0) {
    baseRevision = Math.trunc(msg.baseRevision);
  }
  const mode: SessionIdentitySetMode | undefined = msg.mode === SESSION_IDENTITY_SET_MODES.COMPRESS
    ? SESSION_IDENTITY_SET_MODES.COMPRESS
    : (msg.mode === SESSION_IDENTITY_SET_MODES.MERGE ? SESSION_IDENTITY_SET_MODES.MERGE : undefined);
  const boundStr = (v: unknown) => (
    typeof v === 'string' ? v.trim().slice(0, SESSION_IDENTITY_CHANGE_SUMMARY_MAX_CHARS) || undefined : undefined
  );
  const changeSummary = boundStr(msg.changeSummary);
  const changeReason = boundStr(msg.changeReason);
  const keptSummary = boundStr(msg.keptSummary);
  const removedSummary = boundStr(msg.removedSummary);
  const clearReason = boundStr(msg.clearReason);
  const previousContentReview = boundStr(msg.previousContentReview);
  const addRules = Array.isArray(msg.addRules) && msg.addRules.length > 0 && msg.addRules.every((r) => typeof r === 'string')
    ? msg.addRules as string[]
    : undefined;
  const internalManagedBlock = (
    msg.internalManagedBlock === SESSION_IDENTITY_INTERNAL_MANAGED_BLOCKS.COLLAB_TOPOLOGY
    || msg.internalManagedBlock === SESSION_IDENTITY_INTERNAL_MANAGED_BLOCKS.PROJECT_PREFERENCES
  )
    ? msg.internalManagedBlock
    : undefined;
  return {
    ...(requestId ? { requestId } : {}),
    source,
    ...(sourceFile ? { sourceFile } : {}),
    ...(baseContentHash !== undefined ? { baseContentHash } : {}),
    ...(baseRevision !== undefined ? { baseRevision } : {}),
    ...(mode ? { mode } : {}),
    ...(changeSummary ? { changeSummary } : {}),
    ...(changeReason ? { changeReason } : {}),
    ...(keptSummary ? { keptSummary } : {}),
    ...(removedSummary ? { removedSummary } : {}),
    ...(clearReason ? { clearReason } : {}),
    ...(previousContentReview ? { previousContentReview } : {}),
    ...(addRules ? { addRules } : {}),
    ...(internalManagedBlock ? { internalManagedBlock } : {}),
  };
}

export interface ServerIdentityReportMutationInput {
  userId: string;
  scope: 'user' | 'project';
  scopeKey: string;
  source: 'web' | 'mcp';
  sourceFile?: string;
  content?: string;
  addRules?: string[];
  baseContentHash?: string | null;
  baseRevision?: number | null;
  mode?: SessionIdentitySetMode;
  changeSummary?: string;
  changeReason?: string;
  keptSummary?: string;
  removedSummary?: string;
  internalManagedBlock?: SessionIdentityInternalManagedBlock;
  excludeServerId?: string;
  normalizeContent?: (raw: string) => Promise<string>;
}

export interface ServerIdentityReportMutationResult {
  ack: Omit<SessionIdentityReportAck, 'type' | 'requestId'>;
  profile: SessionIdentityProfile | null;
  truncated: boolean;
  shouldBroadcast: boolean;
}

function sha256Hex(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

/**
 * Atomic PostgreSQL mutation handler for `USER_REPORT` and canonical
 * `PROJECT_REPORT` writes. Enforces cross-pod advisory locking, `baseContentHash`
 * CAS, deterministic `addRules` merge, anti-replacement guard, and 15-version
 * history snapshotting inside one transaction.
 */
export async function mutateServerIdentityReportAtomic(
  db: Database,
  input: ServerIdentityReportMutationInput,
): Promise<ServerIdentityReportMutationResult> {
  const lockKey = `identity:${input.scope}:${input.userId}:${input.scopeKey}`;
  return runIdentityTransaction(db, lockKey, async (tx) => {
    const existing = await getSessionIdentityProfileState(tx, input.userId, input.scope, input.scopeKey);
    const liveExisting = existing && !existing.isDeleted && existing.hasContent ? existing.profile : null;
    const isTombstoned = Boolean(existing?.isDeleted);
    const tombstoneRevision = isTombstoned ? Number(existing!.profile.revision) : 0;
    const tombstoneUpdatedAt = isTombstoned ? Number(existing!.profile.updatedAt) : 0;
    const actualHash = liveExisting ? liveExisting.contentHash : null;
    const existingContent = liveExisting ? liveExisting.content : '';

    // Prevent late pre-delete creates (or legacy reports unaware of the tombstone)
    // from resurrecting a soft-deleted cloud identity profile.
    if (isTombstoned) {
      const seenRev = typeof input.baseRevision === 'number' && Number.isFinite(input.baseRevision)
        ? Math.trunc(input.baseRevision)
        : null;
      if (seenRev === null || seenRev < tombstoneRevision) {
        return {
          ack: {
            ok: false,
            status: 'conflict',
            profile: null,
            deleted: true,
            revision: tombstoneRevision,
            updatedAt: tombstoneUpdatedAt,
            code: SESSION_IDENTITY_GUARD_ERROR.REVISION_CONFLICT,
            error: `Identity conflict on ${input.scope} profile: profile was deleted at revision ${tombstoneRevision}. Refresh with session_identity_get before recreating.`,
          },
          profile: null,
          truncated: false,
          shouldBroadcast: false,
        };
      }
    }

    let nextRawContent: string;
    let mode: SessionIdentitySetMode = input.mode === SESSION_IDENTITY_SET_MODES.COMPRESS
      ? SESSION_IDENTITY_SET_MODES.COMPRESS
      : SESSION_IDENTITY_SET_MODES.MERGE;

    if (Array.isArray(input.addRules) && input.addRules.length > 0) {
      const added = applySessionIdentityAddRules(existingContent, input.addRules, input.scope);
      if (!added.ok) {
        return {
          ack: {
            ok: false,
            status: 'blocked',
            profile: liveExisting,
            ...(liveExisting ? { revision: liveExisting.revision, updatedAt: liveExisting.updatedAt, deleted: false } : {}),
            code: added.code,
            error: added.message,
          },
          profile: liveExisting,
          truncated: false,
          shouldBroadcast: false,
        };
      }
      if (!added.changed && liveExisting) {
        return {
          ack: {
            ok: true,
            status: 'unchanged',
            profile: liveExisting,
            revision: liveExisting.revision,
            updatedAt: liveExisting.updatedAt,
            deleted: false,
          },
          profile: liveExisting,
          truncated: false,
          shouldBroadcast: false,
        };
      }
      nextRawContent = added.content;
      mode = SESSION_IDENTITY_SET_MODES.MERGE;
    } else {
      if (typeof input.content !== 'string') {
        return {
          ack: {
            ok: false,
            status: 'rejected',
            profile: liveExisting,
            ...(liveExisting ? { revision: liveExisting.revision, updatedAt: liveExisting.updatedAt, deleted: false } : {}),
            code: SESSION_IDENTITY_GUARD_ERROR.DESTRUCTIVE_REPLACEMENT_BLOCKED,
            error: 'identity content is required',
          },
          profile: liveExisting,
          truncated: false,
          shouldBroadcast: false,
        };
      }
      // Enforce baseContentHash CAS when supplied (and reject unhashed non-empty overwrites from MCP).
      if (input.baseContentHash !== undefined) {
        const expectedHash = input.baseContentHash === null ? null : input.baseContentHash.trim() || null;
        if (actualHash !== expectedHash) {
          return {
            ack: {
              ok: false,
              status: 'conflict',
              profile: liveExisting,
              revision: liveExisting?.revision ?? tombstoneRevision,
              updatedAt: liveExisting?.updatedAt ?? tombstoneUpdatedAt,
              deleted: !liveExisting,
              code: SESSION_IDENTITY_GUARD_ERROR.REVISION_CONFLICT,
              error: `Identity conflict on ${input.scope} profile: expected contentHash ${String(expectedHash)}, server has ${String(actualHash)}. Refresh with session_identity_get and retry.`,
            },
            profile: liveExisting,
            truncated: false,
            shouldBroadcast: false,
          };
        }
      }
      nextRawContent = input.content;
    }

    const normalizedInput = input.normalizeContent
      ? await input.normalizeContent(nextRawContent)
      : nextRawContent;
    const truncatedResult = truncateSessionIdentityForSync(normalizedInput, input.scope);
    const nextContent = normalizeSessionIdentityContent(truncatedResult.content);
    if (!nextContent) {
      return {
        ack: {
          ok: false,
          status: 'rejected',
          profile: liveExisting,
          code: SESSION_IDENTITY_GUARD_ERROR.DESTRUCTIVE_REPLACEMENT_BLOCKED,
          error: 'identity content cannot be empty; use explicit human Web UI delete to clear user/project profiles',
        },
        profile: liveExisting,
        truncated: false,
        shouldBroadcast: false,
      };
    }

    // Run anti-replacement guard against authoritative server content for MCP writes.
    // Even legacy daemons omitting baseContentHash are blocked from wiping/replacing cloud profiles.
    let recordedChangeSummary: string | null = input.changeSummary ?? null;
    if (input.source === 'mcp' && liveExisting && !(Array.isArray(input.addRules) && input.addRules.length > 0)) {
      const guard = checkSessionIdentityGuard(existingContent, nextContent, input.scope, {
        source: 'mcp',
        mode,
        changeSummary: input.changeSummary,
        changeReason: input.changeReason,
        keptSummary: input.keptSummary,
        removedSummary: input.removedSummary,
        currentContentHash: actualHash,
        internalManagedBlock: input.internalManagedBlock,
      });
      if (!guard.ok) {
        return {
          ack: {
            ok: false,
            status: 'blocked',
            profile: liveExisting,
            revision: liveExisting.revision,
            updatedAt: liveExisting.updatedAt,
            deleted: false,
            code: guard.code,
            error: guard.message,
            missingUnitPreviews: guard.missingUnitPreviews,
          },
          profile: liveExisting,
          truncated: false,
          shouldBroadcast: false,
        };
      }
      if (guard.formattedChangeSummary) recordedChangeSummary = guard.formattedChangeSummary;
    }

    const nextHash = sha256Hex(nextContent);
    if (liveExisting && liveExisting.contentHash === nextHash) {
      return {
        ack: {
          ok: true,
          status: 'unchanged',
          profile: liveExisting,
          revision: liveExisting.revision,
          updatedAt: liveExisting.updatedAt,
          deleted: false,
        },
        profile: liveExisting,
        truncated: truncatedResult.truncated,
        shouldBroadcast: false,
      };
    }

    const now = Date.now();
    let previousHistoryId: number | undefined;
    if (liveExisting) {
      previousHistoryId = await recordServerIdentityHistoryInTx(tx, {
        userId: input.userId,
        scope: input.scope,
        scopeKey: input.scopeKey,
        content: liveExisting.content,
        contentHash: liveExisting.contentHash,
        revision: liveExisting.revision,
        source: liveExisting.source,
        action: input.internalManagedBlock ? `before_${input.internalManagedBlock}` : 'before_update',
        changeSummary: recordedChangeSummary,
        isDeleted: false,
        createdAt: now,
      });
    }

    const row = await tx.queryOne<{
      scope: 'user' | 'project';
      scope_key: string;
      content: string | null;
      content_hash: string;
      revision: number | string;
      updated_at: number | string;
      source: 'web' | 'mcp';
      source_file: string | null;
    }>(
      `INSERT INTO session_identity_profiles
         (user_id, scope, scope_key, content, content_hash, source, revision, updated_at, source_file, deleted_at)
       VALUES ($1, $2, $3, $4, $5, $6, 1, $7, $8, NULL)
       ON CONFLICT (user_id, scope, scope_key) DO UPDATE SET
         content = excluded.content,
         content_hash = excluded.content_hash,
         source = excluded.source,
         source_file = excluded.source_file,
         deleted_at = NULL,
         revision = session_identity_profiles.revision + 1,
         updated_at = excluded.updated_at
       RETURNING scope, scope_key, content, content_hash, revision, updated_at, source, source_file`,
      [
        input.userId,
        input.scope,
        input.scopeKey,
        nextContent,
        nextHash,
        input.source,
        now,
        input.sourceFile ?? null,
      ],
    );
    if (!row) throw new Error('identity report write failed');

    const savedProfile: SessionIdentityProfile = {
      scope: row.scope,
      scopeKey: row.scope_key,
      content: row.content ?? '',
      contentHash: row.content_hash,
      revision: Number(row.revision),
      updatedAt: Number(row.updated_at),
      source: row.source,
      ...(row.source_file ? { sourceFile: row.source_file } : {}),
    };

    if (input.scope === SESSION_IDENTITY_SCOPES.PROJECT) {
      await upsertSessionIdentityMetadata(tx, {
        userId: input.userId,
        scope: SESSION_IDENTITY_SCOPES.PROJECT,
        scopeKey: input.scopeKey,
        contentHash: savedProfile.contentHash,
        contentLength: sessionIdentityContentLength(savedProfile.content),
        source: savedProfile.source,
        sourceFile: savedProfile.sourceFile,
      });
      const notifyExcludeServerId = (truncatedResult.truncated || (Array.isArray(input.addRules) && input.addRules.length > 0))
        ? undefined
        : input.excludeServerId;
      await emitSessionIdentityNotify(tx, {
        userId: input.userId,
        scope: SESSION_IDENTITY_SCOPES.PROJECT,
        scopeKey: input.scopeKey,
        revision: savedProfile.revision,
        deleted: false,
        ...(notifyExcludeServerId ? { excludeServerId: notifyExcludeServerId } : {}),
        source: savedProfile.source,
        updatedAt: savedProfile.updatedAt,
      });
    }

    return {
      ack: {
        ok: true,
        status: 'saved',
        profile: savedProfile,
        revision: savedProfile.revision,
        updatedAt: savedProfile.updatedAt,
        deleted: false,
        ...(previousHistoryId ? { previousHistoryId } : {}),
      },
      profile: savedProfile,
      truncated: truncatedResult.truncated,
      shouldBroadcast: true,
    };
  });
}

export interface ServerIdentityReportDeleteInput {
  userId: string;
  scope: 'user' | 'project';
  scopeKey: string;
  source: 'web' | 'mcp';
  baseContentHash?: string | null;
  clearReason?: string;
  previousContentReview?: string;
  internalManagedBlock?: SessionIdentityInternalManagedBlock;
  excludeServerId?: string;
}

export interface ServerIdentityReportDeleteResult {
  ack: Omit<SessionIdentityReportAck, 'type' | 'requestId'>;
  deleted: boolean;
  revision: number;
  updatedAt: number;
  shouldBroadcast: boolean;
}

/**
 * Atomic PostgreSQL soft-delete handler for `USER_REPORT` and canonical
 * `PROJECT_REPORT` deletes. Blocks MCP deletes except internal block-only
 * `project_preferences` cleanup when no user text remains outside the block.
 */
export async function deleteServerIdentityReportAtomic(
  db: Database,
  input: ServerIdentityReportDeleteInput,
): Promise<ServerIdentityReportDeleteResult> {
  const lockKey = `identity:${input.scope}:${input.userId}:${input.scopeKey}`;
  return runIdentityTransaction(db, lockKey, async (tx) => {
    const existing = await getSessionIdentityProfileState(tx, input.userId, input.scope, input.scopeKey);
    const liveExisting = existing && !existing.isDeleted && existing.hasContent ? existing.profile : null;
    const actualHash = liveExisting ? liveExisting.contentHash : null;

    let clearChangeSummary: string | null = null;
    if (input.source === 'mcp' && liveExisting) {
      const allowedBlockOnlyCleanup = (
        input.scope === SESSION_IDENTITY_SCOPES.PROJECT
        && input.internalManagedBlock === SESSION_IDENTITY_INTERNAL_MANAGED_BLOCKS.PROJECT_PREFERENCES
        && isSessionIdentityOnlyManagedBlock(liveExisting.content, input.internalManagedBlock)
      );
      if (!allowedBlockOnlyCleanup) {
        const expectedHash = input.baseContentHash === null ? null : (typeof input.baseContentHash === 'string' ? input.baseContentHash.trim() || null : undefined);
        if (!expectedHash) {
          return {
            ack: {
              ok: false,
              status: 'blocked',
              profile: liveExisting,
              revision: liveExisting.revision,
              updatedAt: liveExisting.updatedAt,
              deleted: false,
              code: SESSION_IDENTITY_GUARD_ERROR.BASE_HASH_REQUIRED,
              error: `Clearing non-empty ${input.scope} identity via MCP requires exact expectedContentHash matching ${actualHash} plus substantive clearReason and previousContentReview.`,
            },
            deleted: false,
            revision: existing?.profile.revision ?? 0,
            updatedAt: existing?.profile.updatedAt ?? Date.now(),
            shouldBroadcast: false,
          };
        }
        if (expectedHash !== actualHash) {
          return {
            ack: {
              ok: false,
              status: 'conflict',
              profile: liveExisting,
              revision: liveExisting.revision,
              updatedAt: liveExisting.updatedAt,
              deleted: false,
              code: SESSION_IDENTITY_GUARD_ERROR.REVISION_CONFLICT,
              error: `Identity conflict on ${input.scope} delete: expected contentHash ${String(expectedHash)}, server has ${String(actualHash)}. Refresh with session_identity_get and retry.`,
            },
            deleted: false,
            revision: existing?.profile.revision ?? 0,
            updatedAt: existing?.profile.updatedAt ?? Date.now(),
            shouldBroadcast: false,
          };
        }
        const review = validateSessionIdentityClearReview({
          clearReason: input.clearReason,
          previousContentReview: input.previousContentReview,
        });
        if (!review.ok) {
          return {
            ack: {
              ok: false,
              status: 'blocked',
              profile: liveExisting,
              revision: liveExisting.revision,
              updatedAt: liveExisting.updatedAt,
              deleted: false,
              code: review.code,
              error: review.message,
            },
            deleted: false,
            revision: existing?.profile.revision ?? 0,
            updatedAt: existing?.profile.updatedAt ?? Date.now(),
            shouldBroadcast: false,
          };
        }
        clearChangeSummary = review.formattedSummary;
      }
    }

    if (input.baseContentHash !== undefined) {
      const expectedHash = input.baseContentHash === null ? null : input.baseContentHash.trim() || null;
      if (actualHash !== expectedHash) {
        return {
          ack: {
            ok: false,
            status: 'conflict',
            profile: liveExisting,
            revision: existing?.profile.revision ?? 0,
            updatedAt: existing?.profile.updatedAt ?? Date.now(),
            deleted: !liveExisting,
            code: SESSION_IDENTITY_GUARD_ERROR.REVISION_CONFLICT,
            error: `Identity conflict on ${input.scope} delete: expected contentHash ${String(expectedHash)}, server has ${String(actualHash)}. Refresh with session_identity_get and retry.`,
          },
          deleted: false,
          revision: existing?.profile.revision ?? 0,
          updatedAt: existing?.profile.updatedAt ?? Date.now(),
          shouldBroadcast: false,
        };
      }
    }

    const now = Date.now();
    if (!existing || existing.isDeleted) {
      if (input.scope === SESSION_IDENTITY_SCOPES.PROJECT) {
        await deleteSessionIdentityMetadata(tx, input.userId, SESSION_IDENTITY_SCOPES.PROJECT, input.scopeKey);
      }
      return {
        ack: {
          ok: true,
          status: 'unchanged',
          profile: null,
          deleted: true,
          revision: existing?.profile.revision ?? 0,
          updatedAt: existing?.profile.updatedAt ?? now,
        },
        deleted: false,
        revision: existing?.profile.revision ?? 0,
        updatedAt: existing?.profile.updatedAt ?? now,
        shouldBroadcast: false,
      };
    }

    let previousHistoryId: number | undefined;
    if (liveExisting) {
      previousHistoryId = await recordServerIdentityHistoryInTx(tx, {
        userId: input.userId,
        scope: input.scope,
        scopeKey: input.scopeKey,
        content: liveExisting.content,
        contentHash: liveExisting.contentHash,
        revision: liveExisting.revision,
        source: liveExisting.source,
        action: input.internalManagedBlock ? `before_${input.internalManagedBlock}_delete` : 'before_delete',
        changeSummary: clearChangeSummary,
        isDeleted: false,
        createdAt: now,
      });
    }

    const row = await tx.queryOne<{ revision: number | string; updated_at: number | string }>(
      `UPDATE session_identity_profiles
          SET content = NULL,
              content_hash = '',
              deleted_at = $4,
              revision = session_identity_profiles.revision + 1,
              updated_at = $4,
              source = $5,
              source_file = NULL
        WHERE user_id = $1 AND scope = $2 AND scope_key = $3 AND deleted_at IS NULL
        RETURNING revision, updated_at`,
      [input.userId, input.scope, input.scopeKey, now, input.source],
    );
    const nextRevision = row ? Number(row.revision) : existing.profile.revision;
    const nextUpdatedAt = row ? Number(row.updated_at) : now;

    if (input.scope === SESSION_IDENTITY_SCOPES.PROJECT) {
      await deleteSessionIdentityMetadata(tx, input.userId, SESSION_IDENTITY_SCOPES.PROJECT, input.scopeKey);
      if (row) {
        await emitSessionIdentityNotify(tx, {
          userId: input.userId,
          scope: SESSION_IDENTITY_SCOPES.PROJECT,
          scopeKey: input.scopeKey,
          revision: nextRevision,
          deleted: true,
          ...(input.excludeServerId ? { excludeServerId: input.excludeServerId } : {}),
          source: input.source,
          updatedAt: nextUpdatedAt,
        });
      }
    }

    return {
      ack: {
        ok: true,
        status: 'saved',
        profile: null,
        deleted: true,
        revision: nextRevision,
        updatedAt: nextUpdatedAt,
        ...(previousHistoryId ? { previousHistoryId } : {}),
      },
      deleted: Boolean(row),
      revision: nextRevision,
      updatedAt: nextUpdatedAt,
      shouldBroadcast: Boolean(row),
    };
  });
}
