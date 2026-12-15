import { putTaskPairFixture } from '../../helpers/task-pair-fixture.js';
import { describe, expect, it } from 'vitest';
import { TaskPairStore, setTaskPairStoreForTests } from '../../../src/daemon/task-pairs/store.js';
import { MainCheckoutGuard } from '../../../src/daemon/task-pairs/main-checkout-guard.js';
import { TaskPairService } from '../../../src/daemon/task-pairs/service.js';
import { TASK_PAIR_RESOURCE_DEFAULT_TTL_MS, TASK_PAIR_TIMELINE_EVENT, scanTaskPairMarkers } from '../../../shared/task-pair.js';
import { pausePair } from '../../../src/daemon/task-pairs/suspension.js';
import { timelineEmitter } from '../../../src/daemon/timeline-emitter.js';
describe('pair resource claims', () => {
  it('conflicts across projects, expires and releases', () => {
    const store = new TaskPairStore(':memory:');
    expect(store.tryClaimResource({ project: 'a', taskId: 't1', owner: 'e1', resource: 'machine:211', mode: 'exclusive', ttlMs: 1000, now: 100 }).ok).toBe(true);
    expect(store.tryClaimResource({ project: 'b', taskId: 't2', owner: 'e2', resource: 'machine:211', mode: 'shared', ttlMs: 1000, now: 101 }).ok).toBe(false);
    expect(store.listActiveResourceClaims(1200)).toHaveLength(0);
    store.tryClaimResource({ project: 'a', taskId: 't1', owner: 'e1', resource: 'dir:x', mode: 'exclusive', ttlMs: 10000, now: 100 });
    expect(store.releaseResourceClaims('a', 't1', 200)).toHaveLength(1); store.close();
  });
  it('returns actionable holder and expiry details for a conflicting CLAIM marker', async () => {
    const store = new TaskPairStore(':memory:');
    setTaskPairStoreForTests(store);
    const service = new TaskPairService();
    service.applyMarker({ project: 'claims', writer: 'brain', marker: scanTaskPairMarkers('<!-- IMCODES_TASK DISPATCH t1 executor=e1 auditor=a1 -->').markers[0]!, source: 'marker', eventId: 'dispatch-t1', now: 100 });
    store.tryClaimResource({ project: 'claims', taskId: 't1', owner: 'e1', resource: 'machine:211', mode: 'exclusive', ttlMs: 600000, now: 100 });
    const marker = scanTaskPairMarkers('<!-- IMCODES_TASK CLAIM t2 resource="machine:211" mode=exclusive ttl=600 -->').markers[0]!;
    service.applyMarker({ project: 'claims', writer: 'brain', marker: scanTaskPairMarkers('<!-- IMCODES_TASK DISPATCH t2 executor=e2 auditor=a2 -->').markers[0]!, source: 'marker', eventId: 'dispatch-t2', now: 101 });
    const timeline: Array<Record<string, unknown>> = [];
    const off = timelineEmitter.on((event) => {
      if (event.type === TASK_PAIR_TIMELINE_EVENT && event.payload && typeof event.payload === 'object') timeline.push(event.payload as Record<string, unknown>);
    });
    const transition = service.applyMarker({ project: 'claims', writer: 'brain', marker, source: 'marker', eventId: 'claim-t2', now: 200 });
    expect(transition.effect).toBe('resource_conflict');
    expect(transition.resourceConflict).toMatchObject({ project: 'claims', taskId: 't1', owner: 'e1', resource: 'machine:211', expiresAt: 600100 });
    expect(timeline.some((payload) => (payload.resourceConflict as Record<string, unknown> | undefined)?.owner === 'e1')).toBe(true);
    expect(timeline.find((payload) => payload.effect === 'resource_conflict')?.resourceConflict).toMatchObject({ taskId: 't1', owner: 'e1', expiresAt: 600100 });
    off();
    await service.dispose();
    setTaskPairStoreForTests(undefined);
  });
  it('reports new checkout paths once and prioritizes credentials', async () => {
    const guard = new MainCheckoutGuard(); const exec = async () => '?? .env.local\0 M src/main.ts\0';
    expect((await guard.inspect('p', '/repo', { exec }))?.credentialPaths).toEqual(['.env.local']);
    expect(await guard.inspect('p', '/repo', { exec })).toBeUndefined();
  });
  it('self-checks a pair participant editing the main checkout', async () => {
    const guard = new MainCheckoutGuard();
    const notice = await guard.inspect('p', '/main', { writerSession: 'executor-1', pairParticipants: ['executor-1'], brainSession: 'brain-1', exec: async () => ' M src/owned.ts\0' });
    expect(notice?.paths).toEqual(['src/owned.ts']);
    expect(await guard.inspect('p', '/brain', { writerSession: 'brain-1', pairParticipants: ['executor-1'], brainSession: 'brain-1', exec: async () => ' M src/brain.ts\0' })).toBeUndefined();
  });
  it('ignores Brain activity and non-git failures', async () => {
    const guard = new MainCheckoutGuard();
    expect(await guard.inspect('p', '/repo', { brainActive: true, exec: async () => ' M file.ts\0' })).toBeUndefined();
    expect(await guard.inspect('p', '/missing', { exec: async () => { throw new Error('not git'); } })).toBeUndefined();
  });

  it('supports exclusive->shared downgrade, conflict-checked shared->exclusive upgrade, and 10m default TTL', async () => {
    const store = new TaskPairStore(':memory:');
    setTaskPairStoreForTests(store);
    const service = new TaskPairService();
    try {
      // 1. exclusive -> shared downgrade immediately lets a second task claim shared
      expect(store.tryClaimResource({ project: 'p1', taskId: 't1', owner: 'e1', resource: 'machine:211', mode: 'exclusive', ttlMs: 600_000, now: 1_000 })).toMatchObject({ ok: true, claim: { mode: 'exclusive' } });
      expect(store.tryClaimResource({ project: 'p2', taskId: 't2', owner: 'e2', resource: 'machine:211', mode: 'shared', ttlMs: 600_000, now: 1_100 }).ok).toBe(false);
      const downgraded = store.tryClaimResource({ project: 'p1', taskId: 't1', owner: 'e1', resource: 'machine:211', mode: 'shared', ttlMs: 600_000, now: 1_200 });
      expect(downgraded).toMatchObject({ ok: true, claim: { mode: 'shared', claimedAt: 1_000, renewedAt: 1_200, expiresAt: 601_200 } });
      expect(store.listActiveResourceClaims(1_200)[0]?.mode).toBe('shared');
      expect(store.tryClaimResource({ project: 'p2', taskId: 't2', owner: 'e2', resource: 'machine:211', mode: 'shared', ttlMs: 600_000, now: 1_300 }).ok).toBe(true);

      // 2. shared -> exclusive upgrade fails closed when t2 holds shared, without breaking t1's shared claim
      const upgradeBlocked = store.tryClaimResource({ project: 'p1', taskId: 't1', owner: 'e1', resource: 'machine:211', mode: 'exclusive', ttlMs: 600_000, now: 1_400 });
      expect(upgradeBlocked).toMatchObject({ ok: false, conflict: { taskId: 't2', owner: 'e2', mode: 'shared' } });
      expect(store.listResourceClaimsForPair('p1', 't1', 1_400)).toMatchObject([{ mode: 'shared', renewedAt: 1_200, expiresAt: 601_200 }]);

      // 3. Once t2 releases, t1 upgrades shared -> exclusive cleanly
      expect(store.releaseResourceClaim({ project: 'p2', taskId: 't2', resource: 'machine:211', owner: 'e2', now: 1_500 })).toHaveLength(1);
      expect(store.tryClaimResource({ project: 'p1', taskId: 't1', owner: 'e1', resource: 'machine:211', mode: 'exclusive', ttlMs: 600_000, now: 1_600 })).toMatchObject({ ok: true, claim: { mode: 'exclusive' } });
      expect(store.listActiveResourceClaims(1_600)).toMatchObject([{ taskId: 't1', mode: 'exclusive' }]);

      // 4. CLAIM marker defaults to 10m TTL and supports action=release
      service.applyMarker({ project: 'p1', writer: 'brain', marker: scanTaskPairMarkers('<!-- IMCODES_TASK DISPATCH t3 executor=e3 auditor=none -->').markers[0]!, source: 'marker', eventId: 'd3', now: 2_000 });
      const defaultTtlMarker = scanTaskPairMarkers('<!-- IMCODES_TASK CLAIM t3 resource="port:9000" mode=exclusive -->').markers[0]!;
      const claimed3 = service.applyMarker({ project: 'p1', writer: 'e3', marker: defaultTtlMarker, source: 'marker', eventId: 'c3', now: 2_100 });
      expect(claimed3.effect).toBe('resource_claimed');
      expect(claimed3.pair?.resourceClaims).toMatchObject([{ resource: 'port:9000', expiresAt: 2_100 + TASK_PAIR_RESOURCE_DEFAULT_TTL_MS }]);
      const releaseMarker = scanTaskPairMarkers('<!-- IMCODES_TASK CLAIM t3 resource="port:9000" action=release -->').markers[0]!;
      const released3 = service.applyMarker({ project: 'p1', writer: 'e3', marker: releaseMarker, source: 'marker', eventId: 'r3', now: 2_200 });
      expect(released3.effect).toBe('resource_released');
      expect(released3.pair?.resourceClaims).toEqual([]);
      expect(released3.pair?.resourceCleanup?.resources).toEqual(['port:9000']);
    } finally {
      await service.dispose();
      setTaskPairStoreForTests(undefined);
    }
  });

  it('auto-releases claims on passed, manual/dependency pausePair, and allows clean re-claim on next_round', async () => {
    const store = new TaskPairStore(':memory:');
    setTaskPairStoreForTests(store);
    const service = new TaskPairService();
    try {
      putTaskPairFixture(store, 'p', {
        taskId: 't_pass', brain: 'brain', executor: 'e1', auditor: 'a1', title: 't_pass', status: 'working',
        flags: [], flagSides: {}, round: 1, blocking: ['P0'], previousAuditors: [], capCounts: {}, capRound: 1, createdAt: 100, updatedAt: 100,
      });
      expect(service.claimResource({ project: 'p', taskId: 't_pass', owner: 'e1', resource: 'machine:win10', mode: 'exclusive', ttlMs: 600_000, now: 120 }).ok).toBe(true);
      expect(service.claimResource({ project: 'p', taskId: 't_pass', owner: 'a1', resource: 'machine:audit', mode: 'shared', ttlMs: 600_000, now: 125 }).ok).toBe(true);
      service.applyMarker({ project: 'p', writer: 'e1', marker: scanTaskPairMarkers('<!-- IMCODES_TASK READY_FOR_AUDIT t_pass path=/tmp/dir -->').markers[0]!, source: 'marker', eventId: 'rp', now: 130 });
      const passRes = service.applyMarker({ project: 'p', writer: 'a1', marker: scanTaskPairMarkers('<!-- IMCODES_TASK PASS t_pass p0=0 -->').markers[0]!, source: 'marker', eventId: 'pp', now: 140 });
      expect(passRes.toStatus).toBe('passed');
      expect(passRes.pair?.resourceClaims).toEqual([]);
      expect(store.listActiveResourceClaims(140)).toEqual([]);

      // Another pair can immediately claim the released exclusive machine
      expect(store.tryClaimResource({ project: 'other', taskId: 't_other', owner: 'e9', resource: 'machine:win10', mode: 'exclusive', ttlMs: 600_000, now: 150 }).ok).toBe(true);
      expect(store.releaseResourceClaim({ project: 'other', taskId: 't_other', resource: 'machine:win10', owner: 'e9', now: 160 })).toHaveLength(1);

      // Opening next_round then re-claiming the same resource succeeds with zero released_at residue
      service.applyMarker({ project: 'p', writer: 'brain', marker: scanTaskPairMarkers('<!-- IMCODES_TASK NEXT_ROUND t_pass note=round2 -->').markers[0]!, source: 'marker', eventId: 'nrp', now: 170 });
      const reclaim = service.claimResource({ project: 'p', taskId: 't_pass', owner: 'e1', resource: 'machine:win10', mode: 'exclusive', ttlMs: 600_000, now: 180 });
      expect(reclaim).toMatchObject({ ok: true, claim: { resource: 'machine:win10', mode: 'exclusive' } });

      // Dependency pause auto-releases claims as well
      putTaskPairFixture(store, 'p', {
        taskId: 't_up', brain: 'brain', executor: 'e2', auditor: 'none', title: 't_up', status: 'working',
        flags: [], flagSides: {}, round: 1, blocking: ['P0'], previousAuditors: [], capCounts: {}, capRound: 1, createdAt: 200, updatedAt: 200,
      });
      pausePair('p', 't_pass', 'brain', 'dependencies', ['t_up'], 'wait upstream');
      expect(store.listResourceClaimsForPair('p', 't_pass')).toEqual([]);
      expect(store.getPair('p', 't_pass')?.state.resourceClaims).toEqual([]);
    } finally {
      await service.dispose();
      setTaskPairStoreForTests(undefined);
    }
  });
});
