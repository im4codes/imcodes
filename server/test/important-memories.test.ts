import { describe, expect, it, vi } from 'vitest';
import {
  handleImportantMemoryNotifyPayload,
  parseImportantMemoryNotifyPayload,
} from '../src/ws/important-memories-notify.js';
import {
  ImportantMemoryValidationError,
  saveImportantMemory,
  listImportantMemories,
  importLegacyObservations,
} from '../src/db/important-memories.js';
import type { Database } from '../src/db/client.js';

describe('important memories server notify & validation guards', () => {
  it('parses valid notify payloads and suppresses same-pod broadcasts', () => {
    const raw = JSON.stringify({
      userId: 'u1',
      scopeType: 'project',
      scopeId: 'repo/a',
      revision: 3,
      action: 'save',
      originPodId: 'pod-a',
    });
    expect(parseImportantMemoryNotifyPayload(raw)).toMatchObject({
      userId: 'u1',
      scopeType: 'project',
      scopeId: 'repo/a',
      revision: 3,
      action: 'save',
    });

    const broadcast = vi.fn(() => 1);
    expect(handleImportantMemoryNotifyPayload(raw, 'pod-a', { hasOpenBrowsers: () => true, broadcast })).toBe(0);
    expect(broadcast).not.toHaveBeenCalled();

    expect(handleImportantMemoryNotifyPayload(raw, 'pod-b', { hasOpenBrowsers: () => true, broadcast })).toBe(1);
    expect(broadcast).toHaveBeenCalledTimes(1);
  });

  it('rejects writing or reading user-private scope in sharedSession mode', async () => {
    const stubDb = {
      query: vi.fn(async () => []),
      queryOne: vi.fn(async () => null),
      execute: vi.fn(async () => ({ rowCount: 0 })),
      transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(stubDb)),
    } as unknown as Database;

    await expect(saveImportantMemory(stubDb, {
      userId: 'u1',
      actorUserId: 'u2',
      scopeType: 'user',
      title: 'Private',
      content: 'Must not be saved in shared session',
      sharedSession: true,
    })).rejects.toBeInstanceOf(ImportantMemoryValidationError);

    const listed = await listImportantMemories(stubDb, {
      userId: 'u1',
      actorUserId: 'u2',
      scopeType: 'user',
      sharedSession: true,
    });
    expect(listed.memories).toEqual([]);
    expect(listed.revisions).toEqual([]);
    expect(stubDb.query).not.toHaveBeenCalled();
  });

  it('returns empty summary for empty legacy import batch without mutating DB', async () => {
    const stubDb = {
      query: vi.fn(async () => []),
      queryOne: vi.fn(async () => null),
      execute: vi.fn(async () => ({ rowCount: 0 })),
      transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(stubDb)),
    } as unknown as Database;

    const result = await importLegacyObservations(stubDb, { userId: 'u1', items: [] });
    expect(result).toEqual({ imported: 0, duplicates: 0, rejected: 0, skipped: 0, affectedScopes: [] });
    expect(stubDb.execute).not.toHaveBeenCalled();
  });
});
