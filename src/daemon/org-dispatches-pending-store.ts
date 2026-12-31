/**
 * Per-row durable store for confirmed-sent org dispatches whose ledger ACK has
 * not yet succeeded. Each ledger row is stored in its own atomically written
 * file so concurrent processes NEVER overwrite each other's pending records.
 * Records never expire by TTL or capacity eviction and are removed only after
 * the server confirms the ACK (or reports the row already delivered/terminal).
 */

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { resolveImcodesHome } from '../util/windows-daemon-lock.js';
import { assertNotRealImcodesPathInTests } from '../util/test-home-guard.js';
import { sha256HexSync } from '../../shared/sha256.js';

const PENDING_DIR = 'org-dispatches-pending-ack';

export interface PendingOrgDispatchAck {
  serverId: string;
  rowId: string;
  dispatchId: string;
  targetUnitId: string;
  targetServerId?: string;
  targetSessionKey: string;
  status: string;
  sentAt: number;
}

export interface OrgDispatchPendingAckStore {
  get(key: string): PendingOrgDispatchAck | null;
  set(key: string, entry: PendingOrgDispatchAck): void;
  delete(key: string): void;
}

export function orgDispatchPendingAckDir(): string {
  const envPath = process.env.IMCODES_ORG_DISPATCHES_PENDING_DIR?.trim();
  if (envPath) return envPath;
  return join(resolveImcodesHome(), PENDING_DIR);
}

function rowFilePath(dir: string, key: string): string {
  return join(dir, `${sha256HexSync(key)}.json`);
}

function isEnoent(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: string }).code === 'ENOENT');
}

function isValidPendingEntry(raw: unknown): raw is PendingOrgDispatchAck {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const r = raw as Record<string, unknown>;
  return typeof r.rowId === 'string' && r.rowId.trim().length > 0
    && typeof r.dispatchId === 'string' && r.dispatchId.trim().length > 0
    && typeof r.targetUnitId === 'string' && r.targetUnitId.trim().length > 0
    && typeof r.targetSessionKey === 'string' && r.targetSessionKey.trim().length > 0
    && typeof r.status === 'string';
}

export function createFileOrgDispatchPendingAckStore(
  dirResolver: () => string = orgDispatchPendingAckDir,
): OrgDispatchPendingAckStore {
  return {
    get(key: string): PendingOrgDispatchAck | null {
      const dir = dirResolver();
      assertNotRealImcodesPathInTests(dir, 'org-dispatches-pending-ack');
      const filePath = rowFilePath(dir, key);
      let rawText: string;
      try {
        rawText = readFileSync(filePath, 'utf8');
      } catch (err) {
        if (isEnoent(err)) return null;
        throw err;
      }
      const parsed = JSON.parse(rawText) as unknown;
      if (!isValidPendingEntry(parsed)) {
        throw new Error(`Invalid pending ACK record at ${filePath}`);
      }
      return parsed;
    },
    set(key: string, entry: PendingOrgDispatchAck): void {
      const dir = dirResolver();
      assertNotRealImcodesPathInTests(dir, 'org-dispatches-pending-ack');
      mkdirSync(dir, { recursive: true });
      const filePath = rowFilePath(dir, key);
      const tmpPath = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
      writeFileSync(tmpPath, JSON.stringify(entry), 'utf8');
      renameSync(tmpPath, filePath);
    },
    delete(key: string): void {
      const dir = dirResolver();
      assertNotRealImcodesPathInTests(dir, 'org-dispatches-pending-ack');
      const filePath = rowFilePath(dir, key);
      if (!existsSync(filePath)) return;
      try {
        unlinkSync(filePath);
      } catch (err) {
        if (!isEnoent(err)) throw err;
      }
    },
  };
}

export function createInMemoryOrgDispatchPendingAckStore(): OrgDispatchPendingAckStore {
  const map = new Map<string, PendingOrgDispatchAck>();
  return {
    get: (key) => map.get(key) ?? null,
    set: (key, entry) => { map.set(key, entry); },
    delete: (key) => { map.delete(key); },
  };
}
