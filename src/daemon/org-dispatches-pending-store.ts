/**
 * Small durable store for confirmed-sent org dispatches whose ledger ACK has not
 * yet succeeded. Survives process restarts and arbitrarily long outages so a
 * subsequent retry only replays the ACK (preserving the original recipient)
 * instead of re-delivering the task to a potentially swapped head.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { resolveImcodesHome } from '../util/windows-daemon-lock.js';
import { assertNotRealImcodesPathInTests } from '../util/test-home-guard.js';

const PENDING_FILE = 'org-dispatches-pending-ack.json';
const MAX_PENDING_ENTRIES = 1_000;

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

export function orgDispatchPendingAckPath(): string {
  const envPath = process.env.IMCODES_ORG_DISPATCHES_PENDING_PATH?.trim();
  if (envPath) return envPath;
  return join(resolveImcodesHome(), PENDING_FILE);
}

function readAll(filePath: string): Record<string, PendingOrgDispatchAck> {
  try {
    if (!existsSync(filePath)) return {};
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed as Record<string, PendingOrgDispatchAck>;
  } catch {
    return {};
  }
}

function writeAllAtomic(filePath: string, data: Record<string, PendingOrgDispatchAck>): void {
  assertNotRealImcodesPathInTests(filePath, 'org-dispatches-pending-ack');
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const keys = Object.keys(data);
  if (keys.length > MAX_PENDING_ENTRIES) {
    const ordered = keys.sort((a, b) => (data[a]?.sentAt ?? 0) - (data[b]?.sentAt ?? 0));
    for (const oldKey of ordered.slice(0, keys.length - MAX_PENDING_ENTRIES)) {
      delete data[oldKey];
    }
  }
  const tmpPath = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(data), 'utf8');
  renameSync(tmpPath, filePath);
}

export function createFileOrgDispatchPendingAckStore(
  pathResolver: () => string = orgDispatchPendingAckPath,
): OrgDispatchPendingAckStore {
  return {
    get(key: string): PendingOrgDispatchAck | null {
      const filePath = pathResolver();
      assertNotRealImcodesPathInTests(filePath, 'org-dispatches-pending-ack');
      const all = readAll(filePath);
      const hit = all[key];
      return hit && typeof hit === 'object' ? hit : null;
    },
    set(key: string, entry: PendingOrgDispatchAck): void {
      const filePath = pathResolver();
      const all = readAll(filePath);
      all[key] = entry;
      writeAllAtomic(filePath, all);
    },
    delete(key: string): void {
      const filePath = pathResolver();
      assertNotRealImcodesPathInTests(filePath, 'org-dispatches-pending-ack');
      if (!existsSync(filePath)) return;
      const all = readAll(filePath);
      if (!(key in all)) return;
      delete all[key];
      writeAllAtomic(filePath, all);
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
