import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import type { ContextNamespace, ContextTargetRef } from '../../shared/context-types.js';
import {
  pruneLocalMemory,
  restoreArchivedMemory,
  writeProcessedProjection,
  listProcessedProjections,
  ensureContextNamespace,
  writeContextObservation,
  getContextObservationById,
} from '../../src/store/context-store.js';
import { cleanupIsolatedSharedContextDb, createIsolatedSharedContextDb } from '../util/shared-context-db.js';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');

const DAY_MS = 24 * 60 * 60 * 1000;

describe('memory-pruning', () => {
  let tempDir: string;
  let namespace: ContextNamespace;
  let _target: ContextTargetRef;

  beforeEach(async () => {
    tempDir = await createIsolatedSharedContextDb('memory-pruning');
    namespace = { scope: 'personal', projectId: 'repo', userId: 'user-1' };
    _target = { namespace, kind: 'session', sessionName: 'deck_repo_brain' };
  });

  afterEach(async () => {
    await cleanupIsolatedSharedContextDb(tempDir);
  });

  it('archives stale recent_summary with hit_count=0', () => {
    const now = Date.now();
    const staleTime = now - 31 * DAY_MS;

    writeProcessedProjection({
      namespace,
      class: 'recent_summary',
      sourceEventIds: ['evt-1'],
      summary: 'stale summary',
      content: { text: 'old data' },
      createdAt: staleTime,
      updatedAt: staleTime,
    });

    const result = pruneLocalMemory(now);
    expect(result.archived).toBe(1);

    // Verify the projection is no longer returned with default active-only listing
    // (listProcessedProjections returns all statuses, so check the raw DB)
    const all = listProcessedProjections(namespace);
    expect(all).toHaveLength(1);
    expect(all[0].status).toBe('archived');
  });

  it('keeps stale recent_summary with hit_count>0 active', () => {
    const now = Date.now();
    const staleTime = now - 31 * DAY_MS;

    // Write a projection then simulate a hit by directly updating the DB
    // Since writeProcessedProjection doesn't set hit_count, we need to use the DB
    const projection = writeProcessedProjection({
      namespace,
      class: 'recent_summary',
      sourceEventIds: ['evt-2'],
      summary: 'used summary',
      content: { text: 'used data' },
      createdAt: staleTime,
      updatedAt: staleTime,
    });

    // Manually update hit_count via a raw DB connection
    const db = new DatabaseSync(process.env.IMCODES_CONTEXT_DB_PATH!);
    db.prepare('UPDATE context_processed_local SET hit_count = 5 WHERE id = ?').run(projection.id);
    db.close();

    const result = pruneLocalMemory(now);
    expect(result.archived).toBe(0);

    const all = listProcessedProjections(namespace);
    expect(all).toHaveLength(1);
    expect(all[0].status).toBe('active');
  });

  it('never auto-archives durable_memory_candidate at 30/31 days regardless of hit_count', () => {
    const now = Date.now();
    const staleTime = now - 31 * DAY_MS;

    writeProcessedProjection({
      namespace,
      class: 'durable_memory_candidate',
      sourceEventIds: ['evt-3'],
      summary: 'durable memory',
      content: { text: 'important' },
      createdAt: staleTime,
      updatedAt: staleTime,
    });

    const result = pruneLocalMemory(now);
    expect(result.archived).toBe(0);

    const all = listProcessedProjections(namespace);
    expect(all).toHaveLength(1);
    expect(all[0].status).toBe('active');
  });

  it('archives durable_memory_candidate older than 90 days with hit_count=0 and allows restoring', () => {
    const now = Date.now();
    const staleTime = now - 91 * DAY_MS;

    const proj = writeProcessedProjection({
      namespace,
      class: 'durable_memory_candidate',
      sourceEventIds: ['evt-3-old'],
      summary: '91-day durable memory',
      content: { text: 'ancient important fact' },
      createdAt: staleTime,
      updatedAt: staleTime,
    });

    const result = pruneLocalMemory(now);
    expect(result.archived).toBe(1);

    const all = listProcessedProjections(namespace);
    expect(all).toHaveLength(1);
    expect(all[0].status).toBe('archived');

    // Restores cleanly
    const restored = restoreArchivedMemory(proj.id);
    expect(restored).toBe(true);
    expect(listProcessedProjections(namespace)[0].status).toBe('active');
  });

  it('keeps durable_memory_candidate older than 90 days active when hit_count > 0', () => {
    const now = Date.now();
    const staleTime = now - 95 * DAY_MS;

    const proj = writeProcessedProjection({
      namespace,
      class: 'durable_memory_candidate',
      sourceEventIds: ['evt-3-used'],
      summary: 'reinforced durable memory',
      content: { text: 'actively used fact' },
      createdAt: staleTime,
      updatedAt: staleTime,
    });

    const db = new DatabaseSync(process.env.IMCODES_CONTEXT_DB_PATH!);
    db.prepare('UPDATE context_processed_local SET hit_count = 2 WHERE id = ?').run(proj.id);
    db.close();

    const result = pruneLocalMemory(now);
    expect(result.archived).toBe(0);
    expect(listProcessedProjections(namespace)[0].status).toBe('active');
  });

  it('archives orphan candidate context_observations older than 30 days while preserving active and promoted observations', () => {
    const now = Date.now();
    const nsRow = ensureContextNamespace(namespace, now);

    // 1. Orphan candidate older than 30 days (should be archived)
    const oldCandidate = writeContextObservation({
      namespaceId: nsRow.id,
      scope: 'personal',
      class: 'fact',
      origin: 'agent_learned',
      fingerprint: 'fp-1',
      content: { text: 'old candidate observation' },
      state: 'candidate',
      now: now - 35 * DAY_MS,
    });
    // Ensure updated_at is in the past
    const db = new DatabaseSync(process.env.IMCODES_CONTEXT_DB_PATH!);
    db.prepare('UPDATE context_observations SET updated_at = ? WHERE id = ?').run(now - 35 * DAY_MS, oldCandidate.id);

    // 2. Fresh candidate (<30 days, should stay candidate)
    const freshCandidate = writeContextObservation({
      namespaceId: nsRow.id,
      scope: 'personal',
      class: 'fact',
      origin: 'agent_learned',
      fingerprint: 'fp-2',
      content: { text: 'fresh candidate observation' },
      state: 'candidate',
      now: now - 10 * DAY_MS,
    });
    db.prepare('UPDATE context_observations SET updated_at = ? WHERE id = ?').run(now - 10 * DAY_MS, freshCandidate.id);

    // 3. Active observation older than 30 days (should stay active)
    const oldActive = writeContextObservation({
      namespaceId: nsRow.id,
      scope: 'personal',
      class: 'fact',
      origin: 'agent_learned',
      fingerprint: 'fp-3',
      content: { text: 'old active observation' },
      state: 'active',
      now: now - 40 * DAY_MS,
    });
    db.prepare('UPDATE context_observations SET updated_at = ? WHERE id = ?').run(now - 40 * DAY_MS, oldActive.id);

    // 4. Promoted observation older than 30 days (should stay promoted)
    const oldPromoted = writeContextObservation({
      namespaceId: nsRow.id,
      scope: 'personal',
      class: 'fact',
      origin: 'agent_learned',
      fingerprint: 'fp-4',
      content: { text: 'old promoted observation' },
      state: 'promoted',
      now: now - 40 * DAY_MS,
    });
    db.prepare('UPDATE context_observations SET updated_at = ? WHERE id = ?').run(now - 40 * DAY_MS, oldPromoted.id);

    // 5. Candidate observation older than 30 days with a projection_id (linked candidate, NOT orphan -> should stay candidate)
    const linkedCandidate = writeContextObservation({
      namespaceId: nsRow.id,
      scope: 'personal',
      class: 'fact',
      origin: 'agent_learned',
      fingerprint: 'fp-5',
      content: { text: 'linked candidate observation' },
      state: 'candidate',
      now: now - 40 * DAY_MS,
    });
    db.prepare('UPDATE context_observations SET updated_at = ?, projection_id = ? WHERE id = ?').run(now - 40 * DAY_MS, 'proj-linked-1', linkedCandidate.id);
    db.close();

    const pruneResult = pruneLocalMemory(now);
    expect(pruneResult.archived).toBe(1);

    expect(getContextObservationById(oldCandidate.id)?.state).toBe('archived');
    expect(getContextObservationById(freshCandidate.id)?.state).toBe('candidate');
    expect(getContextObservationById(oldActive.id)?.state).toBe('active');
    expect(getContextObservationById(oldPromoted.id)?.state).toBe('promoted');
    expect(getContextObservationById(linkedCandidate.id)?.state).toBe('candidate');
  });

  it('restored durable_memory_candidate stays active on immediate subsequent prune', () => {
    const now = Date.now();
    const staleTime = now - 95 * DAY_MS;

    const projection = writeProcessedProjection({
      namespace,
      class: 'durable_memory_candidate',
      sourceEventIds: ['evt-durable-restore'],
      summary: 'durable candidate to restore',
      content: { text: 'important data' },
      createdAt: staleTime,
      updatedAt: staleTime,
    });

    // 1. Initial prune archives it (>90d, hit_count=0)
    const prune1 = pruneLocalMemory(now);
    expect(prune1.archived).toBe(1);
    expect(listProcessedProjections(namespace)[0].status).toBe('archived');

    // 2. Restore it at 'now'
    const restored = restoreArchivedMemory(projection.id, now);
    expect(restored).toBe(true);
    expect(listProcessedProjections(namespace)[0].status).toBe('active');

    // 3. Immediate subsequent prune must NOT archive it again
    const prune2 = pruneLocalMemory(now);
    expect(prune2.archived).toBe(0);
    expect(listProcessedProjections(namespace)[0].status).toBe('active');
  });

  it('restored recent_summary preserves original updated_at contract', () => {
    const now = Date.now();
    const staleTime = now - 35 * DAY_MS;

    const projection = writeProcessedProjection({
      namespace,
      class: 'recent_summary',
      sourceEventIds: ['evt-summary-restore'],
      summary: 'recent summary to restore',
      content: { text: 'summary text' },
      createdAt: staleTime,
      updatedAt: staleTime,
    });

    // 1. Prune archives it
    pruneLocalMemory(now);

    // 2. Restore it
    restoreArchivedMemory(projection.id, now);

    // 3. recent_summary does NOT reset its 30-day clock; updated_at is preserved
    const db = new DatabaseSync(process.env.IMCODES_CONTEXT_DB_PATH!);
    const row = db.prepare('SELECT updated_at FROM context_processed_local WHERE id = ?').get(projection.id) as { updated_at: number };
    db.close();
    expect(row.updated_at).toBe(staleTime);
  });

  it('keeps fresh recent_summary active', () => {
    const now = Date.now();
    const freshTime = now - 10 * DAY_MS; // 10 days ago — within 30-day window

    writeProcessedProjection({
      namespace,
      class: 'recent_summary',
      sourceEventIds: ['evt-4'],
      summary: 'fresh summary',
      content: { text: 'recent data' },
      createdAt: freshTime,
      updatedAt: freshTime,
    });

    const result = pruneLocalMemory(now);
    expect(result.archived).toBe(0);

    const all = listProcessedProjections(namespace);
    expect(all).toHaveLength(1);
    expect(all[0].status).toBe('active');
  });

  it('restoreArchivedMemory sets status back to active', () => {
    const now = Date.now();
    const staleTime = now - 31 * DAY_MS;

    const projection = writeProcessedProjection({
      namespace,
      class: 'recent_summary',
      sourceEventIds: ['evt-5'],
      summary: 'archived then restored',
      content: { text: 'revived' },
      createdAt: staleTime,
      updatedAt: staleTime,
    });

    // Archive it
    const pruneResult = pruneLocalMemory(now);
    expect(pruneResult.archived).toBe(1);

    // Restore it
    const restored = restoreArchivedMemory(projection.id);
    expect(restored).toBe(true);

    const all = listProcessedProjections(namespace);
    expect(all).toHaveLength(1);
    expect(all[0].status).toBe('active');
  });

  it('restoreArchivedMemory returns false for non-archived projection', () => {
    const now = Date.now();

    const projection = writeProcessedProjection({
      namespace,
      class: 'recent_summary',
      sourceEventIds: ['evt-6'],
      summary: 'active projection',
      content: { text: 'still active' },
      createdAt: now,
      updatedAt: now,
    });

    const restored = restoreArchivedMemory(projection.id);
    expect(restored).toBe(false);
  });
});
