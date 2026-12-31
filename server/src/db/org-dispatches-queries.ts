import { randomUUID } from 'node:crypto';
import type { Database } from './client.js';
import {
  ORG_DISPATCH_DEFAULT_LIST_LIMIT,
  ORG_DISPATCH_MAX_ID_CHARS,
  ORG_DISPATCH_MAX_LIST_LIMIT,
  ORG_DISPATCH_MAX_SUMMARY_CHARS,
  ORG_DISPATCH_MAX_TITLE_CHARS,
  ORG_DISPATCH_STATUS,
  isOrgDispatchStatus,
  isOrgDispatchTerminalStatus,
  truncateOrgDispatchText,
  type OrgDispatchRecord,
  type OrgDispatchStatus,
} from '../../../shared/org-dispatches.js';

export class OrgDispatchValidationError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = 'OrgDispatchValidationError';
    this.code = code;
    this.status = status;
  }
}

interface RawOrgDispatchRow {
  id: string;
  user_id: string;
  dispatch_id: string;
  from_unit_id: string | null;
  from_unit_name?: string | null;
  from_server_id: string | null;
  from_session_key: string | null;
  target_unit_id: string;
  target_unit_name?: string | null;
  target_server_id: string | null;
  target_session_key: string | null;
  title: string;
  summary: string | null;
  result_summary: string | null;
  task_id: string | null;
  status: string;
  needs_decision: boolean | null;
  delivered_at: string | number | null;
  completed_at: string | number | null;
  created_at: string | number;
  updated_at: string | number;
}

function toNum(raw: string | number | null | undefined): number | null {
  if (raw === null || raw === undefined) return null;
  const n = typeof raw === 'number' ? raw : Number(raw);
  return Number.isFinite(n) ? n : null;
}

function mapRow(row: RawOrgDispatchRow): OrgDispatchRecord {
  const status: OrgDispatchStatus = isOrgDispatchStatus(row.status)
    ? row.status
    : ORG_DISPATCH_STATUS.DISPATCHED;
  return {
    id: row.id,
    userId: row.user_id,
    dispatchId: row.dispatch_id,
    fromUnitId: row.from_unit_id ?? null,
    ...(row.from_unit_name !== undefined ? { fromUnitName: row.from_unit_name } : {}),
    fromServerId: row.from_server_id ?? null,
    fromSessionKey: row.from_session_key ?? null,
    targetUnitId: row.target_unit_id,
    ...(row.target_unit_name !== undefined ? { targetUnitName: row.target_unit_name } : {}),
    targetServerId: row.target_server_id ?? null,
    targetSessionKey: row.target_session_key ?? null,
    title: row.title,
    summary: row.summary ?? null,
    resultSummary: row.result_summary ?? null,
    taskId: row.task_id ?? null,
    status,
    deliveredAt: toNum(row.delivered_at),
    completedAt: toNum(row.completed_at),
    needsDecision: Boolean(row.needs_decision),
    createdAt: toNum(row.created_at) ?? 0,
    updatedAt: toNum(row.updated_at) ?? 0,
  };
}

function requireCleanId(raw: unknown, field: string): string {
  const val = truncateOrgDispatchText(raw, ORG_DISPATCH_MAX_ID_CHARS);
  if (!val) throw new OrgDispatchValidationError('org_dispatch_invalid_request', `${field} is required`, 400);
  return val;
}

export interface CreateOrReuseOrgDispatchInput {
  userId: string;
  dispatchId: unknown;
  targetUnitId: unknown;
  fromUnitId?: unknown;
  fromServerId?: unknown;
  fromSessionKey?: unknown;
  targetServerId?: unknown;
  targetSessionKey?: unknown;
  title: unknown;
  summary?: unknown;
  taskId?: unknown;
  now?: number;
}

export async function createOrReuseOrgDispatch(
  db: Database,
  input: CreateOrReuseOrgDispatchInput,
): Promise<{ dispatch: OrgDispatchRecord; reused: boolean }> {
  const dispatchId = requireCleanId(input.dispatchId, 'dispatchId');
  const targetUnitId = requireCleanId(input.targetUnitId, 'targetUnitId');
  const title = truncateOrgDispatchText(input.title, ORG_DISPATCH_MAX_TITLE_CHARS);
  if (!title) {
    throw new OrgDispatchValidationError('org_dispatch_invalid_request', 'title is required', 400);
  }
  const fromUnitId = truncateOrgDispatchText(input.fromUnitId, ORG_DISPATCH_MAX_ID_CHARS);
  const fromServerId = truncateOrgDispatchText(input.fromServerId, ORG_DISPATCH_MAX_ID_CHARS);
  const fromSessionKey = truncateOrgDispatchText(input.fromSessionKey, ORG_DISPATCH_MAX_ID_CHARS);
  const targetServerId = truncateOrgDispatchText(input.targetServerId, ORG_DISPATCH_MAX_ID_CHARS);
  const targetSessionKey = truncateOrgDispatchText(input.targetSessionKey, ORG_DISPATCH_MAX_ID_CHARS);
  const summary = truncateOrgDispatchText(input.summary, ORG_DISPATCH_MAX_SUMMARY_CHARS);
  const taskId = truncateOrgDispatchText(input.taskId, ORG_DISPATCH_MAX_ID_CHARS);
  const now = input.now ?? Date.now();
  const id = `odisp_${randomUUID().replace(/-/g, '')}`;

  const inserted = await db.queryOne<RawOrgDispatchRow>(
    `INSERT INTO org_dispatches (
       id, user_id, dispatch_id, from_unit_id, from_server_id, from_session_key,
       target_unit_id, target_server_id, target_session_key,
       title, summary, task_id, status, needs_decision, created_at, updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, FALSE, $14, $14)
     ON CONFLICT (user_id, dispatch_id, target_unit_id) DO NOTHING
     RETURNING *`,
    [
      id,
      input.userId,
      dispatchId,
      fromUnitId,
      fromServerId,
      fromSessionKey,
      targetUnitId,
      targetServerId,
      targetSessionKey,
      title,
      summary,
      taskId,
      ORG_DISPATCH_STATUS.DISPATCHED,
      now,
    ],
  );

  if (inserted) {
    const enriched = await getEnrichedDispatch(db, input.userId, dispatchId, targetUnitId);
    return { dispatch: enriched ?? mapRow(inserted), reused: false };
  }

  // Reuse existing row idempotently (even if the department head changed before retry).
  const existing = await getEnrichedDispatch(db, input.userId, dispatchId, targetUnitId);
  if (!existing) {
    throw new OrgDispatchValidationError('org_dispatch_not_found', 'Dispatch row disappeared during reuse', 404);
  }
  return { dispatch: existing, reused: true };
}

async function getEnrichedDispatch(
  db: Database,
  userId: string,
  dispatchId: string,
  targetUnitId?: string | null,
): Promise<OrgDispatchRecord | null> {
  const row = await db.queryOne<RawOrgDispatchRow>(
    `SELECT d.*,
            fu.name AS from_unit_name,
            tu.name AS target_unit_name
       FROM org_dispatches d
       LEFT JOIN org_units fu ON fu.id = d.from_unit_id AND fu.user_id = d.user_id
       LEFT JOIN org_units tu ON tu.id = d.target_unit_id AND tu.user_id = d.user_id
      WHERE d.user_id = $1
        AND d.dispatch_id = $2
        ${targetUnitId ? 'AND d.target_unit_id = $3' : ''}
      ORDER BY d.updated_at DESC
      LIMIT 1`,
    targetUnitId ? [userId, dispatchId, targetUnitId] : [userId, dispatchId],
  );
  return row ? mapRow(row) : null;
}

export async function markOrgDispatchDelivered(
  db: Database,
  input: {
    userId: string;
    dispatchId: unknown;
    targetUnitId?: unknown;
    targetServerId?: unknown;
    targetSessionKey?: unknown;
    now?: number;
  },
): Promise<OrgDispatchRecord> {
  const dispatchId = requireCleanId(input.dispatchId, 'dispatchId');
  const targetUnitId = truncateOrgDispatchText(input.targetUnitId, ORG_DISPATCH_MAX_ID_CHARS);
  const targetServerId = truncateOrgDispatchText(input.targetServerId, ORG_DISPATCH_MAX_ID_CHARS);
  const targetSessionKey = truncateOrgDispatchText(input.targetSessionKey, ORG_DISPATCH_MAX_ID_CHARS);
  const now = input.now ?? Date.now();

  const updated = await db.queryOne<RawOrgDispatchRow>(
    `UPDATE org_dispatches
        SET delivered_at = COALESCE(delivered_at, $3),
            target_server_id = COALESCE($4, target_server_id),
            target_session_key = COALESCE($5, target_session_key),
            updated_at = GREATEST(updated_at, $3)
      WHERE user_id = $1
        AND dispatch_id = $2
        ${targetUnitId ? 'AND target_unit_id = $6' : ''}
      RETURNING *`,
    targetUnitId
      ? [input.userId, dispatchId, now, targetServerId, targetSessionKey, targetUnitId]
      : [input.userId, dispatchId, now, targetServerId, targetSessionKey],
  );
  if (!updated) {
    throw new OrgDispatchValidationError('org_dispatch_not_found', `Dispatch not found: ${dispatchId}`, 404);
  }
  return (await getEnrichedDispatch(db, input.userId, dispatchId, updated.target_unit_id)) ?? mapRow(updated);
}

export async function updateOrgDispatchOutcome(
  db: Database,
  input: {
    userId: string;
    dispatchId: unknown;
    targetUnitId?: unknown;
    status?: unknown;
    resultSummary?: unknown;
    taskId?: unknown;
    needsDecision?: unknown;
    now?: number;
  },
): Promise<OrgDispatchRecord> {
  const dispatchId = requireCleanId(input.dispatchId, 'dispatchId');
  const targetUnitId = truncateOrgDispatchText(input.targetUnitId, ORG_DISPATCH_MAX_ID_CHARS);
  const existing = await getEnrichedDispatch(db, input.userId, dispatchId, targetUnitId);
  if (!existing) {
    throw new OrgDispatchValidationError('org_dispatch_not_found', `Dispatch not found: ${dispatchId}`, 404);
  }

  let requestedStatus: OrgDispatchStatus = existing.status;
  if (input.status !== undefined && input.status !== null) {
    if (!isOrgDispatchStatus(input.status)) {
      throw new OrgDispatchValidationError(
        'org_dispatch_invalid_status',
        'status must be dispatched, completed, or cancelled',
        400,
      );
    }
    requestedStatus = input.status;
  }

  // Monotonic terminal protection: completed/cancelled rows never regress or flip terminal states.
  const effectiveStatus = isOrgDispatchTerminalStatus(existing.status)
    ? existing.status
    : requestedStatus;
  const becomingTerminal = !isOrgDispatchTerminalStatus(existing.status)
    && isOrgDispatchTerminalStatus(effectiveStatus);
  const now = input.now ?? Date.now();
  const resultSummary = input.resultSummary !== undefined
    ? truncateOrgDispatchText(input.resultSummary, ORG_DISPATCH_MAX_SUMMARY_CHARS)
    : existing.resultSummary;
  const taskId = input.taskId !== undefined
    ? truncateOrgDispatchText(input.taskId, ORG_DISPATCH_MAX_ID_CHARS)
    : existing.taskId;
  const needsDecision = isOrgDispatchTerminalStatus(effectiveStatus)
    ? false
    : (typeof input.needsDecision === 'boolean' ? input.needsDecision : Boolean(existing.needsDecision));

  if (isOrgDispatchTerminalStatus(existing.status)) {
    return existing;
  }

  const updated = await db.queryOne<RawOrgDispatchRow>(
    `UPDATE org_dispatches
        SET status = $4,
            result_summary = $5,
            task_id = $6,
            needs_decision = $7,
            completed_at = CASE WHEN $8 THEN COALESCE(completed_at, $9) ELSE completed_at END,
            updated_at = GREATEST(updated_at, $9)
      WHERE user_id = $1
        AND dispatch_id = $2
        AND target_unit_id = $3
        AND status = 'dispatched'
      RETURNING *`,
    [
      input.userId,
      dispatchId,
      existing.targetUnitId,
      effectiveStatus,
      resultSummary,
      taskId,
      needsDecision,
      becomingTerminal,
      now,
    ],
  );
  if (!updated) {
    return (await getEnrichedDispatch(db, input.userId, dispatchId, existing.targetUnitId)) ?? existing;
  }
  return (await getEnrichedDispatch(db, input.userId, dispatchId, existing.targetUnitId)) ?? mapRow(updated);
}

export async function listOrgDispatches(
  db: Database,
  input: {
    userId: string;
    status?: unknown;
    targetUnitId?: unknown;
    fromUnitId?: unknown;
    dispatchId?: unknown;
    limit?: unknown;
  },
): Promise<OrgDispatchRecord[]> {
  const conditions: string[] = ['d.user_id = $1'];
  const params: unknown[] = [input.userId];
  let idx = 2;

  if (input.status !== undefined && input.status !== null && String(input.status).trim()) {
    const cleanStatus = String(input.status).trim();
    if (!isOrgDispatchStatus(cleanStatus)) {
      throw new OrgDispatchValidationError(
        'org_dispatch_invalid_status',
        'status must be dispatched, completed, or cancelled',
        400,
      );
    }
    conditions.push(`d.status = $${idx++}`);
    params.push(cleanStatus);
  }
  const targetUnitId = truncateOrgDispatchText(input.targetUnitId, ORG_DISPATCH_MAX_ID_CHARS);
  if (targetUnitId) {
    conditions.push(`d.target_unit_id = $${idx++}`);
    params.push(targetUnitId);
  }
  const fromUnitId = truncateOrgDispatchText(input.fromUnitId, ORG_DISPATCH_MAX_ID_CHARS);
  if (fromUnitId) {
    conditions.push(`d.from_unit_id = $${idx++}`);
    params.push(fromUnitId);
  }
  const dispatchId = truncateOrgDispatchText(input.dispatchId, ORG_DISPATCH_MAX_ID_CHARS);
  if (dispatchId) {
    conditions.push(`d.dispatch_id = $${idx++}`);
    params.push(dispatchId);
  }

  const parsedLimit = typeof input.limit === 'number'
    ? input.limit
    : (typeof input.limit === 'string' && input.limit.trim() ? Number.parseInt(input.limit, 10) : NaN);
  const limit = Number.isFinite(parsedLimit) && parsedLimit > 0
    ? Math.min(Math.trunc(parsedLimit), ORG_DISPATCH_MAX_LIST_LIMIT)
    : ORG_DISPATCH_DEFAULT_LIST_LIMIT;
  params.push(limit);

  const rows = await db.query<RawOrgDispatchRow>(
    `SELECT d.*,
            fu.name AS from_unit_name,
            tu.name AS target_unit_name
       FROM org_dispatches d
       LEFT JOIN org_units fu ON fu.id = d.from_unit_id AND fu.user_id = d.user_id
       LEFT JOIN org_units tu ON tu.id = d.target_unit_id AND tu.user_id = d.user_id
      WHERE ${conditions.join(' AND ')}
      ORDER BY d.updated_at DESC
      LIMIT $${idx}`,
    params,
  );
  return rows.map(mapRow);
}
