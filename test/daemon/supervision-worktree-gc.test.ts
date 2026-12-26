import { execFile, execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AsyncSemaphore,
  SUPERVISION_WORKTREE_GC_MAX_ASSIGNMENTS,
  SUPERVISION_WORKTREE_GC_REASONS,
  countTaskPairCommitsNotInAnyBranch,
  createTaskPairBranchPatchCache,
  getTier3RawCacheStatsForTests,
  inspectSupervisionGitWorktree,
  listTaskPairCommitsNotInAnyBranch,
  resetTaskPairCommitCacheForTests,
  runSupervisionWorktreeGc,
  setTaskPairCacheBoundsForTests,
  setTaskPairGitObserverForTests,
  setTier3BranchScanLimitsForTests,
  type SupervisionWorktreeGitInspection,
  type SupervisionWorktreeMetadata,
  type SupervisionWorktreeRegistryReference,
} from '../../src/daemon/supervision-worktree-gc.js';
import { SupervisionTaskRegistry } from '../../src/daemon/supervision-state-store.js';
import {
  createSupervisionWorktreeGcDeps,
  runScheduledSupervisionWorktreeGcBatch,
} from '../../src/daemon/supervision-registry-port.js';

const execFileAsync = promisify(execFile);
const roots: string[] = [];

afterEach(async () => {
  setTaskPairGitObserverForTests(undefined);
  setTier3BranchScanLimitsForTests(undefined);
  resetTaskPairCommitCacheForTests();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function makeRoot(prefix = 'supervision-worktree-gc-'): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

async function createCandidate(
  root: string,
  assignmentId: string,
  options: {
    evidence?: boolean;
    unknownContent?: boolean;
    taskId?: string;
    metadata?: boolean;
    sessionName?: string;
  } = {},
): Promise<{ path: string; repoPath: string; metadata: SupervisionWorktreeMetadata; metadataText: string }> {
  const sessionName = options.sessionName ?? 'deck_gc_brain';
  const path = join(root, 'imcodes', sessionName, assignmentId);
  const repoPath = join(path, 'repo');
  await mkdir(repoPath, { recursive: true });
  const metadata: SupervisionWorktreeMetadata = {
    taskId: options.taskId ?? `task_${assignmentId}`,
    assignmentId,
    sessionName,
    baseRevision: 'a'.repeat(40),
    repoPath,
    createdAt: '2026-08-30T00:00:00Z',
  };
  const metadataText = `${JSON.stringify(metadata)}\n`;
  if (options.metadata !== false) await writeFile(join(path, 'metadata.json'), metadataText);
  if (options.evidence) {
    await mkdir(join(path, 'evidence'));
    await writeFile(join(path, 'evidence', 'owned-files.sha256'), 'unique\n');
  }
  if (options.unknownContent) await writeFile(join(path, 'notes.txt'), 'unknown owner bytes');
  return { path, repoPath, metadata, metadataText };
}

function registryReference(
  metadata: SupervisionWorktreeMetadata,
  input: {
    status?: string; leaseId?: string; claims?: boolean; archivedAt?: number;
    completeAuthority?: boolean; updatedAt?: number; taskStatus?: string;
  } = {},
): SupervisionWorktreeRegistryReference {
  const status = input.status ?? 'finalized';
  const revision = 'legacy-test-r1';
  const attemptId = 'legacy-test-audit-r1';
  const completeAuthority = input.completeAuthority !== false;
  return {
    available: true,
    assignment: {
      assignmentId: metadata.assignmentId,
      taskId: metadata.taskId,
      status,
      leaseId: input.leaseId ?? '',
      updatedAt: input.updatedAt ?? Date.now(),
      ...(completeAuthority ? { auditAttemptId: attemptId, auditRevision: revision, verdict: 'PASS' } : {}),
    },
    task: {
      taskId: metadata.taskId,
      projectName: 'cd',
      status: input.taskStatus ?? (status === 'finalized' ? 'finalized' : 'implementing'),
      ...(input.archivedAt === undefined ? {} : { archivedAt: input.archivedAt }),
      assignments: [{
        assignmentId: metadata.assignmentId, status, leaseId: input.leaseId ?? '',
        updatedAt: input.updatedAt ?? Date.now(),
      }],
      ...(completeAuthority ? {
        commitSha: 'a'.repeat(40),
        pushRemoteRef: 'refs/heads/dev',
        finalization: {
          revision, auditAttemptId: attemptId, auditRevision: revision, verdict: 'PASS',
          integrationManifest: [{ path: 'src/owned.ts', sha256: '1'.repeat(64) }],
          commitSha: 'a'.repeat(40), pushResult: 'already_present',
          pushRemoteRef: 'refs/heads/dev', ciResult: 'success',
        },
      } : {}),
    },
    claims: input.claims ? [{ assignmentId: metadata.assignmentId, path: 'src/owned.ts' }] : [],
    ...(completeAuthority ? {
      auditReceipts: [{
        assignmentId: 'supervision_assignment_auditor', attemptId, revision,
        receiptKind: 'final', verdict: 'PASS',
      }],
    } : {}),
  };
}

const eligibleGit = (commonDir = '/tmp/git-common'): SupervisionWorktreeGitInspection => ({
  ok: true,
  commonDir,
  registered: true,
  locked: false,
  dirty: false,
  untracked: false,
  branchOnly: false,
  unpushed: false,
  finalizationVerified: true,
});

describe('bounded supervision worktree GC', () => {
  it('does not turn persistent session names into blanket worktree protection', () => {
    expect(createSupervisionWorktreeGcDeps()).not.toHaveProperty('protectedSessionNames');
  });

  it('surfaces retained-artifact cleanup counts and bytes in the housekeeping result', async () => {
    const root = await makeRoot();
    const result = await runSupervisionWorktreeGc({ projectName: 'cd', worktreesRoot: root }, {
      resolveRegistryReference: () => ({ available: true }),
      protectedPaths: [],
      sweepRetainedArtifacts: async () => ({
        mode: 'dryRun', scanned: 2, deleted: 1, releasedBytes: 4096, retained: 1, hasMore: false,
        entries: [{
          kind: 'backup', key: 'cd/deck/asg.patch', path: '/managed/asg.patch',
          action: 'delete', reason: 'backup_retention_elapsed', bytes: 4096,
        }],
      }),
    });
    expect(result.artifactRetention).toMatchObject({ deleted: 1, releasedBytes: 4096, retained: 1 });
  });

  function consumedFinalizationReference(
    metadata: SupervisionWorktreeMetadata,
    options: {
      successor?: boolean;
      pendingCompletionEvidence?: boolean;
      adoptedCompletionEvidence?: boolean;
      withCi?: boolean;
    } = {},
  ): SupervisionWorktreeRegistryReference {
    const revision = 'frozen-r1';
    const attemptId = 'audit-r1';
    const assignment = {
      assignmentId: metadata.assignmentId,
      taskId: metadata.taskId,
      status: options.adoptedCompletionEvidence ? 'cancelled' : 'finalized',
      leaseId: '',
      updatedAt: Date.now(),
      ...(options.adoptedCompletionEvidence ? {} : {
        auditAttemptId: attemptId,
        auditRevision: revision,
        verdict: 'PASS',
      }),
    };
    return {
      available: true,
      assignment,
      task: {
        taskId: metadata.taskId,
        projectName: 'cd',
        status: options.successor ? 'implementing' : 'finalized',
        assignments: [
          assignment,
          ...(options.successor ? [{
            assignmentId: 'supervision_assignment_successor', status: 'implementing', leaseId: 'successor-lease',
            auditRevision: 'frozen-r2',
          }] : []),
          ...(options.adoptedCompletionEvidence ? [{
            assignmentId: 'supervision_assignment_adopter', status: 'finalized', leaseId: '',
            auditAttemptId: attemptId, auditRevision: revision, verdict: 'PASS',
          }] : []),
        ],
        commitSha: 'a'.repeat(40),
        pushRemoteRef: 'refs/heads/dev',
        finalization: {
          revision,
          auditAttemptId: attemptId,
          auditRevision: revision,
          verdict: 'PASS',
          integrationManifest: [{ path: 'src/owned.ts', sha256: '1'.repeat(64) }],
          commitSha: 'a'.repeat(40),
          pushResult: 'already_present',
          pushRemoteRef: 'refs/heads/dev',
          ...(options.withCi === false ? {} : { ciResult: 'success' as const }),
        },
      },
      claims: [],
      auditReceipts: [{
        assignmentId: 'supervision_assignment_auditor', attemptId, revision,
        receiptKind: 'final', verdict: 'PASS',
      }],
      completionEvidence: options.pendingCompletionEvidence ? [{
        sourceAssignmentId: metadata.assignmentId, status: 'pending',
      }] : options.adoptedCompletionEvidence ? [{
        sourceAssignmentId: metadata.assignmentId, status: 'adopted',
        adoptedByAssignmentId: 'supervision_assignment_adopter', revision,
        files: [{ path: 'src/owned.ts', sha256: '1'.repeat(64) }],
      }] : [],
    } as SupervisionWorktreeRegistryReference;
  }

  it('uses terminal assignment authority instead of requiring task evidence owned by a different role', async () => {
    const root = await makeRoot();
    await createCandidate(root, 'supervision_assignment_missing-authority');
    const result = await runSupervisionWorktreeGc({ projectName: 'cd', worktreesRoot: root }, {
      resolveRegistryReference: (metadata) => registryReference(metadata, { completeAuthority: false }),
      inspectGit: async () => eligibleGit(),
      protectedPaths: [],
    });
    expect(result.entries[0]).toMatchObject({ action: 'delete', reason: SUPERVISION_WORKTREE_GC_REASONS.ELIGIBLE });
  });

  it('automatically removes only a fully consumed pushed worktree and reports released bytes', async () => {
    const root = await makeRoot();
    await createCandidate(root, 'supervision_assignment_consumed');
    const removeRegisteredWorktree = vi.fn(async (_inspection, repoPath: string) => {
      await rm(repoPath, { recursive: true, force: false });
      return true;
    });
    const result = await runSupervisionWorktreeGc({
      projectName: 'cd', mode: 'apply', worktreesRoot: root,
    }, {
      resolveRegistryReference: (metadata) => consumedFinalizationReference(metadata),
      measureDirectoryBytes: async () => 4096,
      inspectGit: async () => eligibleGit(),
      removeRegisteredWorktree,
      removeDirectory: (path) => rm(path, { recursive: true, force: false }),
      protectedPaths: [],
    } as any);
    expect(result).toMatchObject({ deleted: 1, releasedBytes: 4096 });
    expect(removeRegisteredWorktree).toHaveBeenCalledTimes(1);
  });

  it('does not turn absent CI evidence into a worktree-retention gate after finalization', async () => {
    const root = await makeRoot();
    await createCandidate(root, 'supervision_assignment_no-ci');
    const removeRegisteredWorktree = vi.fn(async (_inspection, repoPath: string) => {
      await rm(repoPath, { recursive: true, force: false });
      return true;
    });
    const result = await runSupervisionWorktreeGc({
      projectName: 'cd', mode: 'apply', worktreesRoot: root,
    }, {
      resolveRegistryReference: (metadata) => consumedFinalizationReference(metadata, { withCi: false }),
      inspectGit: async () => eligibleGit(),
      removeRegisteredWorktree,
      removeDirectory: (path) => rm(path, { recursive: true, force: false }),
      protectedPaths: [],
    } as any);
    expect(result.deleted).toBe(1);
    expect(removeRegisteredWorktree).toHaveBeenCalledOnce();
  });

  it('discovers an existing compact asg worktree without a legacy metadata sidecar', async () => {
    const root = await makeRoot();
    const created = await createCandidate(root, 'asg_abc123', { metadata: false });
    const result = await runSupervisionWorktreeGc({ projectName: 'cd', worktreesRoot: root }, {
      resolveRegistryReference: () => ({ available: false }),
      resolveRegistryReferenceByAssignment: ({ assignmentId, sessionName, repoPath }) => {
        expect(assignmentId).toBe(created.metadata.assignmentId);
        expect(sessionName).toBe(created.metadata.sessionName);
        expect(basename(repoPath)).toBe('repo');
        return consumedFinalizationReference(created.metadata);
      },
      inspectGit: async () => eligibleGit(),
      protectedPaths: [],
    });
    expect(result.entries).toEqual([
      expect.objectContaining({ assignmentId: 'asg_abc123', action: 'delete', reason: SUPERVISION_WORKTREE_GC_REASONS.ELIGIBLE }),
    ]);
  });

  it('pages legacy repo-less assignment shells by durable cursor instead of retaining invalid_layout forever', async () => {
    const root = await makeRoot();
    const references = new Map<string, SupervisionWorktreeRegistryReference>();
    for (let index = 0; index < 105; index += 1) {
      const created = await createCandidate(root, `asg_${String(index).padStart(3, '0')}`, { metadata: false });
      await rm(created.repoPath, { recursive: true, force: false });
      references.set(created.metadata.assignmentId, consumedFinalizationReference(created.metadata));
    }
    const inspectGit = vi.fn(async () => eligibleGit());
    const deps = {
      resolveRegistryReference: () => ({ available: false }),
      resolveRegistryReferenceByAssignment: ({ assignmentId }: { assignmentId: string }) => (
        references.get(assignmentId) ?? { available: true }
      ),
      inspectGit,
      protectedPaths: [],
    };
    const first = await runSupervisionWorktreeGc({
      projectName: 'cd', worktreesRoot: root, limit: 100,
    }, deps);
    expect(first).toMatchObject({ scanned: 100, hasMore: true });
    expect(first.entries).toHaveLength(100);
    expect(first.entries.every((entry) => (
      entry.action === 'delete'
      && entry.reason === SUPERVISION_WORKTREE_GC_REASONS.ELIGIBLE
      && entry.detail === 'legacy_shell_without_repo'
    ))).toBe(true);
    const second = await runSupervisionWorktreeGc({
      projectName: 'cd', worktreesRoot: root, limit: 100, cursor: first.nextCursor,
    }, deps);
    expect(second).toMatchObject({ scanned: 5, hasMore: false });
    expect(inspectGit).not.toHaveBeenCalled();
  });

  it('classifies a repo-less legacy active projection as active authority, never invalid layout or deletion', async () => {
    const root = await makeRoot();
    const created = await createCandidate(root, 'asg_activelegacy', { metadata: false });
    await rm(created.repoPath, { recursive: true, force: false });
    const result = await runSupervisionWorktreeGc({ projectName: 'cd', worktreesRoot: root }, {
      resolveRegistryReference: () => ({ available: false }),
      resolveRegistryReferenceByAssignment: () => registryReference(created.metadata, { status: 'implementing' }),
      protectedPaths: [],
    });
    expect(result.entries).toEqual([
      expect.objectContaining({
        assignmentId: created.metadata.assignmentId,
        action: 'retain',
        reason: SUPERVISION_WORKTREE_GC_REASONS.ACTIVE_REFERENCE,
      }),
    ]);
  });

  it('retains late frozen evidence until adopt/discard is resolved', async () => {
    const root = await makeRoot();
    await createCandidate(root, 'supervision_assignment_late-frozen');
    const result = await runSupervisionWorktreeGc({ projectName: 'cd', worktreesRoot: root }, {
      resolveRegistryReference: (metadata) => consumedFinalizationReference(metadata, {
        pendingCompletionEvidence: true,
      }),
      inspectGit: async () => eligibleGit(),
      protectedPaths: [],
    } as any);
    expect(result.entries[0]).toMatchObject({
      action: 'retain', reason: (SUPERVISION_WORKTREE_GC_REASONS as any).PENDING_COMPLETION_EVIDENCE,
    });
  });

  it('allows a consumed predecessor beside an active successor but never the successor', async () => {
    const root = await makeRoot();
    await createCandidate(root, 'supervision_assignment_consumed-predecessor');
    const result = await runSupervisionWorktreeGc({ projectName: 'cd', worktreesRoot: root }, {
      resolveRegistryReference: (metadata) => consumedFinalizationReference(metadata, { successor: true }),
      inspectGit: async () => eligibleGit(),
      protectedPaths: [],
    } as any);
    expect(result.entries[0]).toMatchObject({ action: 'delete', reason: SUPERVISION_WORKTREE_GC_REASONS.ELIGIBLE });
  });

  it('collects a cancelled predecessor after its completion evidence is no longer pending', async () => {
    const root = await makeRoot();
    await createCandidate(root, 'supervision_assignment_adopted-predecessor');
    const result = await runSupervisionWorktreeGc({ projectName: 'cd', worktreesRoot: root }, {
      resolveRegistryReference: (metadata) => consumedFinalizationReference(metadata, {
        adoptedCompletionEvidence: true, successor: true,
      }),
      inspectGit: async () => eligibleGit(),
      protectedPaths: [],
    });
    expect(result.entries[0]).toMatchObject({ action: 'delete', reason: SUPERVISION_WORKTREE_GC_REASONS.ELIGIBLE });
  });

  it('persists the automatic GC cursor/cooldown across restart and never repeats a completed deletion', async () => {
    const root = await makeRoot();
    const stateRoot = await makeRoot('supervision-worktree-gc-state-');
    const dbPath = join(stateRoot, 'registry.sqlite');
    await createCandidate(root, 'supervision_assignment_scheduled');
    let registry = new SupervisionTaskRegistry({ dbPath });
    const owner = {
      sessionName: 'deck_gc_worker', sessionInstanceId: 'instance', runtimeEpoch: 'epoch',
      agentType: 'codex-sdk', providerFamily: 'openai',
    };
    expect(registry.createOrGet({ taskId: 'gc-schedule', projectName: 'cd' })).toMatchObject({ ok: true });
    const assignment = registry.createAssignment({
      taskId: 'gc-schedule', assignmentId: 'gc-schedule-worker', role: 'implementer', identity: owner,
    });
    if (!assignment.ok) throw new Error(assignment.reason);
    expect(registry.applyTaskIntent({
      taskId: 'gc-schedule', assignmentId: assignment.value.assignmentId,
      intent: 'cancel', toStatus: 'cancelled', now: 10,
    })).toMatchObject({ ok: true });
    const removeRegisteredWorktree = vi.fn(async (_inspection, repoPath: string) => {
      await rm(repoPath, { recursive: true, force: false });
      return true;
    });
    const deps = {
      resolveRegistryReference: (metadata: SupervisionWorktreeMetadata) => consumedFinalizationReference(metadata),
      inspectGit: async () => eligibleGit(),
      removeRegisteredWorktree,
      removeDirectory: (path: string) => rm(path, { recursive: true, force: false }),
      protectedPaths: [],
    };
    const scheduledAt = Date.now() + 1;
    expect(await runScheduledSupervisionWorktreeGcBatch(scheduledAt, { registry, worktreesRoot: root, deps }))
      .toMatchObject({ deleted: 1 });
    expect(await runScheduledSupervisionWorktreeGcBatch(scheduledAt + 1, { registry, worktreesRoot: root, deps }))
      .toBeUndefined();
    registry.close();
    registry = new SupervisionTaskRegistry({ dbPath });
    expect(await runScheduledSupervisionWorktreeGcBatch(scheduledAt + 10 * 60_000, {
      registry, worktreesRoot: root, deps,
    })).toMatchObject({ deleted: 0, scanned: 0 });
    expect(removeRegisteredWorktree).toHaveBeenCalledTimes(1);
    registry.close();
  });

  it('defaults to dry-run and explains every registry, evidence, and Git refusal without deleting', async () => {
    const root = await makeRoot();
    const cases = [
      ['supervision_assignment_eligible', SUPERVISION_WORKTREE_GC_REASONS.ELIGIBLE],
      ['supervision_assignment_active', SUPERVISION_WORKTREE_GC_REASONS.ACTIVE_REFERENCE],
      ['supervision_assignment_lease', SUPERVISION_WORKTREE_GC_REASONS.ACTIVE_LEASE],
      ['supervision_assignment_claim', SUPERVISION_WORKTREE_GC_REASONS.ACTIVE_CLAIMS],
      ['supervision_assignment_unknown', SUPERVISION_WORKTREE_GC_REASONS.UNKNOWN_OWNER],
      ['supervision_assignment_unavailable', SUPERVISION_WORKTREE_GC_REASONS.REGISTRY_UNAVAILABLE],
      ['supervision_assignment_evidence', SUPERVISION_WORKTREE_GC_REASONS.UNIQUE_EVIDENCE],
      ['supervision_assignment_dirty', SUPERVISION_WORKTREE_GC_REASONS.DIRTY],
      ['supervision_assignment_untracked', SUPERVISION_WORKTREE_GC_REASONS.UNTRACKED],
      ['supervision_assignment_branch', SUPERVISION_WORKTREE_GC_REASONS.BRANCH_ONLY],
      ['supervision_assignment_unpushed', SUPERVISION_WORKTREE_GC_REASONS.UNPUSHED_BRANCH],
      ['supervision_assignment_unknown-content', SUPERVISION_WORKTREE_GC_REASONS.UNKNOWN_CONTENT],
    ] as const;
    const metadata = new Map<string, SupervisionWorktreeMetadata>();
    for (const [assignmentId] of cases) {
      const created = await createCandidate(root, assignmentId, {
        evidence: assignmentId.endsWith('evidence'),
        unknownContent: assignmentId.endsWith('unknown-content'),
      });
      metadata.set(assignmentId, created.metadata);
    }
    const removeRegisteredWorktree = vi.fn(async () => true);
    const removeDirectory = vi.fn(async () => undefined);
    const result = await runSupervisionWorktreeGc({ projectName: 'cd', worktreesRoot: root, limit: 100 }, {
      resolveRegistryReference: (candidate) => {
        if (candidate.assignmentId.endsWith('unavailable')) return { available: false };
        if (candidate.assignmentId.endsWith('unknown')) return { available: true };
        if (candidate.assignmentId.endsWith('active')) return registryReference(candidate, { status: 'implementing' });
        if (candidate.assignmentId.endsWith('lease')) return registryReference(candidate, { leaseId: 'lease-1' });
        if (candidate.assignmentId.endsWith('claim')) return registryReference(candidate, { claims: true });
        if (['dirty', 'untracked', 'branch', 'unpushed'].some((suffix) => candidate.assignmentId.endsWith(suffix))) {
          return registryReference(candidate, { completeAuthority: false });
        }
        return registryReference(candidate);
      },
      inspectGit: async (repoPath) => {
        const assignmentId = basename(dirname(repoPath));
        if (assignmentId.endsWith('dirty')) return { ...eligibleGit(), dirty: true };
        if (assignmentId.endsWith('untracked')) return { ...eligibleGit(), untracked: true };
        if (assignmentId.endsWith('branch')) return { ...eligibleGit(), branchOnly: true };
        if (assignmentId.endsWith('unpushed')) return { ...eligibleGit(), unpushed: true };
        return eligibleGit();
      },
      removeRegisteredWorktree,
      removeDirectory,
      protectedPaths: [],
    });

    expect(result.mode).toBe('dryRun');
    expect(result.deleted).toBe(0);
    expect(result.registryAvailable).toBe(false);
    expect(removeRegisteredWorktree).not.toHaveBeenCalled();
    expect(removeDirectory).not.toHaveBeenCalled();
    expect(new Map(result.entries.map((entry) => [entry.assignmentId, entry.reason])))
      .toEqual(new Map(cases));
    for (const assignmentId of metadata.keys()) {
      expect(await readdir(join(root, 'imcodes', 'deck_gc_brain', assignmentId))).toContain('repo');
    }
  });

  it('applies only the bounded eligible page, yields between entries, and is restart-idempotent', async () => {
    const root = await makeRoot();
    const assignments = [
      'supervision_assignment_apply-a',
      'supervision_assignment_apply-b',
      'supervision_assignment_apply-c',
    ];
    for (const assignmentId of assignments) await createCandidate(root, assignmentId);
    const yields: number[] = [];
    const removeRegisteredWorktree = vi.fn(async (_inspection, repoPath: string) => {
      await rm(repoPath, { recursive: true, force: false });
      return true;
    });
    const deps = {
      resolveRegistryReference: (metadata: SupervisionWorktreeMetadata) => registryReference(metadata),
      inspectGit: async () => eligibleGit(),
      removeRegisteredWorktree,
      removeDirectory: (path: string) => rm(path, { recursive: true, force: false }),
      pruneRegistrations: async () => [],
      yieldControl: async () => { yields.push(1); },
      protectedPaths: [],
    };
    const first = await runSupervisionWorktreeGc({
      projectName: 'cd', mode: 'apply', worktreesRoot: root, limit: 2,
    }, deps);
    expect(first).toMatchObject({ deleted: 2, scanned: 2, hasMore: true, lock: 'acquired' });
    expect(removeRegisteredWorktree).toHaveBeenCalledTimes(2);
    expect(yields.length).toBeGreaterThanOrEqual(2);
    expect(await readdir(join(root, 'imcodes', 'deck_gc_brain'))).toEqual(['supervision_assignment_apply-c']);

    const second = await runSupervisionWorktreeGc({
      projectName: 'cd', mode: 'apply', worktreesRoot: root, cursor: first.nextCursor, limit: 2,
    }, deps);
    expect(second).toMatchObject({ deleted: 1, scanned: 1, hasMore: false });
    await expect(readdir(join(root, 'imcodes', 'deck_gc_brain'))).rejects.toMatchObject({ code: 'ENOENT' });

    const replay = await runSupervisionWorktreeGc({ projectName: 'cd', mode: 'apply', worktreesRoot: root }, deps);
    expect(replay).toMatchObject({ deleted: 0, scanned: 0, hasMore: false });
  });

  it('refuses apply while another live run owns the concurrency lock', async () => {
    const root = await makeRoot();
    const created = await createCandidate(root, 'supervision_assignment_locked-run');
    await writeFile(join(root, '.supervision-worktree-gc.lock'), JSON.stringify({
      runId: 'live-run', pid: 4242, startedAt: 10_000,
    }));
    const removeRegisteredWorktree = vi.fn(async () => true);
    const result = await runSupervisionWorktreeGc({
      projectName: 'cd', mode: 'apply', worktreesRoot: root,
    }, {
      now: () => 10_001,
      isProcessAlive: () => true,
      resolveRegistryReference: (metadata) => registryReference(metadata),
      inspectGit: async () => eligibleGit(),
      removeRegisteredWorktree,
      protectedPaths: [],
    });
    expect(result).toMatchObject({ lock: 'busy', deleted: 0 });
    expect(result.entries[0]?.reason).toBe(SUPERVISION_WORKTREE_GC_REASONS.CONCURRENT_RUN);
    expect(removeRegisteredWorktree).not.toHaveBeenCalled();
    expect(await readdir(created.path)).toContain('repo');
  });

  it('recovers a crash after Git deregistration before starting the next bounded page', async () => {
    const root = await makeRoot();
    const created = await createCandidate(root, 'supervision_assignment_crash-recovery');
    const canonicalPath = await realpath(created.path);
    const canonicalRepoPath = await realpath(created.repoPath);
    await rm(created.repoPath, { recursive: true, force: false });
    await writeFile(join(root, '.supervision-worktree-gc-journal.json'), `${JSON.stringify({
      version: 1,
      runId: 'dead-run',
      state: 'git_removed',
      candidatePath: canonicalPath,
      repoPath: canonicalRepoPath,
      assignmentId: created.metadata.assignmentId,
      taskId: created.metadata.taskId,
      projectName: 'cd',
      metadataText: created.metadataText,
      updatedAt: 1,
    })}\n`);
    const result = await runSupervisionWorktreeGc({
      projectName: 'cd', mode: 'apply', worktreesRoot: root,
    }, {
      resolveRegistryReference: (metadata) => registryReference(metadata),
      protectedPaths: [],
      pruneRegistrations: async () => [],
    });
    expect(result.deleted).toBe(1);
    await expect(readdir(join(root, 'imcodes', 'deck_gc_brain'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(join(root, '.supervision-worktree-gc-journal.json'))).rejects.toThrow();
  });

  it('shares limit=1 atomically between successful recovery and the fresh candidate page', async () => {
    const root = await makeRoot();
    const recovery = await createCandidate(root, 'supervision_assignment_a-recovery');
    const fresh = await createCandidate(root, 'supervision_assignment_b-fresh');
    const recoveryPath = await realpath(recovery.path);
    const recoveryRepoPath = await realpath(recovery.repoPath);
    await rm(recovery.repoPath, { recursive: true, force: false });
    await writeFile(join(root, '.supervision-worktree-gc-journal.json'), `${JSON.stringify({
      version: 1,
      runId: 'budget-recovery',
      state: 'git_removed',
      candidatePath: recoveryPath,
      repoPath: recoveryRepoPath,
      assignmentId: recovery.metadata.assignmentId,
      taskId: recovery.metadata.taskId,
      projectName: 'cd',
      metadataText: recovery.metadataText,
      updatedAt: 1,
    })}\n`);
    const removeRegisteredWorktree = vi.fn(async (_inspection, repoPath: string) => {
      await rm(repoPath, { recursive: true, force: false });
      return true;
    });
    const removeDirectory = vi.fn((path: string) => rm(path, { recursive: true, force: false }));
    const onScanOperation = vi.fn();
    const deps = {
      resolveRegistryReference: (metadata: SupervisionWorktreeMetadata) => registryReference(metadata),
      inspectGit: async () => eligibleGit(),
      removeRegisteredWorktree,
      removeDirectory,
      pruneRegistrations: async () => [],
      onScanOperation,
      protectedPaths: [],
    };

    const recovered = await runSupervisionWorktreeGc({
      projectName: 'cd', mode: 'apply', worktreesRoot: root, limit: 1,
    }, deps);
    expect(recovered).toMatchObject({ deleted: 1, mutations: 1, scanned: 0, hasMore: true });
    expect(removeDirectory).toHaveBeenCalledTimes(1);
    expect(removeRegisteredWorktree).not.toHaveBeenCalled();
    expect(onScanOperation).not.toHaveBeenCalled();
    expect(await readdir(fresh.path)).toContain('repo');

    const nextPage = await runSupervisionWorktreeGc({
      projectName: 'cd', mode: 'apply', worktreesRoot: root, limit: 1,
    }, deps);
    expect(nextPage).toMatchObject({ deleted: 1, mutations: 1, scanned: 1 });
    expect(onScanOperation).toHaveBeenCalled();
    expect(removeRegisteredWorktree).toHaveBeenCalledTimes(1);
    expect(removeDirectory).toHaveBeenCalledTimes(2);
  });

  it('retains the journal and touches no fresh candidate when recovery fails', async () => {
    const root = await makeRoot();
    const recovery = await createCandidate(root, 'supervision_assignment_a-failed-recovery');
    const fresh = await createCandidate(root, 'supervision_assignment_b-untouched');
    const recoveryPath = await realpath(recovery.path);
    const recoveryRepoPath = await realpath(recovery.repoPath);
    await rm(recovery.repoPath, { recursive: true, force: false });
    const journalPath = join(root, '.supervision-worktree-gc-journal.json');
    await writeFile(journalPath, `${JSON.stringify({
      version: 1,
      runId: 'blocked-recovery',
      state: 'git_removed',
      candidatePath: recoveryPath,
      repoPath: recoveryRepoPath,
      assignmentId: recovery.metadata.assignmentId,
      taskId: recovery.metadata.taskId,
      projectName: 'cd',
      metadataText: recovery.metadataText,
      updatedAt: 1,
    })}\n`);
    const removeRegisteredWorktree = vi.fn(async () => true);
    const removeDirectory = vi.fn(async () => undefined);
    const result = await runSupervisionWorktreeGc({
      projectName: 'cd', mode: 'apply', worktreesRoot: root, limit: 1,
    }, {
      resolveRegistryReference: (metadata) => registryReference(metadata, {
        status: metadata.assignmentId === recovery.metadata.assignmentId ? 'implementing' : 'finalized',
      }),
      inspectGit: async () => eligibleGit(),
      removeRegisteredWorktree,
      removeDirectory,
      protectedPaths: [],
    });
    expect(result).toMatchObject({ deleted: 0, mutations: 0, scanned: 0 });
    expect(result.entries[0]?.reason).toBe(SUPERVISION_WORKTREE_GC_REASONS.RECOVERY_BLOCKED);
    expect(removeRegisteredWorktree).not.toHaveBeenCalled();
    expect(removeDirectory).not.toHaveBeenCalled();
    expect(JSON.parse(await readFile(journalPath, 'utf8'))).toMatchObject({ state: 'git_removed' });
    expect(await readdir(fresh.path)).toContain('repo');
  });

  it('fails the whole apply page closed when any registry lookup is unavailable', async () => {
    const root = await makeRoot();
    await createCandidate(root, 'supervision_assignment_a-eligible');
    await createCandidate(root, 'supervision_assignment_z-registry-down');
    const removeRegisteredWorktree = vi.fn(async () => true);
    const result = await runSupervisionWorktreeGc({
      projectName: 'cd', mode: 'apply', worktreesRoot: root, limit: 10,
    }, {
      resolveRegistryReference: (metadata) => metadata.assignmentId.endsWith('registry-down')
        ? { available: false }
        : registryReference(metadata),
      inspectGit: async () => eligibleGit(),
      removeRegisteredWorktree,
      protectedPaths: [],
    });
    expect(result.registryAvailable).toBe(false);
    expect(result.deleted).toBe(0);
    expect(removeRegisteredWorktree).not.toHaveBeenCalled();
    expect(result.entries.find((entry) => entry.assignmentId.endsWith('eligible')))
      .toMatchObject({ action: 'retain', reason: SUPERVISION_WORKTREE_GC_REASONS.REGISTRY_UNAVAILABLE });
  });

  it('rechecks registry activity immediately before Git removal', async () => {
    const root = await makeRoot();
    await createCandidate(root, 'supervision_assignment_reactivated');
    let lookups = 0;
    const removeRegisteredWorktree = vi.fn(async () => true);
    const result = await runSupervisionWorktreeGc({
      projectName: 'cd', mode: 'apply', worktreesRoot: root,
    }, {
      resolveRegistryReference: (metadata) => registryReference(metadata, {
        status: ++lookups === 1 ? 'finalized' : 'implementing',
      }),
      inspectGit: async () => eligibleGit(),
      removeRegisteredWorktree,
      protectedPaths: [],
    });
    expect(result.deleted).toBe(0);
    expect(result.entries[0]).toMatchObject({
      action: 'retain', reason: SUPERVISION_WORKTREE_GC_REASONS.ACTIVE_REFERENCE,
    });
    expect(removeRegisteredWorktree).not.toHaveBeenCalled();
  });

  it('reclaims a terminal owner while preserving another active assignment worktree independently', async () => {
    const root = await makeRoot();
    await createCandidate(root, 'supervision_assignment_terminal-with-auditor');
    const result = await runSupervisionWorktreeGc({ projectName: 'cd', worktreesRoot: root }, {
      resolveRegistryReference: (metadata) => {
        const reference = registryReference(metadata);
        reference.task!.assignments = [
          ...reference.task!.assignments,
          { assignmentId: 'supervision_assignment_live-auditor', status: 'auditing', leaseId: '' },
        ];
        return reference;
      },
      inspectGit: async () => eligibleGit(),
      protectedPaths: [],
    });
    expect(result.entries[0]).toMatchObject({ action: 'delete', reason: SUPERVISION_WORKTREE_GC_REASONS.ELIGIBLE });
  });

  it('retains a recently cancelled owner while an active successor can still receive its late completion', async () => {
    const root = await makeRoot();
    await createCandidate(root, 'supervision_assignment_cancelled-handoff');
    const now = Date.now();
    const result = await runSupervisionWorktreeGc({ projectName: 'cd', worktreesRoot: root }, {
      now: () => now,
      resolveRegistryReference: (metadata) => {
        const reference = registryReference(metadata, { status: 'cancelled', updatedAt: now });
        reference.task!.assignments.push({
          assignmentId: 'supervision_assignment_successor', status: 'implementing', leaseId: 'successor-lease',
        });
        return reference;
      },
      inspectGit: async () => eligibleGit(),
      protectedPaths: [],
    });
    expect(result.entries[0]).toMatchObject({
      action: 'retain', reason: SUPERVISION_WORKTREE_GC_REASONS.ACTIVE_REFERENCE,
    });
  });

  it.each(['terminal_task', 'grace_elapsed'])('reclaims a cancelled handoff after %s', async (condition) => {
    const root = await makeRoot();
    await createCandidate(root, 'supervision_assignment_cancelled-safe');
    const now = Date.now();
    const result = await runSupervisionWorktreeGc({ projectName: 'cd', worktreesRoot: root }, {
      now: () => now,
      handoffGraceMs: 60_000,
      resolveRegistryReference: (metadata) => {
        const reference = registryReference(metadata, {
          status: 'cancelled',
          taskStatus: condition === 'terminal_task' ? 'cancelled' : 'implementing',
          updatedAt: condition === 'grace_elapsed' ? now - 61_000 : now,
        });
        reference.task!.assignments.push({
          assignmentId: 'supervision_assignment_successor', status: 'implementing', leaseId: 'successor-lease',
        });
        return reference;
      },
      inspectGit: async () => eligibleGit(),
      protectedPaths: [],
    });
    expect(result.entries[0]).toMatchObject({ action: 'delete', reason: SUPERVISION_WORKTREE_GC_REASONS.ELIGIBLE });
  });

  it('uses exact session workspaces, not persistent idle/running names, while lifecycle guards active work', async () => {
    const root = await makeRoot();
    const ids = {
      finalized: 'supervision_assignment_idle-finalized',
      cancelled: 'supervision_assignment_idle-cancelled',
      auditor: 'supervision_assignment_idle-auditor',
      integration: 'supervision_assignment_idle-integration',
      leased: 'supervision_assignment_idle-leased',
      nonterminal: 'supervision_assignment_idle-active',
      handoff: 'supervision_assignment_idle-handoff',
      cwd: 'supervision_assignment_idle-cwd',
    } as const;
    const created = new Map<string, Awaited<ReturnType<typeof createCandidate>>>();
    for (const assignmentId of Object.values(ids)) {
      created.set(assignmentId, await createCandidate(root, assignmentId, { sessionName: 'deck_gc_idle' }));
    }
    const currentWorkspace = created.get(ids.cwd)!;
    const sessionsJsonFixture = [
      { name: 'deck_gc_idle', state: 'idle', projectDir: currentWorkspace.repoPath },
      { name: 'deck_gc_running', state: 'running', projectDir: join(root, 'running-base') },
      { name: 'deck_gc_error', state: 'error', projectDir: join(root, 'error-base') },
    ];
    const now = Date.now();
    const result = await runSupervisionWorktreeGc({ projectName: 'cd', worktreesRoot: root }, {
      now: () => now,
      handoffGraceMs: 60_000,
      resolveRegistryReference: (metadata) => {
        const assignmentId = metadata.assignmentId;
        const input = assignmentId === ids.cancelled
          ? { status: 'cancelled', taskStatus: 'implementing', updatedAt: now - 61_000 }
          : assignmentId === ids.leased
            ? { status: 'finalized', leaseId: 'live-lease' }
            : assignmentId === ids.nonterminal
              ? { status: 'implementing', taskStatus: 'implementing' }
              : assignmentId === ids.handoff
                ? { status: 'cancelled', taskStatus: 'implementing', updatedAt: now }
                : { status: 'finalized' };
        const reference = registryReference(metadata, input);
        if (assignmentId === ids.auditor) reference.assignment!.role = 'auditor';
        if (assignmentId === ids.integration) reference.assignment!.role = 'integration_owner';
        if (assignmentId === ids.cancelled || assignmentId === ids.handoff) {
          reference.task!.assignments.push({
            assignmentId: `${assignmentId}-successor`, status: 'implementing', leaseId: 'successor-lease',
          });
        }
        return reference;
      },
      inspectGit: async () => eligibleGit(),
      protectedPaths: sessionsJsonFixture.map((session) => session.projectDir),
    });
    const byId = new Map(result.entries.map((entry) => [entry.assignmentId, entry]));
    for (const assignmentId of [ids.finalized, ids.cancelled, ids.auditor, ids.integration]) {
      expect(byId.get(assignmentId)).toMatchObject({
        action: 'delete', reason: SUPERVISION_WORKTREE_GC_REASONS.ELIGIBLE,
      });
    }
    expect(byId.get(ids.leased)).toMatchObject({
      action: 'retain', reason: SUPERVISION_WORKTREE_GC_REASONS.ACTIVE_LEASE,
    });
    expect(byId.get(ids.nonterminal)).toMatchObject({
      action: 'retain', reason: SUPERVISION_WORKTREE_GC_REASONS.ACTIVE_REFERENCE,
    });
    expect(byId.get(ids.handoff)).toMatchObject({
      action: 'retain', reason: SUPERVISION_WORKTREE_GC_REASONS.ACTIVE_REFERENCE,
    });
    expect(byId.get(ids.cwd)).toMatchObject({
      action: 'retain', reason: SUPERVISION_WORKTREE_GC_REASONS.PROTECTED_PATH,
    });
  });

  it.each([
    ['implementer', 'finalized'],
    ['auditor', 'finalized'],
    ['integration_owner', 'finalized'],
    ['implementer', 'cancelled'],
    ['integration_owner', 'recovered'],
  ])('reclaims terminal %s assignments in %s without role-local PASS evidence', async (role, status) => {
    const root = await makeRoot();
    await createCandidate(root, 'supervision_assignment_terminal-role');
    const result = await runSupervisionWorktreeGc({ projectName: 'cd', worktreesRoot: root }, {
      resolveRegistryReference: (metadata) => {
        const reference = registryReference(metadata, { status, completeAuthority: false });
        reference.assignment!.role = role;
        reference.task!.assignments[0] = { ...reference.assignment! };
        return reference;
      },
      inspectGit: async () => eligibleGit(),
      protectedPaths: [],
    });
    expect(result.entries[0]).toMatchObject({ action: 'delete', reason: SUPERVISION_WORKTREE_GC_REASONS.ELIGIBLE });
  });

  it('keeps a recovery journal when Git removal reports a partial/unknown failure', async () => {
    const root = await makeRoot();
    await createCandidate(root, 'supervision_assignment_partial-remove');
    let inspections = 0;
    const result = await runSupervisionWorktreeGc({
      projectName: 'cd', mode: 'apply', worktreesRoot: root,
    }, {
      resolveRegistryReference: (metadata) => registryReference(metadata),
      inspectGit: async () => ++inspections <= 2 ? eligibleGit() : { ok: false },
      removeRegisteredWorktree: async () => false,
      protectedPaths: [],
    });
    expect(result.entries[0]).toMatchObject({
      action: 'retain', reason: SUPERVISION_WORKTREE_GC_REASONS.RECOVERY_BLOCKED,
    });
    expect(JSON.parse(await readFile(join(root, '.supervision-worktree-gc-journal.json'), 'utf8')))
      .toMatchObject({ state: 'planned', projectName: 'cd' });
  });

  it('refuses crash recovery when a quarantined assignment becomes active', async () => {
    const root = await makeRoot();
    const created = await createCandidate(root, 'supervision_assignment_quarantine-active');
    const canonicalPath = await realpath(created.path);
    const canonicalRepoPath = await realpath(created.repoPath);
    await rm(created.repoPath, { recursive: true, force: false });
    const quarantinePath = `${canonicalPath}.gc-dead-run`;
    await rename(canonicalPath, quarantinePath);
    await writeFile(join(root, '.supervision-worktree-gc-journal.json'), `${JSON.stringify({
      version: 1,
      runId: 'dead-run',
      state: 'quarantined',
      candidatePath: canonicalPath,
      repoPath: canonicalRepoPath,
      assignmentId: created.metadata.assignmentId,
      taskId: created.metadata.taskId,
      projectName: 'cd',
      metadataText: created.metadataText,
      quarantinePath,
      updatedAt: 1,
    })}\n`);
    const removeDirectory = vi.fn(async () => undefined);
    const result = await runSupervisionWorktreeGc({ projectName: 'cd', mode: 'apply', worktreesRoot: root }, {
      resolveRegistryReference: (metadata) => registryReference(metadata, { status: 'implementing' }),
      removeDirectory,
      protectedPaths: [],
    });
    expect(result.entries[0]?.reason).toBe(SUPERVISION_WORKTREE_GC_REASONS.RECOVERY_BLOCKED);
    expect(removeDirectory).not.toHaveBeenCalled();
    expect(await readdir(quarantinePath)).toContain('metadata.json');
  });

  it('rediscovers and reclaims an age-gated quarantine left after a failed directory removal', async () => {
    const root = await makeRoot();
    const created = await createCandidate(root, 'asg_quarantine1');
    await rm(created.repoPath, { recursive: true, force: false });
    const quarantinePath = `${created.path}.gc-stale-run`;
    await rename(created.path, quarantinePath);
    await utimes(quarantinePath, new Date(1), new Date(1));
    const now = Date.now();
    const deps = {
      now: () => now,
      quarantineGraceMs: 60_000,
      resolveRegistryReference: (metadata: SupervisionWorktreeMetadata) => registryReference(metadata),
      resolveRegistryReferenceByAssignment: () => registryReference(created.metadata),
      protectedPaths: [],
      removeDirectory: (path: string) => rm(path, { recursive: true, force: false }),
    };
    const dry = await runSupervisionWorktreeGc({ projectName: 'cd', worktreesRoot: root }, deps);
    expect(dry.entries[0]).toMatchObject({
      assignmentId: 'asg_quarantine1', action: 'delete', reason: SUPERVISION_WORKTREE_GC_REASONS.ELIGIBLE,
    });
    const applied = await runSupervisionWorktreeGc({ projectName: 'cd', mode: 'apply', worktreesRoot: root }, deps);
    expect(applied.deleted).toBe(1);
    await expect(realpath(quarantinePath)).rejects.toThrow();
  });

  it('hard-bounds a crowded assignment root before registry or Git work', async () => {
    const root = await makeRoot('supervision-worktree-gc-crowded-');
    for (let index = 0; index < SUPERVISION_WORKTREE_GC_MAX_ASSIGNMENTS + 40; index += 1) {
      await createCandidate(root, `supervision_assignment_bulk-${String(index).padStart(4, '0')}`);
    }
    const operations = { project: 0, session: 0, assignment: 0, registry: 0, git: 0 };
    const result = await runSupervisionWorktreeGc({
      projectName: 'cd', worktreesRoot: root, limit: 100,
    }, {
      resolveRegistryReference: (metadata) => registryReference(metadata),
      inspectGit: async () => eligibleGit(),
      protectedPaths: [],
      onScanOperation: (operation) => { operations[operation] += 1; },
    });
    expect(result).toMatchObject({ scanned: 100, hasMore: true });
    expect(operations.assignment).toBe(SUPERVISION_WORKTREE_GC_MAX_ASSIGNMENTS);
    expect(operations.registry).toBe(100);
    expect(operations.git).toBe(100);
  });

  it('bounds invalid directory entries instead of scanning past the assignment ceiling', async () => {
    const root = await makeRoot('supervision-worktree-gc-invalid-crowd-');
    const sessionPath = join(root, 'imcodes', 'deck_gc_brain');
    await mkdir(sessionPath, { recursive: true });
    await Promise.all(Array.from({ length: SUPERVISION_WORKTREE_GC_MAX_ASSIGNMENTS + 40 }, (_, index) =>
      writeFile(join(sessionPath, `foreign_${String(index).padStart(4, '0')}`), 'x')));
    const operations = { project: 0, session: 0, assignment: 0, registry: 0, git: 0 };
    const result = await runSupervisionWorktreeGc({ projectName: 'cd', worktreesRoot: root }, {
      resolveRegistryReference: (metadata) => registryReference(metadata),
      protectedPaths: [],
      onScanOperation: (operation) => { operations[operation] += 1; },
    });
    expect(result).toMatchObject({ scanned: 0, hasMore: true });
    expect(operations.assignment).toBe(SUPERVISION_WORKTREE_GC_MAX_ASSIGNMENTS);
    expect(operations.registry).toBe(0);
    expect(operations.git).toBe(0);
  });

  it('uses real Git status, registration, and remote reachability evidence', async () => {
    const root = await makeRoot('supervision-worktree-gc-real-git-');
    const origin = join(root, 'origin.git');
    const seed = join(root, 'seed');
    const worktree = join(root, 'worktree');
    await execFileAsync('git', ['init', '--bare', origin]);
    await execFileAsync('git', ['clone', origin, seed]);
    await execFileAsync('git', ['config', 'user.email', 'gc@example.test'], { cwd: seed });
    await execFileAsync('git', ['config', 'user.name', 'GC Test'], { cwd: seed });
    await writeFile(join(seed, 'tracked.txt'), 'base\n');
    await execFileAsync('git', ['add', 'tracked.txt'], { cwd: seed });
    await execFileAsync('git', ['commit', '-m', 'base'], { cwd: seed });
    await execFileAsync('git', ['push', '-u', 'origin', 'HEAD'], { cwd: seed });
    await execFileAsync('git', ['worktree', 'add', '--detach', worktree, 'HEAD'], { cwd: seed });

    expect(await inspectSupervisionGitWorktree(worktree)).toMatchObject({
      ok: true, registered: true, dirty: false, untracked: false, unpushed: false,
    });
    await writeFile(join(worktree, 'untracked.txt'), 'owner bytes\n');
    expect(await inspectSupervisionGitWorktree(worktree)).toMatchObject({ ok: true, untracked: true });
    await rm(join(worktree, 'untracked.txt'));
    await execFileAsync('git', ['config', 'user.email', 'gc@example.test'], { cwd: worktree });
    await execFileAsync('git', ['config', 'user.name', 'GC Test'], { cwd: worktree });
    await writeFile(join(worktree, 'tracked.txt'), 'local-only\n');
    await execFileAsync('git', ['add', 'tracked.txt'], { cwd: worktree });
    await execFileAsync('git', ['commit', '-m', 'local-only'], { cwd: worktree });
    expect(await inspectSupervisionGitWorktree(worktree)).toMatchObject({ ok: true, unpushed: true });
  });

  it('backs up an unpushed commit plus dirty and untracked bytes before reclaiming a cancelled real worktree', async () => {
    const root = await makeRoot('supervision-worktree-gc-real-reclaim-');
    const gitRoot = await makeRoot('supervision-worktree-gc-real-source-');
    const backupsRoot = await makeRoot('supervision-worktree-gc-backups-');
    const origin = join(gitRoot, 'origin.git');
    const seed = join(gitRoot, 'seed');
    await execFileAsync('git', ['init', '--bare', origin]);
    await execFileAsync('git', ['clone', origin, seed]);
    await execFileAsync('git', ['config', 'user.email', 'gc@example.test'], { cwd: seed });
    await execFileAsync('git', ['config', 'user.name', 'GC Test'], { cwd: seed });
    await writeFile(join(seed, 'tracked.txt'), 'base\n');
    await execFileAsync('git', ['add', 'tracked.txt'], { cwd: seed });
    await execFileAsync('git', ['commit', '-m', 'base'], { cwd: seed });
    await execFileAsync('git', ['push', '-u', 'origin', 'HEAD'], { cwd: seed });

    const assignmentId = 'asg_reclaim1';
    const candidatePath = join(root, 'imcodes', 'deck_gc_brain', assignmentId);
    const repoPath = join(candidatePath, 'repo');
    await mkdir(candidatePath, { recursive: true });
    await execFileAsync('git', ['worktree', 'add', '--detach', repoPath, 'HEAD'], { cwd: seed });
    await execFileAsync('git', ['config', 'user.email', 'gc@example.test'], { cwd: repoPath });
    await execFileAsync('git', ['config', 'user.name', 'GC Test'], { cwd: repoPath });
    await writeFile(join(repoPath, 'tracked.txt'), 'local commit\n');
    await execFileAsync('git', ['add', 'tracked.txt'], { cwd: repoPath });
    await execFileAsync('git', ['commit', '-m', 'local-only'], { cwd: repoPath });
    const localHead = (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: repoPath })).stdout.trim();
    await writeFile(join(repoPath, 'tracked.txt'), 'dirty after commit\n');
    await writeFile(join(repoPath, 'new.txt'), 'untracked bytes\n');
    const metadata: SupervisionWorktreeMetadata = {
      taskId: 'task_real_reclaim', assignmentId, sessionName: 'deck_gc_brain',
      baseRevision: 'a'.repeat(40), repoPath, createdAt: '2026-08-30T00:00:00Z',
    };
    await writeFile(join(candidatePath, 'metadata.json'), `${JSON.stringify(metadata)}\n`);

    const result = await runSupervisionWorktreeGc({
      projectName: 'cd', mode: 'apply', worktreesRoot: root,
    }, {
      resolveRegistryReference: (candidate) => registryReference(candidate, {
        status: 'cancelled', completeAuthority: false,
      }),
      protectedPaths: [], preserveTerminalChanges: true, backupsRoot,
      removeDirectory: (path) => rm(path, { recursive: true, force: false }),
    });

    expect(result).toMatchObject({ deleted: 1, mutations: 1 });
    await expect(realpath(candidatePath)).rejects.toThrow();
    const backupRef = (await execFileAsync('git', [
      'for-each-ref', '--format=%(objectname)', `refs/backup/worktrees/${assignmentId}-*`,
    ], { cwd: seed })).stdout.trim();
    expect(backupRef).toBe(localHead);
    const backupDir = join(backupsRoot, 'cd', 'deck_gc_brain');
    const patchName = (await readdir(backupDir)).find((name) => name.endsWith('.patch'));
    expect(patchName).toBeTruthy();
    const patch = await readFile(join(backupDir, patchName!), 'utf8');
    expect(patch).toContain('dirty after commit');
    expect(patch).toContain('new.txt');
    expect(patch).toContain('untracked bytes');
  });

  it('directly reclaims a dirty merged worktree without creating a backup', async () => {
    const root = await makeRoot('supervision-worktree-gc-merged-');
    const backupsRoot = await makeRoot('supervision-worktree-gc-merged-backups-');
    const created = await createCandidate(root, 'asg_merged1');
    await execFileAsync('git', ['init'], { cwd: created.repoPath });
    await execFileAsync('git', ['config', 'user.email', 'gc@example.test'], { cwd: created.repoPath });
    await execFileAsync('git', ['config', 'user.name', 'GC Test'], { cwd: created.repoPath });
    await writeFile(join(created.repoPath, 'tracked.txt'), 'merged bytes\n');
    await execFileAsync('git', ['add', 'tracked.txt'], { cwd: created.repoPath });
    await execFileAsync('git', ['commit', '-m', 'merged'], { cwd: created.repoPath });
    await writeFile(join(created.repoPath, 'tracked.txt'), 'irrelevant local dirt\n');
    await writeFile(join(created.repoPath, 'untracked.txt'), 'also irrelevant\n');
    const removeRegisteredWorktree = vi.fn(async (_inspection, repoPath: string) => {
      await rm(repoPath, { recursive: true, force: false });
      return true;
    });
    const result = await runSupervisionWorktreeGc({
      projectName: 'cd', mode: 'apply', worktreesRoot: root,
    }, {
      resolveRegistryReference: (metadata) => registryReference(metadata),
      protectedPaths: [], preserveTerminalChanges: true, backupsRoot,
      removeRegisteredWorktree,
      removeDirectory: (path) => rm(path, { recursive: true, force: false }),
    });
    expect(result).toMatchObject({ deleted: 1, mutations: 1 });
    expect(removeRegisteredWorktree).toHaveBeenCalledOnce();
    expect(await readdir(backupsRoot)).toEqual([]);
  });

  it('reclaims an old unregistered orphan but never a path containing a live session cwd', async () => {
    const root = await makeRoot('supervision-worktree-gc-orphans-');
    const removable = await createCandidate(root, 'asg_orphan1');
    const live = await createCandidate(root, 'asg_orphan2');
    const liveCwd = join(live.repoPath, 'active-session-cwd');
    await mkdir(liveCwd);
    const removeRegisteredWorktree = vi.fn(async (_inspection, repoPath: string) => {
      await rm(repoPath, { recursive: true, force: false });
      return true;
    });
    const result = await runSupervisionWorktreeGc({
      projectName: 'cd', mode: 'apply', worktreesRoot: root, limit: 10,
    }, {
      now: () => Date.parse('2026-09-20T00:00:00Z'),
      resolveRegistryReference: () => ({ available: true }),
      inspectGit: async () => ({ ...eligibleGit(), registered: false }),
      removeRegisteredWorktree,
      removeDirectory: (path) => rm(path, { recursive: true, force: false }),
      protectedPaths: [liveCwd],
      preserveTerminalChanges: true, reclaimOrphans: true,
    });
    expect(result.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ assignmentId: removable.metadata.assignmentId, action: 'delete' }),
      expect.objectContaining({
        assignmentId: live.metadata.assignmentId,
        action: 'retain', reason: SUPERVISION_WORKTREE_GC_REASONS.PROTECTED_PATH,
      }),
    ]));
    await expect(realpath(removable.path)).rejects.toThrow();
    await expect(realpath(live.path)).resolves.toBeTruthy();
  });

  it('falls back to backup for uncertain merge authority and fails closed when the patch exceeds its cap', async () => {
    const root = await makeRoot('supervision-worktree-gc-backup-cap-');
    const created = await createCandidate(root, 'asg_backupcap');
    await execFileAsync('git', ['init'], { cwd: created.repoPath });
    await execFileAsync('git', ['config', 'user.email', 'gc@example.test'], { cwd: created.repoPath });
    await execFileAsync('git', ['config', 'user.name', 'GC Test'], { cwd: created.repoPath });
    await writeFile(join(created.repoPath, 'large.txt'), 'base\n');
    await execFileAsync('git', ['add', 'large.txt'], { cwd: created.repoPath });
    await execFileAsync('git', ['commit', '-m', 'base'], { cwd: created.repoPath });
    await writeFile(join(created.repoPath, 'large.txt'), 'x'.repeat(4096));
    const removeRegisteredWorktree = vi.fn(async () => true);
    const result = await runSupervisionWorktreeGc({
      projectName: 'cd', mode: 'apply', worktreesRoot: root,
    }, {
      resolveRegistryReference: (metadata) => registryReference(metadata, {
        status: 'finalized', completeAuthority: false,
      }),
      removeRegisteredWorktree,
      protectedPaths: [], preserveTerminalChanges: true, maxBackupPatchBytes: 1024,
    });
    expect(result.entries[0]).toMatchObject({
      action: 'retain', reason: SUPERVISION_WORKTREE_GC_REASONS.BACKUP_FAILED,
    });
    expect(removeRegisteredWorktree).not.toHaveBeenCalled();
    await expect(realpath(created.path)).resolves.toBeTruthy();
  });

  it('sweeps an old registered /tmp integration worktree through the same backup-safe orphan path', async () => {
    const root = await makeRoot('supervision-worktree-gc-external-root-');
    const source = await makeRoot('supervision-worktree-gc-external-source-');
    const external = await makeRoot('imcodes-integration-stale-');
    await rm(external, { recursive: true, force: false });
    await execFileAsync('git', ['init'], { cwd: source });
    await execFileAsync('git', ['config', 'user.email', 'gc@example.test'], { cwd: source });
    await execFileAsync('git', ['config', 'user.name', 'GC Test'], { cwd: source });
    await writeFile(join(source, 'tracked.txt'), 'base\n');
    await execFileAsync('git', ['add', 'tracked.txt'], { cwd: source });
    await execFileAsync('git', ['commit', '-m', 'base'], { cwd: source });
    await execFileAsync('git', ['worktree', 'add', '--detach', external, 'HEAD'], { cwd: source });
    await writeFile(join(external, 'local.txt'), 'preserve me\n');

    const result = await runSupervisionWorktreeGc({
      projectName: 'cd', mode: 'apply', worktreesRoot: root,
    }, {
      now: () => Date.now() + 2 * 60_000,
      resolveRegistryReference: () => ({ available: true }),
      resolveRegistryReferenceByAssignment: () => ({ available: true }),
      protectedPaths: [], preserveTerminalChanges: true, reclaimOrphans: true,
      orphanGraceMs: 60_000,
      backupsRoot: await makeRoot('supervision-worktree-gc-external-backups-'),
      listExternalOrphanWorktrees: () => [external],
      removeDirectory: (path) => rm(path, { recursive: true, force: false }),
    });
    expect(result.entries).toEqual([
      expect.objectContaining({ action: 'delete', detail: 'orphan_backup_required' }),
    ]);
    await expect(realpath(external)).rejects.toThrow();
    const registrations = (await execFileAsync('git', ['worktree', 'list', '--porcelain'], { cwd: source })).stdout;
    expect(registrations).not.toContain(external);
  });

  it('uses shared patchIndex for rebased worktrees across 50+ branches, ignores pair/* cherry targets, and bounds concurrency <= 2', async () => {
    const repo = await makeRoot('supervision-worktree-gc-rebased-50-');
    const git = (args: readonly string[], cwd = repo) => execFileSync('git', [...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();

    git(['init', '-q', '-b', 'dev']);
    git(['config', 'user.email', 'gc@example.test']);
    git(['config', 'user.name', 'GC Test']);
    await writeFile(join(repo, 'seed.txt'), 'root\n');
    git(['add', 'seed.txt']);
    git(['commit', '-q', '-m', 'root']);
    const rootCommit = git(['rev-parse', 'HEAD']);

    // Create a diverged base commit (simulating an old baseRevision no longer in rebased HEAD's ancestry)
    git(['checkout', '-q', '-b', 'old-side', rootCommit]);
    await writeFile(join(repo, 'side.txt'), 'side\n');
    git(['add', 'side.txt']);
    git(['commit', '-q', '-m', 'diverged base']);
    const oldBase = git(['rev-parse', 'HEAD']);

    git(['checkout', '-q', 'dev']);
    await writeFile(join(repo, 'dev.txt'), 'moved dev\n');
    git(['add', 'dev.txt']);
    git(['commit', '-q', '-m', 'dev moved ahead']);
    const devTip = git(['rev-parse', 'HEAD']);

    // Populate 55 integration branches + 20 ephemeral pair/* branches via fast-import.
    const stream: string[] = [];
    for (let i = 1; i <= 55; i += 1) {
      const msg = `branch-${i}`;
      stream.push(`commit refs/heads/feat/b-${String(i).padStart(2, '0')}`, `committer t <t@t> ${1_700_000_000 + i} +0000`, `data ${msg.length}`, msg, `from ${devTip}`, '');
    }
    for (let i = 1; i <= 20; i += 1) {
      const msg = `pair-branch-${i}`;
      stream.push(`commit refs/heads/pair/tsk_${i}`, `committer t <t@t> ${1_700_001_000 + i} +0000`, `data ${msg.length}`, msg, `from ${devTip}`, '');
    }
    execFileSync('git', ['fast-import', '--quiet'], { cwd: repo, input: `${stream.join('\n')}\n` });

    // Create 20 detached worktrees whose HEAD is based on devTip (so oldBase is NOT an ancestor of HEAD!).
    const worktrees: Array<{ path: string; commit: string }> = [];
    for (let i = 0; i < 20; i += 1) {
      const wtPath = join(repo, '.wt', `wt-${i}`);
      git(['worktree', 'add', '--detach', '-q', wtPath, devTip]);
      await writeFile(join(wtPath, `work-${i}.txt`), `unique-work-${i}\n`);
      git(['add', `work-${i}.txt`], wtPath);
      git(['commit', '-q', '-m', `feat: worktree ${i}`], wtPath);
      const wtHead = git(['rev-parse', 'HEAD'], wtPath);
      worktrees.push({ path: wtPath, commit: wtHead });
    }

    // Cherry-pick worktree 0 onto real branch feat/b-30, and worktree 1 ONLY onto ephemeral refs/heads/pair/tsk_1.
    git(['checkout', '-q', 'feat/b-30']);
    git(['cherry-pick', worktrees[0]!.commit]);
    git(['checkout', '-q', 'pair/tsk_1']);
    git(['cherry-pick', worktrees[1]!.commit]);
    git(['checkout', '-q', 'dev']);

    // Prove oldBase is indeed not an ancestor of rebased worktree HEAD.
    await expect(execFileAsync('git', ['merge-base', '--is-ancestor', oldBase, worktrees[2]!.commit], { cwd: repo })).rejects.toThrow();

    let inFlightCherry = 0;
    let maxConcurrentCherry = 0;
    let cherryCalls = 0;
    let inFlightPatchId = 0;
    let maxConcurrentPatchId = 0;
    const cherryArgs: string[][] = [];

    setTaskPairGitObserverForTests((event) => {
      if (event.subcommand === 'cherry') {
        if (event.phase === 'start') {
          cherryCalls += 1;
          inFlightCherry += 1;
          maxConcurrentCherry = Math.max(maxConcurrentCherry, inFlightCherry);
          cherryArgs.push([...event.args]);
        } else {
          inFlightCherry -= 1;
        }
      } else if (event.subcommand === 'patch-id') {
        if (event.phase === 'start') {
          inFlightPatchId += 1;
          maxConcurrentPatchId = Math.max(maxConcurrentPatchId, inFlightPatchId);
        } else {
          inFlightPatchId -= 1;
        }
      }
    });

    resetTaskPairCommitCacheForTests();
    const cache = createTaskPairBranchPatchCache();
    for (const wt of worktrees) {
      cache.registerWorktreeBase(wt.path, oldBase);
    }

    const results = await Promise.all(
      worktrees.map((wt) => listTaskPairCommitsNotInAnyBranch(wt.path, oldBase, { cache })),
    );

    // Worktree 0 (cherry-picked to feat/b-30) is integrated ([]).
    expect(results[0]).toEqual([]);
    // Worktree 1 (cherry-picked ONLY to ephemeral pair/tsk_1) must remain protected ([commit])!
    expect(results[1]).toEqual([worktrees[1]!.commit]);
    // Worktrees 2..19 remain protected ([commit]).
    for (let i = 2; i < 20; i += 1) {
      expect(results[i]).toEqual([worktrees[i]!.commit]);
    }

    // No brute-force O(W * B) cherry storm and zero git cherry calls against refs/heads/pair/*.
    expect(cherryCalls).toBeLessThanOrEqual(3);
    expect(maxConcurrentCherry).toBeLessThanOrEqual(2);
    expect(maxConcurrentPatchId).toBeLessThanOrEqual(2);
    expect(cherryArgs.some((args) => args.some((a) => a.startsWith('refs/heads/pair/')))).toBe(false);
  });

  it('caps global git cherry concurrency at <= 2 even across parallel small-branch worktree scans', async () => {
    const repo = await makeRoot('supervision-worktree-gc-cherry-cap-');
    const git = (args: readonly string[], cwd = repo) => execFileSync('git', [...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();

    git(['init', '-q', '-b', 'dev']);
    git(['config', 'user.email', 'gc@example.test']);
    git(['config', 'user.name', 'GC Test']);
    await writeFile(join(repo, 'seed.txt'), 'seed\n');
    git(['add', 'seed.txt']);
    git(['commit', '-q', '-m', 'seed']);
    const base = git(['rev-parse', 'HEAD']);

    // 5 branches with distinct tips (<= 8 -> enters checkRefsWithCherry directly across multiple tips)
    const stream: string[] = [];
    for (let i = 1; i <= 5; i += 1) {
      const msg = `small-tip-${i}`;
      stream.push(`commit refs/heads/feat/small-${i}`, `committer t <t@t> ${1_700_000_000 + i} +0000`, `data ${msg.length}`, msg, `from ${base}`, '');
    }
    execFileSync('git', ['fast-import', '--quiet'], { cwd: repo, input: `${stream.join('\n')}\n` });

    const worktrees: string[] = [];
    for (let i = 0; i < 10; i += 1) {
      const wt = join(repo, '.wt', `w-${i}`);
      git(['worktree', 'add', '--detach', '-q', wt, base]);
      await writeFile(join(wt, `f-${i}.txt`), `content-${i}\n`);
      git(['add', `f-${i}.txt`], wt);
      git(['commit', '-q', '-m', `work-${i}`], wt);
      worktrees.push(wt);
    }

    let inFlightCherry = 0;
    let maxConcurrentCherry = 0;
    let totalCherry = 0;
    setTaskPairGitObserverForTests((event) => {
      if (event.subcommand === 'cherry') {
        if (event.phase === 'start') {
          totalCherry += 1;
          inFlightCherry += 1;
          maxConcurrentCherry = Math.max(maxConcurrentCherry, inFlightCherry);
        } else {
          inFlightCherry -= 1;
        }
      }
    });

    resetTaskPairCommitCacheForTests();
    const counts = await Promise.all(
      worktrees.map((wt) => countTaskPairCommitsNotInAnyBranch(wt, base)),
    );
    expect(counts).toEqual(Array(10).fill(1));
    expect(totalCherry).toBe(60);
    expect(maxConcurrentCherry).toBeLessThanOrEqual(2);
  });

  it('reuses cached worktree check across repeated sweeps and invalidates immediately on HEAD or branch tip changes', async () => {
    const repo = await makeRoot('supervision-worktree-gc-cache-invalidation-');
    const git = (args: readonly string[], cwd = repo) => execFileSync('git', [...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();

    git(['init', '-q', '-b', 'dev']);
    git(['config', 'user.email', 'gc@example.test']);
    git(['config', 'user.name', 'GC Test']);
    await writeFile(join(repo, 'seed.txt'), 'seed\n');
    git(['add', 'seed.txt']);
    git(['commit', '-q', '-m', 'seed']);
    const base = git(['rev-parse', 'HEAD']);

    // Add 12 branches with distinct tips so patchIndex path (> 8 unique tips) is exercised.
    const stream: string[] = [];
    for (let i = 1; i <= 12; i += 1) {
      const msg = `cache-tip-${i}`;
      stream.push(`commit refs/heads/feat/c-${i}`, `committer t <t@t> ${1_700_000_000 + i} +0000`, `data ${msg.length}`, msg, `from ${base}`, '');
    }
    execFileSync('git', ['fast-import', '--quiet'], { cwd: repo, input: `${stream.join('\n')}\n` });

    const wt = join(repo, '.wt', 'cache-wt');
    git(['worktree', 'add', '--detach', '-q', wt, base]);
    await writeFile(join(wt, 'a.txt'), 'alpha\n');
    git(['add', 'a.txt'], wt);
    git(['commit', '-q', '-m', 'feat: alpha'], wt);
    const c1 = git(['rev-parse', 'HEAD'], wt);

    let counts = { cherry: 0, revList: 0, patchId: 0, contains: 0 };
    const resetCounts = () => { counts = { cherry: 0, revList: 0, patchId: 0, contains: 0 }; };
    setTaskPairGitObserverForTests((event) => {
      if (event.phase !== 'start') return;
      if (event.subcommand === 'cherry') counts.cherry += 1;
      else if (event.subcommand === 'rev-list') counts.revList += 1;
      else if (event.subcommand === 'patch-id') counts.patchId += 1;
      else if (event.subcommand === 'for-each-ref' && event.args.includes('--contains')) counts.contains += 1;
    });

    resetTaskPairCommitCacheForTests();
    // Sweep 1 (uncached): computes and caches [c1].
    expect(await listTaskPairCommitsNotInAnyBranch(wt, base)).toEqual([c1]);
    expect(counts.revList).toBeGreaterThan(0);

    // Sweep 2 (no cache arg passed, unchanged HEAD & branch tips): zero heavy git calls.
    resetCounts();
    expect(await listTaskPairCommitsNotInAnyBranch(wt, base)).toEqual([c1]);
    expect(counts).toEqual({ cherry: 0, revList: 0, patchId: 0, contains: 0 });

    // Mutation 1: new local commit in worktree invalidates cache immediately.
    await writeFile(join(wt, 'b.txt'), 'beta\n');
    git(['add', 'b.txt'], wt);
    git(['commit', '-q', '-m', 'feat: beta'], wt);
    const c2 = git(['rev-parse', 'HEAD'], wt);
    resetCounts();
    expect(await listTaskPairCommitsNotInAnyBranch(wt, base)).toEqual([c1, c2]);
    expect(counts.revList).toBeGreaterThan(0);

    // Mutation 2: cherry-pick both commits onto dev moves branch tip -> invalidates cache immediately and marks integrated.
    git(['cherry-pick', c1, c2]);
    resetCounts();
    expect(await listTaskPairCommitsNotInAnyBranch(wt, base)).toEqual([]);
    expect(counts.revList).toBeGreaterThan(0);
  });

  it('gracefully returns undefined without throwing on missing, non-git, unborn, or invalid-base worktrees', async () => {
    const missing = join(await makeRoot('supervision-worktree-gc-missing-'), 'absent');
    expect(await listTaskPairCommitsNotInAnyBranch(missing, 'a'.repeat(40))).toBeUndefined();

    const nonGit = await makeRoot('supervision-worktree-gc-nongit-');
    expect(await listTaskPairCommitsNotInAnyBranch(nonGit, 'a'.repeat(40))).toBeUndefined();

    const unborn = await makeRoot('supervision-worktree-gc-unborn-');
    execFileSync('git', ['init', '-q', '-b', 'dev'], { cwd: unborn });
    expect(await listTaskPairCommitsNotInAnyBranch(unborn, 'a'.repeat(40))).toBeUndefined();

    await writeFile(join(unborn, 'x.txt'), 'x\n');
    execFileSync('git', ['config', 'user.email', 'gc@example.test'], { cwd: unborn });
    execFileSync('git', ['config', 'user.name', 'GC Test'], { cwd: unborn });
    execFileSync('git', ['add', 'x.txt'], { cwd: unborn });
    execFileSync('git', ['commit', '-q', '-m', 'x'], { cwd: unborn });
    expect(await listTaskPairCommitsNotInAnyBranch(unborn, 'f'.repeat(40))).toBeUndefined();
  });

  it('excludes ephemeral pair/* and remote */pair/* commits from patchIndex diff-tree/patch-id inputs', async () => {
    const repo = await makeRoot('supervision-worktree-gc-exclude-pair-patch-');
    const git = (args: readonly string[], cwd = repo) => execFileSync('git', [...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();

    git(['init', '-q', '-b', 'dev']);
    git(['config', 'user.email', 'gc@example.test']);
    git(['config', 'user.name', 'GC Test']);
    await writeFile(join(repo, 'seed.txt'), 'seed\n');
    git(['add', 'seed.txt']);
    git(['commit', '-q', '-m', 'seed']);
    const base = git(['rev-parse', 'HEAD']);

    // 10 distinct real branches so patchIndex (> 8 tips) is built.
    const stream: string[] = [];
    for (let i = 1; i <= 10; i += 1) {
      const msg = `real-tip-${i}`;
      stream.push(`commit refs/heads/feat/p-${i}`, `committer t <t@t> ${1_700_000_000 + i} +0000`, `data ${msg.length}`, msg, `from ${base}`, '');
    }
    execFileSync('git', ['fast-import', '--quiet'], { cwd: repo, input: `${stream.join('\n')}\n` });

    // Create pair-only commits on refs/heads/pair/tsk_only and refs/remotes/origin/pair/tsk_remote.
    git(['checkout', '-q', '-b', 'pair/tsk_only', base]);
    await writeFile(join(repo, 'pair-only.txt'), 'pair-only\n');
    git(['add', 'pair-only.txt']);
    git(['commit', '-q', '-m', 'pair only commit']);
    const pairLocalSha = git(['rev-parse', 'HEAD']);

    git(['checkout', '-q', 'dev']);
    git(['update-ref', 'refs/remotes/origin/pair/tsk_remote', pairLocalSha]);

    const wt = join(repo, '.wt', 'target');
    git(['worktree', 'add', '--detach', '-q', wt, base]);
    await writeFile(join(wt, 'wt.txt'), 'wt\n');
    git(['add', 'wt.txt'], wt);
    git(['commit', '-q', '-m', 'wt commit'], wt);
    const wtCommit = git(['rev-parse', 'HEAD'], wt);

    const diffTreeInputs: string[] = [];
    const revListArgs: string[][] = [];
    setTaskPairGitObserverForTests((event) => {
      if (event.phase !== 'start') return;
      if (event.subcommand === 'diff-tree' && event.stdin) diffTreeInputs.push(event.stdin);
      if (event.subcommand === 'rev-list') revListArgs.push([...event.args]);
    });

    resetTaskPairCommitCacheForTests();
    expect(await listTaskPairCommitsNotInAnyBranch(wt, base)).toEqual([wtCommit]);
    expect(revListArgs.some((args) => args.includes('--exclude=pair/*') && args.includes('--exclude=*/pair/*'))).toBe(true);
    expect(diffTreeInputs.some((stdin) => stdin.includes(pairLocalSha))).toBe(false);
    expect(diffTreeInputs.some((stdin) => stdin.includes(wtCommit))).toBe(true);
  });

  it('retains cached result across 15m reminder and 60m hourly sweep cadences when unchanged', async () => {
    const repo = await makeRoot('supervision-worktree-gc-ttl-');
    const git = (args: readonly string[], cwd = repo) => execFileSync('git', [...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();

    git(['init', '-q', '-b', 'dev']);
    git(['config', 'user.email', 'gc@example.test']);
    git(['config', 'user.name', 'GC Test']);
    await writeFile(join(repo, 'seed.txt'), 'seed\n');
    git(['add', 'seed.txt']);
    git(['commit', '-q', '-m', 'seed']);
    const base = git(['rev-parse', 'HEAD']);

    const wt = join(repo, '.wt', 'ttl-wt');
    git(['worktree', 'add', '--detach', '-q', wt, base]);
    await writeFile(join(wt, 'w.txt'), 'ttl\n');
    git(['add', 'w.txt'], wt);
    git(['commit', '-q', '-m', 'ttl commit'], wt);
    const wtCommit = git(['rev-parse', 'HEAD'], wt);

    let heavyCalls = 0;
    setTaskPairGitObserverForTests((event) => {
      if (event.phase === 'start' && (event.subcommand === 'cherry' || event.subcommand === 'rev-list')) {
        heavyCalls += 1;
      }
    });

    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-12T00:00:00Z'));
      resetTaskPairCommitCacheForTests();
      expect(await listTaskPairCommitsNotInAnyBranch(wt, base)).toEqual([wtCommit]);
      expect(heavyCalls).toBeGreaterThan(0);

      // Workspace-kept reminder retry interval (15 minutes) + margin must still hit cache.
      heavyCalls = 0;
      vi.setSystemTime(new Date('2026-12-12T00:16:00Z'));
      expect(await listTaskPairCommitsNotInAnyBranch(wt, base)).toEqual([wtCommit]);
      expect(heavyCalls).toBe(0);

      // Hourly workspace sweep interval (60 minutes) must also still hit cache when refs/HEAD are unchanged.
      vi.setSystemTime(new Date('2026-12-12T01:05:00Z'));
      expect(await listTaskPairCommitsNotInAnyBranch(wt, base)).toEqual([wtCommit]);
      expect(heavyCalls).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('disables result caching when branch ref enumeration is truncated and detects deleted holding branches', async () => {
    const repo = await makeRoot('supervision-worktree-gc-truncated-');
    const git = (args: readonly string[], cwd = repo) => execFileSync('git', [...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();

    git(['init', '-q', '-b', 'dev']);
    git(['config', 'user.email', 'gc@example.test']);
    git(['config', 'user.name', 'GC Test']);
    await writeFile(join(repo, 'seed.txt'), 'seed\n');
    git(['add', 'seed.txt']);
    git(['commit', '-q', '-m', 'seed']);
    const base = git(['rev-parse', 'HEAD']);

    const wt = join(repo, '.wt', 'detached-wt');
    git(['worktree', 'add', '--detach', '-q', wt, base]);
    await writeFile(join(wt, 'w.txt'), 'detached-work\n');
    git(['add', 'w.txt'], wt);
    git(['commit', '-q', '-m', 'detached work'], wt);
    const wtCommit = git(['rev-parse', 'HEAD'], wt);

    // Create an older branch holding wtCommit, then 5 newer branches so oldest falls outside top-5 sort.
    const stream: string[] = [
      `commit refs/heads/oldest-holder`,
      `committer t <t@t> 1700000001 +0000`,
      `data 6`,
      `oldest`,
      `from ${wtCommit}`,
      ``,
    ];
    for (let i = 1; i <= 5; i += 1) {
      const msg = `newer-${i}`;
      stream.push(`commit refs/heads/newer-${i}`, `committer t <t@t> ${1_700_000_100 + i} +0000`, `data ${msg.length}`, msg, `from ${base}`, '');
    }
    execFileSync('git', ['fast-import', '--quiet'], { cwd: repo, input: `${stream.join('\n')}\n` });

    // Case 1: Truncated enumeration (> limit=5) must skip caching so deleting oldest-holder is immediately seen.
    resetTaskPairCommitCacheForTests();
    setTaskPairCacheBoundsForTests({ branchRefLimit: 5 });
    expect(await listTaskPairCommitsNotInAnyBranch(wt, base)).toEqual([]);

    git(['branch', '-D', 'oldest-holder']);
    expect(await listTaskPairCommitsNotInAnyBranch(wt, base)).toEqual([wtCommit]);

    // Case 2: Untruncated default limit (all refs included in digest) also invalidates immediately when oldest ref is removed.
    git(['branch', 'oldest-holder', wtCommit]);
    resetTaskPairCommitCacheForTests();
    expect(await listTaskPairCommitsNotInAnyBranch(wt, base)).toEqual([]);
    git(['branch', '-D', 'oldest-holder']);
    expect(await listTaskPairCommitsNotInAnyBranch(wt, base)).toEqual([wtCommit]);
  });

  it('preserves real patch IDs even when uncached commit count exceeds LRU cache capacity', async () => {
    const repo = await makeRoot('supervision-worktree-gc-lru-eviction-');
    const git = (args: readonly string[], cwd = repo) => execFileSync('git', [...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();

    git(['init', '-q', '-b', 'dev']);
    git(['config', 'user.email', 'gc@example.test']);
    git(['config', 'user.name', 'GC Test']);
    await writeFile(join(repo, 'seed.txt'), 'seed\n');
    git(['add', 'seed.txt']);
    git(['commit', '-q', '-m', 'seed']);
    const base = git(['rev-parse', 'HEAD']);

    const wt = join(repo, '.wt', 'lru-wt');
    git(['worktree', 'add', '--detach', '-q', wt, base]);
    await writeFile(join(wt, 'cherry-target.txt'), 'unique patch content\n');
    git(['add', 'cherry-target.txt'], wt);
    git(['commit', '-q', '-m', 'feat: target'], wt);
    const wtCommit = git(['rev-parse', 'HEAD'], wt);

    // Create 15 distinct real branches; cherry-pick wtCommit onto feat/l-01 (oldest).
    git(['checkout', '-q', '-b', 'feat/l-01', base]);
    git(['cherry-pick', wtCommit]);
    git(['checkout', '-q', 'dev']);
    const stream: string[] = [];
    for (let i = 2; i <= 15; i += 1) {
      const msg = `lru-branch-${i}`;
      stream.push(`commit refs/heads/feat/l-${String(i).padStart(2, '0')}`, `committer t <t@t> ${1_700_000_000 + i} +0000`, `data ${msg.length}`, msg, `from ${base}`, '');
    }
    execFileSync('git', ['fast-import', '--quiet'], { cwd: repo, input: `${stream.join('\n')}\n` });

    // Bound commitPatchIdCache LRU to 3 entries (< 15 uncached branch commits) so earlier batches are evicted.
    resetTaskPairCommitCacheForTests();
    setTaskPairCacheBoundsForTests({ commitPatchIdMax: 3 });

    expect(await listTaskPairCommitsNotInAnyBranch(wt, base)).toEqual([]);
  });

  it('transfers AsyncSemaphore slots directly to queued waiters without microtask preemption exceeding limit', async () => {
    const sem = new AsyncSemaphore(2);
    let active = 0;
    let maxActive = 0;
    const completed: number[] = [];

    const deferred = () => {
      let resolve!: () => void;
      const promise = new Promise<void>((res) => { resolve = res; });
      return { promise, resolve };
    };

    const d1 = deferred();
    const d2 = deferred();
    const d3 = deferred();
    const d4 = deferred();

    const runSlot = (id: number, gate: Promise<void>) => sem.run(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await gate;
      active -= 1;
      completed.push(id);
    });

    const p1 = runSlot(1, d1.promise);
    const p2 = runSlot(2, d2.promise);
    const p3 = runSlot(3, d3.promise);

    expect(active).toBe(2);

    let p4: Promise<void> | undefined;
    d1.resolve();
    // Attempt microtask preemption between release and waiter resumption.
    queueMicrotask(() => {
      queueMicrotask(() => {
        p4 = runSlot(4, d4.promise);
      });
    });

    await p1;
    await new Promise((r) => setTimeout(r, 10));
    expect(maxActive).toBe(2);
    expect(active).toBe(2);

    d2.resolve();
    d3.resolve();
    d4.resolve();
    await Promise.all([p2, p3, p4!]);

    expect(maxActive).toBe(2);
    expect(completed.sort((a, b) => a - b)).toEqual([1, 2, 3, 4]);
  });

  it('never caches stale [] under old branchTipsDigest when a temporary ref appears between listing and --contains', async () => {
    const repo = await makeRoot('supervision-worktree-gc-toctou-');
    const git = (args: readonly string[], cwd = repo) => execFileSync('git', [...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();

    git(['init', '-q', '-b', 'dev']);
    git(['config', 'user.email', 'gc@example.test']);
    git(['config', 'user.name', 'GC Test']);
    await writeFile(join(repo, 'seed.txt'), 'seed\n');
    git(['add', 'seed.txt']);
    git(['commit', '-q', '-m', 'seed']);
    const base = git(['rev-parse', 'HEAD']);

    const wt = join(repo, '.wt', 'toctou-wt');
    git(['worktree', 'add', '--detach', '-q', wt, base]);
    await writeFile(join(wt, 'w.txt'), 'detached work\n');
    git(['add', 'w.txt'], wt);
    git(['commit', '-q', '-m', 'detached work'], wt);
    const wtCommit = git(['rev-parse', 'HEAD'], wt);

    // Case A: temp ref created after listing and before --contains, then deleted before next sweep.
    let injectedTemp = false;
    setTaskPairGitObserverForTests((event) => {
      if (
        !injectedTemp
        && event.phase === 'start'
        && event.subcommand === 'for-each-ref'
        && event.args.includes('--contains')
      ) {
        injectedTemp = true;
        git(['branch', 'temp-holder', wtCommit]);
      }
    });

    resetTaskPairCommitCacheForTests();
    expect(await listTaskPairCommitsNotInAnyBranch(wt, base)).toEqual([]);
    expect(injectedTemp).toBe(true);

    setTaskPairGitObserverForTests(undefined);
    git(['branch', '-D', 'temp-holder']);

    // Next sweep MUST miss cache and protect wtCommit rather than returning stale [].
    expect(await listTaskPairCommitsNotInAnyBranch(wt, base)).toEqual([wtCommit]);

    // Case B (ABA): temp ref created right before --contains and deleted right after --contains (before refresh).
    let abaStarted = false;
    let abaEnded = false;
    setTaskPairGitObserverForTests((event) => {
      if (event.subcommand === 'for-each-ref' && event.args.includes('--contains')) {
        if (event.phase === 'start' && !abaStarted) {
          abaStarted = true;
          git(['branch', 'temp-aba', wtCommit]);
        } else if (event.phase === 'end' && abaStarted && !abaEnded) {
          abaEnded = true;
          git(['branch', '-D', 'temp-aba']);
        }
      }
    });

    resetTaskPairCommitCacheForTests();
    expect(await listTaskPairCommitsNotInAnyBranch(wt, base)).toEqual([wtCommit]);
    expect(abaEnded).toBe(true);
  });

  it('recognizes shifted-context cherry-picks without -x, cherry-pick -x with edited subject, evidence commits, Unicode paths, and fails safe on collisions/ephemeral/truncation', async () => {
    const root = await makeRoot('supervision-tier3-');
    const repo = join(root, 'repo');
    await mkdir(repo, { recursive: true });
    const git = (args: string[], cwd = repo) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

    git(['init', '-q', '-b', 'dev']);
    git(['config', 'user.email', 'gc@example.test']);
    git(['config', 'user.name', 'GC Test']);
    const unicodeFile = 'src/中文 文件.txt';
    await mkdir(join(repo, 'src'), { recursive: true });
    await writeFile(join(repo, unicodeFile), Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n') + '\n');
    await writeFile(join(repo, 'other.txt'), 'a\nb\nc\n');
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'seed']);
    const base = git(['rev-parse', 'HEAD']);

    // Move dev so hunk context around line 10 shifts (making `git cherry` report `+`).
    await writeFile(
      join(repo, unicodeFile),
      Array.from({ length: 20 }, (_, i) => (i === 8 ? 'line 8 moved' : i === 9 ? 'line 9 moved' : `line ${i}`)).join('\n') + '\n',
    );
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'dev moves context']);

    // 1. Shifted-context cherry-pick WITHOUT -x (subject + exact sorted Unicode file set match)
    const wt1 = join(root, 'wt1');
    git(['worktree', 'add', '--detach', '-q', wt1, base]);
    await writeFile(
      join(wt1, unicodeFile),
      Array.from({ length: 20 }, (_, i) => (i === 10 ? 'line 10 pair edit' : `line ${i}`)).join('\n') + '\n',
    );
    git(['add', '-A'], wt1);
    git(['commit', '-q', '-m', 'fix(unicode): edit line 10'], wt1);
    const c1 = git(['rev-parse', 'HEAD'], wt1);

    // Apply same logical edit onto moved dev with a brand new SHA & no -x trailer (changed patch-id!).
    await writeFile(
      join(repo, unicodeFile),
      Array.from({ length: 20 }, (_, i) => {
        if (i === 8) return 'line 8 moved';
        if (i === 9) return 'line 9 moved';
        if (i === 10) return 'line 10 pair edit';
        return `line ${i}`;
      }).join('\n') + '\n',
    );
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'fix(unicode): edit line 10']);
    // Sanity check: git cherry actually marks c1 as unmerged (`+`)!
    expect(git(['cherry', 'dev', c1])).toMatch(/^\+\s+/u);

    resetTaskPairCommitCacheForTests();
    expect(await listTaskPairCommitsNotInAnyBranch(wt1, base)).toEqual([]);

    // 2. Truncation / buffer cap fails safe (keeps commit rather than falsely returning [])
    setTier3BranchScanLimitsForTests({ maxBufferBytes: 16 });
    resetTaskPairCommitCacheForTests();
    expect(await listTaskPairCommitsNotInAnyBranch(wt1, base)).toEqual([c1]);
    setTier3BranchScanLimitsForTests(undefined);

    // 3. `cherry-pick -x` carrying `(cherry picked from commit <sha>)` matches even if subject was rewritten
    const wt2 = join(root, 'wt2');
    git(['worktree', 'add', '--detach', '-q', wt2, base]);
    await writeFile(join(wt2, 'x-picked.txt'), 'from wt2\n');
    git(['add', '-A'], wt2);
    git(['commit', '-q', '-m', 'original wt2 subject'], wt2);
    const c2 = git(['rev-parse', 'HEAD'], wt2);
    await writeFile(join(repo, 'x-picked.txt'), 'from wt2 reworded\n');
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'completely reworded subject', '-m', `(cherry picked from commit ${c2})`]);
    resetTaskPairCommitCacheForTests();
    expect(await listTaskPairCommitsNotInAnyBranch(wt2, base)).toEqual([]);

    // 4. evidence: commits are skipped; [evidence, realUnmerged] still returns [realUnmerged]
    const wt3 = join(root, 'wt3');
    git(['worktree', 'add', '--detach', '-q', wt3, base]);
    await writeFile(join(wt3, 'ev.log'), 'log\n');
    git(['add', '-A'], wt3);
    git(['commit', '-q', '-m', 'evidence: validation logs'], wt3);
    resetTaskPairCommitCacheForTests();
    expect(await listTaskPairCommitsNotInAnyBranch(wt3, base)).toEqual([]);

    await writeFile(join(wt3, 'real.txt'), 'unmerged\n');
    git(['add', '-A'], wt3);
    git(['commit', '-q', '-m', 'real unmerged commit'], wt3);
    const cReal = git(['rev-parse', 'HEAD'], wt3);
    resetTaskPairCommitCacheForTests();
    expect(await listTaskPairCommitsNotInAnyBranch(wt3, base)).toEqual([cReal]);

    // 5. Same generic subject touching different files (including renames) MUST NOT match
    await writeFile(join(repo, 'diff-a.txt'), 'dev side\n');
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'fix tests']);
    const wt4 = join(root, 'wt4');
    git(['worktree', 'add', '--detach', '-q', wt4, base]);
    await writeFile(join(wt4, 'diff-b.txt'), 'pair side\n');
    git(['add', '-A'], wt4);
    git(['commit', '-q', '-m', 'fix tests'], wt4);
    const c4 = git(['rev-parse', 'HEAD'], wt4);
    resetTaskPairCommitCacheForTests();
    expect(await listTaskPairCommitsNotInAnyBranch(wt4, base)).toEqual([c4]);

    // 6. Empty-diff commit with identical subject and no -x / patch-id MUST NOT match
    git(['commit', '-q', '--allow-empty', '-m', 'empty marker']);
    const wt5 = join(root, 'wt5');
    git(['worktree', 'add', '--detach', '-q', wt5, base]);
    git(['commit', '-q', '--allow-empty', '-m', 'empty marker'], wt5);
    const c5 = git(['rev-parse', 'HEAD'], wt5);
    // Note: git cherry gives empty commits identical patch-id when both are empty, so verify non-empty vs empty collision:
    await writeFile(join(wt5, 'nonempty-vs-empty.txt'), 'x\n');
    git(['add', '-A'], wt5);
    git(['commit', '-q', '-m', 'empty marker'], wt5);
    const c5NonEmpty = git(['rev-parse', 'HEAD'], wt5);
    resetTaskPairCommitCacheForTests();
    expect(await listTaskPairCommitsNotInAnyBranch(wt5, base)).toEqual([c5NonEmpty]);
    expect(c5).toBeTruthy();

    // 7. Matching commit ONLY on ephemeral pair/* branch MUST NOT match
    const wt6 = join(root, 'wt6');
    git(['worktree', 'add', '--detach', '-q', wt6, base]);
    await writeFile(join(wt6, 'eph.txt'), 'pair only\n');
    git(['add', '-A'], wt6);
    git(['commit', '-q', '-m', 'ephemeral only edit'], wt6);
    const c6 = git(['rev-parse', 'HEAD'], wt6);
    git(['branch', 'pair/sibling', base]);
    const wtEph = join(root, 'wtEph');
    git(['worktree', 'add', '-q', wtEph, 'pair/sibling']);
    await writeFile(join(wtEph, 'eph-shift.txt'), 'distinct parent\n');
    git(['add', 'eph-shift.txt'], wtEph);
    git(['commit', '-q', '-m', 'ephemeral shift'], wtEph);
    await writeFile(join(wtEph, 'eph.txt'), 'pair only\n');
    git(['add', '-A'], wtEph);
    git(['commit', '-q', '-m', 'ephemeral only edit'], wtEph);
    resetTaskPairCommitCacheForTests();
    expect(await listTaskPairCommitsNotInAnyBranch(wt6, base)).toEqual([c6]);

    // 8. Multi-commit pair: 1 matched by patch-id, 1 matched by Tier-3 subject+files on SAME branch -> []
    const wt7 = join(root, 'wt7');
    git(['worktree', 'add', '--detach', '-q', wt7, base]);
    await writeFile(join(wt7, 'patch-match.txt'), 'exact patch\n');
    git(['add', '-A'], wt7);
    git(['commit', '-q', '-m', 'patch match commit'], wt7);
    const c7Patch = git(['rev-parse', 'HEAD'], wt7);
    git(['cherry-pick', c7Patch]);
    await writeFile(
      join(wt7, unicodeFile),
      Array.from({ length: 20 }, (_, i) => (i === 10 ? 'line 10 pair edit' : `line ${i}`)).join('\n') + '\n',
    );
    git(['add', '-A'], wt7);
    git(['commit', '-q', '-m', 'fix(unicode): edit line 10'], wt7);
    resetTaskPairCommitCacheForTests();
    expect(await listTaskPairCommitsNotInAnyBranch(wt7, base)).toEqual([]);

    // 8b. Split multi-commit pair across DIFFERENT branches (cSplit1 on dev, cSplit2 on feature) -> MUST NOT return []
    git(['branch', 'split-feat', base]);
    const wtSplitFeat = join(root, 'wtSplitFeat');
    git(['worktree', 'add', '-q', wtSplitFeat, 'split-feat']);
    await writeFile(join(wtSplitFeat, 'split-two.txt'), 'two\n');
    git(['add', '-A'], wtSplitFeat);
    git(['commit', '-q', '-m', 'split feat two'], wtSplitFeat);
    const wtSplit = join(root, 'wtSplit');
    git(['worktree', 'add', '--detach', '-q', wtSplit, base]);
    await writeFile(join(wtSplit, 'split-one.txt'), 'one\n');
    git(['add', '-A'], wtSplit);
    git(['commit', '-q', '-m', 'split feat one'], wtSplit);
    const cSplit1 = git(['rev-parse', 'HEAD'], wtSplit);
    git(['cherry-pick', cSplit1]);
    await writeFile(join(wtSplit, 'split-two.txt'), 'two\n');
    git(['add', '-A'], wtSplit);
    git(['commit', '-q', '-m', 'split feat two'], wtSplit);
    const cSplit2 = git(['rev-parse', 'HEAD'], wtSplit);
    resetTaskPairCommitCacheForTests();
    expect(await listTaskPairCommitsNotInAnyBranch(wtSplit, base)).toEqual([cSplit2]);

    // 9. Fast path: Tier-1 ancestor match runs ZERO git log calls
    const logCallsFast: string[][] = [];
    setTaskPairGitObserverForTests((ev) => {
      if (ev.phase === 'start' && ev.subcommand === 'log') logCallsFast.push([...ev.args]);
    });
    const wtAncestor = join(root, 'wtAncestor');
    git(['worktree', 'add', '--detach', '-q', wtAncestor, 'dev']);
    resetTaskPairCommitCacheForTests();
    expect(await listTaskPairCommitsNotInAnyBranch(wtAncestor, base)).toEqual([]);
    expect(logCallsFast).toHaveLength(0);

    // 10. Sweep cache shares Tier-3 branch scans across multiple worktrees (1 primary scan + 1 fallback scan when wt4 misses primary)
    const cache = createTaskPairBranchPatchCache();
    cache.registerWorktreeBase(wt1, base);
    cache.registerWorktreeBase(wt4, base);
    const branchScanCalls: string[][] = [];
    setTaskPairGitObserverForTests((ev) => {
      if (ev.phase === 'start' && ev.subcommand === 'log' && ev.args.includes('--stdin')) {
        branchScanCalls.push([...ev.args]);
      }
    });
    resetTaskPairCommitCacheForTests();
    const [r1, r4] = await Promise.all([
      listTaskPairCommitsNotInAnyBranch(wt1, base, { cache }),
      listTaskPairCommitsNotInAnyBranch(wt4, base, { cache }),
    ]);
    expect(r1).toEqual([]);
    expect(r4).toEqual([c4]);
    expect(branchScanCalls).toHaveLength(2);

    // 11. Same subject + same file set with DIFFERENT content MUST NOT match (retained!)
    const wtSameFile = join(root, 'wtSameFile');
    git(['worktree', 'add', '--detach', '-q', wtSameFile, base]);
    await writeFile(join(wtSameFile, 'shared.txt'), 'pair only\n');
    git(['add', 'shared.txt'], wtSameFile);
    git(['commit', '-q', '-m', 'same subject same file'], wtSameFile);
    const cPairOnly = git(['rev-parse', 'HEAD'], wtSameFile);
    await writeFile(join(repo, 'shared.txt'), 'dev only\n');
    git(['add', 'shared.txt']);
    git(['commit', '-q', '-m', 'same subject same file']);
    setTaskPairGitObserverForTests(undefined);
    resetTaskPairCommitCacheForTests();
    expect(await listTaskPairCommitsNotInAnyBranch(wtSameFile, base)).toEqual([cPairOnly]);
  });

  it('fails safe on Tier-3 max-count truncation, prevents mid-scan branch-tip splicing, and filters evidence without branches', async () => {
    // 12. Hitting --max-count limit when the matching commit is the LATEST commit on dev MUST fail safe and retain
    const truncRoot = await makeRoot('supervision-tier3-trunc-');
    const truncRepo = join(truncRoot, 'repo');
    await mkdir(truncRepo, { recursive: true });
    const tgit = (args: string[], cwd = truncRepo) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    tgit(['init', '-q', '-b', 'dev']);
    tgit(['config', 'user.email', 'gc@example.test']);
    tgit(['config', 'user.name', 'GC Test']);
    const truncFile = 'trunc.txt';
    await writeFile(join(truncRepo, truncFile), Array.from({ length: 20 }, (_, i) => `row ${i}`).join('\n') + '\n');
    tgit(['add', truncFile]);
    tgit(['commit', '-q', '-m', 'trunc seed']);
    const tBase = tgit(['rev-parse', 'HEAD']);

    const wtTrunc = join(truncRoot, 'wtTrunc');
    tgit(['worktree', 'add', '--detach', '-q', wtTrunc, tBase]);
    await writeFile(
      join(wtTrunc, truncFile),
      Array.from({ length: 20 }, (_, i) => (i === 10 ? 'row 10 pair' : `row ${i}`)).join('\n') + '\n',
    );
    tgit(['add', truncFile], wtTrunc);
    tgit(['commit', '-q', '-m', 'trunc target edit'], wtTrunc);
    const tTarget = tgit(['rev-parse', 'HEAD'], wtTrunc);

    // Put an older commit below the matching commit so `dev ^tBase` has 2 commits and the MATCH is #1 (latest).
    await writeFile(
      join(truncRepo, truncFile),
      Array.from({ length: 20 }, (_, i) => (i === 8 ? 'row 8 shifted' : i === 9 ? 'row 9 shifted' : `row ${i}`)).join('\n') + '\n',
    );
    tgit(['add', truncFile]);
    tgit(['commit', '-q', '-m', 'trunc older context shift']);
    await writeFile(
      join(truncRepo, truncFile),
      Array.from({ length: 20 }, (_, i) => {
        if (i === 8) return 'row 8 shifted';
        if (i === 9) return 'row 9 shifted';
        if (i === 10) return 'row 10 pair';
        return `row ${i}`;
      }).join('\n') + '\n',
    );
    tgit(['add', truncFile]);
    tgit(['commit', '-q', '-m', 'trunc target edit']);
    expect(tgit(['cherry', 'dev', tTarget])).toMatch(/^\+\s+/u);

    setTier3BranchScanLimitsForTests(undefined);
    resetTaskPairCommitCacheForTests();
    expect(await listTaskPairCommitsNotInAnyBranch(wtTrunc, tBase)).toEqual([]);

    // With maxCommits: 1, git --max-count=1 returns the matching latest commit itself; only the truncation guard retains tTarget.
    setTier3BranchScanLimitsForTests({ maxCommits: 1 });
    resetTaskPairCommitCacheForTests();
    expect(await listTaskPairCommitsNotInAnyBranch(wtTrunc, tBase)).toEqual([tTarget]);
    setTier3BranchScanLimitsForTests(undefined);

    // 13. Branch ref moving mid-scan MUST NOT splice coverage from two different tips
    const spliceRoot = await makeRoot('supervision-tier3-splice-');
    const spliceRepo = join(spliceRoot, 'repo');
    await mkdir(spliceRepo, { recursive: true });
    const sgit = (args: string[], cwd = spliceRepo) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    sgit(['init', '-q', '-b', 'dev']);
    sgit(['config', 'user.email', 'gc@example.test']);
    sgit(['config', 'user.name', 'GC Test']);
    const spliceFile = 'splice.txt';
    await writeFile(join(spliceRepo, spliceFile), Array.from({ length: 20 }, (_, i) => `row ${i}`).join('\n') + '\n');
    sgit(['add', spliceFile]);
    sgit(['commit', '-q', '-m', 'splice seed']);
    const sBase = sgit(['rev-parse', 'HEAD']);

    const wtSplice = join(spliceRoot, 'wtSplice');
    sgit(['worktree', 'add', '--detach', '-q', wtSplice, sBase]);
    await writeFile(
      join(wtSplice, spliceFile),
      Array.from({ length: 20 }, (_, i) => (i === 10 ? 'row 10 splice' : `row ${i}`)).join('\n') + '\n',
    );
    sgit(['add', spliceFile], wtSplice);
    sgit(['commit', '-q', '-m', 'splice part one'], wtSplice);
    const sPart1 = sgit(['rev-parse', 'HEAD'], wtSplice);
    await writeFile(join(wtSplice, 'second.txt'), 'second part\n');
    sgit(['add', 'second.txt'], wtSplice);
    sgit(['commit', '-q', '-m', 'splice part two'], wtSplice);
    const sPart2 = sgit(['rev-parse', 'HEAD'], wtSplice);

    // `dev` gets ONLY part two (exact patch-id). Verify `devOldTip` alone covers only part two -> [sPart1].
    sgit(['cherry-pick', sPart2], spliceRepo);
    const devOldTip = sgit(['rev-parse', 'HEAD'], spliceRepo);
    sgit(['checkout', '-q', '--detach', devOldTip], spliceRepo);
    resetTaskPairCommitCacheForTests();
    expect(await listTaskPairCommitsNotInAnyBranch(wtSplice, sBase)).toEqual([sPart1]);

    // `feature` gets the context shift in a SEPARATE commit, then the real shifted-context `splice part one` (no -x).
    sgit(['branch', 'feature', sBase]);
    const wtFeat = join(spliceRoot, 'wtFeat');
    sgit(['worktree', 'add', '-q', wtFeat, 'feature']);
    await writeFile(
      join(wtFeat, spliceFile),
      Array.from({ length: 20 }, (_, i) => (i === 8 ? 'row 8 shifted' : i === 9 ? 'row 9 shifted' : `row ${i}`)).join('\n') + '\n',
    );
    sgit(['add', spliceFile], wtFeat);
    sgit(['commit', '-q', '-m', 'feature context shift'], wtFeat);
    await writeFile(
      join(wtFeat, spliceFile),
      Array.from({ length: 20 }, (_, i) => {
        if (i === 8) return 'row 8 shifted';
        if (i === 9) return 'row 9 shifted';
        if (i === 10) return 'row 10 splice';
        return `row ${i}`;
      }).join('\n') + '\n',
    );
    sgit(['add', spliceFile], wtFeat);
    sgit(['commit', '-q', '-m', 'splice part one'], wtFeat);
    const featTip = sgit(['rev-parse', 'HEAD'], wtFeat);
    expect(sgit(['cherry', 'feature', sPart1])).toMatch(/^\+\s+/u);

    // Verify `featTip` alone covers only part one -> [sPart2].
    sgit(['branch', '-D', 'dev'], spliceRepo);
    resetTaskPairCommitCacheForTests();
    expect(await listTaskPairCommitsNotInAnyBranch(wtSplice, sBase)).toEqual([sPart2]);
    // Restore `dev` at `devOldTip` so both `dev -> devOldTip` and `feature -> featTip` exist at snapshot time.
    sgit(['branch', 'dev', devOldTip], spliceRepo);

    let movedDev = false;
    setTaskPairGitObserverForTests((ev) => {
      if (!movedDev && ev.phase === 'start' && ev.subcommand === 'log' && ev.args.includes('--stdin')) {
        movedDev = true;
        sgit(['branch', '-f', 'dev', featTip]);
      }
    });
    resetTaskPairCommitCacheForTests();
    const spliceRes = await listTaskPairCommitsNotInAnyBranch(wtSplice, sBase);
    setTaskPairGitObserverForTests(undefined);
    expect(movedDev).toBe(true);
    expect(spliceRes).toEqual([sPart1]);

    // 14. Zero non-ephemeral branches still filters evidence-only and preserves real unmerged work
    const noBranchRoot = await makeRoot('supervision-tier3-nobranch-');
    const nbRepo = join(noBranchRoot, 'repo');
    await mkdir(nbRepo, { recursive: true });
    const ngit = (args: string[], cwd = nbRepo) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    ngit(['init', '-q', '-b', 'dev']);
    ngit(['config', 'user.email', 'gc@example.test']);
    ngit(['config', 'user.name', 'GC Test']);
    await writeFile(join(nbRepo, 'init.txt'), 'init\n');
    ngit(['add', 'init.txt']);
    ngit(['commit', '-q', '-m', 'init']);
    const nbBase = ngit(['rev-parse', 'HEAD']);
    ngit(['checkout', '-q', '--detach', nbBase]);
    ngit(['branch', '-D', 'dev']);
    ngit(['branch', 'pair/only-ephemeral', nbBase]);
    await writeFile(join(nbRepo, 'ev.log'), 'scratch\n');
    ngit(['add', 'ev.log']);
    ngit(['commit', '-q', '-m', 'evidence: scratch report']);
    resetTaskPairCommitCacheForTests();
    expect(await listTaskPairCommitsNotInAnyBranch(nbRepo, nbBase)).toEqual([]);

    await writeFile(join(nbRepo, 'real.txt'), 'real work\n');
    ngit(['add', 'real.txt']);
    ngit(['commit', '-q', '-m', 'real unmerged work']);
    const nbReal = ngit(['rev-parse', 'HEAD']);
    resetTaskPairCommitCacheForTests();
    expect(await listTaskPairCommitsNotInAnyBranch(nbRepo, nbBase)).toEqual([nbReal]);
  });

  it('verifies Tier-3 patch line positions, shifted offsets, duplicate-line ambiguity, and raw bytes', async () => {
    const settingsLines = Array.from({ length: 30 }, (_, i) => {
      if (i === 5 || i === 20) return 'enabled = false';
      return `key_${i + 1} = value_${i + 1}`;
    });
    const pairSettings = [...settingsLines];
    pairSettings[5] = 'enabled = true';

    // 15. Same baseline, same edit bytes at DIFFERENT line positions MUST NOT match (and count stays 1)
    const posRoot = await makeRoot('supervision-tier3-pos-');
    const posRepo = join(posRoot, 'repo');
    await mkdir(posRepo, { recursive: true });
    const pgit = (args: string[], cwd = posRepo) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    pgit(['init', '-q', '-b', 'dev']);
    pgit(['config', 'user.email', 'gc@example.test']);
    pgit(['config', 'user.name', 'GC Test']);
    await writeFile(join(posRepo, 'settings.txt'), settingsLines.join('\n') + '\n');
    pgit(['add', 'settings.txt']);
    pgit(['commit', '-q', '-m', 'settings seed']);
    const pBase = pgit(['rev-parse', 'HEAD']);

    // Pair modifies line 6 (`index 5`); dev modifies line 21 (`index 20`). Same subject, same file, identical hunk body.
    const wtPosPair = join(posRoot, 'wtPosPair');
    pgit(['worktree', 'add', '--detach', '-q', wtPosPair, pBase]);
    await writeFile(join(wtPosPair, 'settings.txt'), pairSettings.join('\n') + '\n');
    pgit(['add', 'settings.txt'], wtPosPair);
    pgit(['commit', '-q', '-m', 'Enable setting'], wtPosPair);
    const cPosPair = pgit(['rev-parse', 'HEAD'], wtPosPair);

    const devSettings = [...settingsLines];
    devSettings[20] = 'enabled = true';
    await writeFile(join(posRepo, 'settings.txt'), devSettings.join('\n') + '\n');
    pgit(['add', 'settings.txt']);
    pgit(['commit', '-q', '-m', 'Enable setting']);
    expect(pgit(['cherry', 'dev', cPosPair])).toMatch(/^\+\s+/u);

    resetTaskPairCommitCacheForTests();
    expect(await listTaskPairCommitsNotInAnyBranch(wtPosPair, pBase)).toEqual([cPosPair]);
    expect(await countTaskPairCommitsNotInAnyBranch(wtPosPair, pBase)).toBe(1);

    // 16. Pure insertion at DIFFERENT line positions from same baseline MUST NOT match
    const wtInsPair = join(posRoot, 'wtInsPair');
    pgit(['worktree', 'add', '--detach', '-q', wtInsPair, pBase]);
    const pairIns = [...settingsLines];
    pairIns.splice(2, 0, 'flag = on');
    await writeFile(join(wtInsPair, 'settings.txt'), pairIns.join('\n') + '\n');
    pgit(['add', 'settings.txt'], wtInsPair);
    pgit(['commit', '-q', '-m', 'Add flag'], wtInsPair);
    const cInsPair = pgit(['rev-parse', 'HEAD'], wtInsPair);

    const devIns = [...devSettings];
    devIns.splice(12, 0, 'flag = on');
    await writeFile(join(posRepo, 'settings.txt'), devIns.join('\n') + '\n');
    pgit(['add', 'settings.txt']);
    pgit(['commit', '-q', '-m', 'Add flag']);
    resetTaskPairCommitCacheForTests();
    expect(await listTaskPairCommitsNotInAnyBranch(wtInsPair, pBase)).toEqual([cInsPair]);

    // 17. Different parent with preceding insertions: SAME logical line (shifted 6 -> 9) matches; DIFFERENT line (6 -> 24) retains
    const shiftRoot = await makeRoot('supervision-tier3-shift-');
    const shiftRepo = join(shiftRoot, 'repo');
    await mkdir(shiftRepo, { recursive: true });
    const shgit = (args: string[], cwd = shiftRepo) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    shgit(['init', '-q', '-b', 'dev']);
    shgit(['config', 'user.email', 'gc@example.test']);
    shgit(['config', 'user.name', 'GC Test']);
    await writeFile(join(shiftRepo, 'settings.txt'), settingsLines.join('\n') + '\n');
    shgit(['add', 'settings.txt']);
    shgit(['commit', '-q', '-m', 'shift seed']);
    const shBase = shgit(['rev-parse', 'HEAD']);

    const wtShiftPair = join(shiftRoot, 'wtShiftPair');
    shgit(['worktree', 'add', '--detach', '-q', wtShiftPair, shBase]);
    await writeFile(join(wtShiftPair, 'settings.txt'), pairSettings.join('\n') + '\n');
    shgit(['add', 'settings.txt'], wtShiftPair);
    shgit(['commit', '-q', '-m', 'Enable setting'], wtShiftPair);
    const cShiftPair = shgit(['rev-parse', 'HEAD'], wtShiftPair);

    // Prepend 3 unrelated lines AND alter adjacent context on dev so line 6 moves to line 9,
    // line 21 moves to line 24, and `git cherry` reports `+` (forcing Tier-3 verification).
    const shiftedBase = ['header_a = 1', 'header_b = 2', 'header_c = 3', ...settingsLines];
    shiftedBase[7] = 'key_5 = shifted_context_5';
    await writeFile(join(shiftRepo, 'settings.txt'), shiftedBase.join('\n') + '\n');
    shgit(['add', 'settings.txt']);
    shgit(['commit', '-q', '-m', 'Add header lines and shift context']);

    // First edit line 24 (wrong logical line!) -> MUST retain cShiftPair.
    const shiftedWrong = [...shiftedBase];
    shiftedWrong[23] = 'enabled = true';
    await writeFile(join(shiftRepo, 'settings.txt'), shiftedWrong.join('\n') + '\n');
    shgit(['add', 'settings.txt']);
    shgit(['commit', '-q', '-m', 'Enable setting']);
    expect(shgit(['cherry', 'dev', cShiftPair])).toMatch(/^\+\s+/u);
    resetTaskPairCommitCacheForTests();
    expect(await listTaskPairCommitsNotInAnyBranch(wtShiftPair, shBase)).toEqual([cShiftPair]);

    // Now edit line 9 (the TRUE shifted position of line 6!) on top of shiftedBase -> MUST match [].
    shgit(['reset', '--hard', 'HEAD~1']);
    const shiftedRight = [...shiftedBase];
    shiftedRight[8] = 'enabled = true';
    await writeFile(join(shiftRepo, 'settings.txt'), shiftedRight.join('\n') + '\n');
    shgit(['add', 'settings.txt']);
    shgit(['commit', '-q', '-m', 'Enable setting']);
    expect(shgit(['cherry', 'dev', cShiftPair])).toMatch(/^\+\s+/u);
    resetTaskPairCommitCacheForTests();
    expect(await listTaskPairCommitsNotInAnyBranch(wtShiftPair, shBase)).toEqual([]);

    // 18. Ambiguous duplicate-line insertion between parents MUST fail safe and retain
    const dupRoot = await makeRoot('supervision-tier3-dup-');
    const dupRepo = join(dupRoot, 'repo');
    await mkdir(dupRepo, { recursive: true });
    const dgit = (args: string[], cwd = dupRepo) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    dgit(['init', '-q', '-b', 'dev']);
    dgit(['config', 'user.email', 'gc@example.test']);
    dgit(['config', 'user.name', 'GC Test']);
    const dupLines = ['enabled = false', 'enabled = false', 'tail = 1'];
    await writeFile(join(dupRepo, 'dup.txt'), dupLines.join('\n') + '\n');
    dgit(['add', 'dup.txt']);
    dgit(['commit', '-q', '-m', 'dup seed']);
    const dupBase = dgit(['rev-parse', 'HEAD']);

    const wtDup = join(dupRoot, 'wtDup');
    dgit(['worktree', 'add', '--detach', '-q', wtDup, dupBase]);
    await writeFile(join(wtDup, 'dup.txt'), ['enabled = true', 'enabled = false', 'tail = 1'].join('\n') + '\n');
    dgit(['add', 'dup.txt'], wtDup);
    dgit(['commit', '-q', '-m', 'Enable first'], wtDup);
    const cDup = dgit(['rev-parse', 'HEAD'], wtDup);

    await writeFile(join(dupRepo, 'dup.txt'), ['enabled = false', 'enabled = false', 'enabled = false', 'tail = 1'].join('\n') + '\n');
    dgit(['add', 'dup.txt']);
    dgit(['commit', '-q', '-m', 'Add duplicate row']);
    await writeFile(join(dupRepo, 'dup.txt'), ['enabled = true', 'enabled = false', 'enabled = false', 'tail = 1'].join('\n') + '\n');
    dgit(['add', 'dup.txt']);
    dgit(['commit', '-q', '-m', 'Enable first']);
    resetTaskPairCommitCacheForTests();
    expect(await listTaskPairCommitsNotInAnyBranch(wtDup, dupBase)).toEqual([cDup]);

    // 19. Raw bytes preserved in Tier-3: CRLF vs LF (with shifted context so git cherry reports +)
    // and invalid UTF-8 byte differences MUST NOT match.
    const byteRoot = await makeRoot('supervision-tier3-bytes-');
    const byteRepo = join(byteRoot, 'repo');
    await mkdir(byteRepo, { recursive: true });
    const bgit = (args: string[], cwd = byteRepo) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    bgit(['init', '-q', '-b', 'dev']);
    bgit(['config', 'user.email', 'gc@example.test']);
    bgit(['config', 'user.name', 'GC Test']);
    bgit(['config', 'core.autocrlf', 'false']);
    await writeFile(join(byteRepo, 'eol.txt'), Buffer.from('ctx1\nctx2\ntarget\nctx3\nctx4\n'));
    await writeFile(join(byteRepo, 'raw.bin'), Buffer.from('prefix\nkeep\n'));
    bgit(['add', 'eol.txt', 'raw.bin']);
    bgit(['commit', '-q', '-m', 'byte seed']);
    const byteBase = bgit(['rev-parse', 'HEAD']);

    const wtEol = join(byteRoot, 'wtEol');
    bgit(['worktree', 'add', '--detach', '-q', wtEol, byteBase]);
    await writeFile(join(wtEol, 'eol.txt'), Buffer.from('ctx1\nctx2\ntarget_changed\nctx3\nctx4\n'));
    bgit(['add', 'eol.txt'], wtEol);
    bgit(['commit', '-q', '-m', 'Edit eol line'], wtEol);
    const cEol = bgit(['rev-parse', 'HEAD'], wtEol);

    // Shift context in a separate commit so `git cherry` reports `+` (forcing Tier-3 raw-byte comparison).
    await writeFile(join(byteRepo, 'eol.txt'), Buffer.from('ctx1\nctx2_shifted\ntarget\nctx3\nctx4\n'));
    bgit(['add', 'eol.txt']);
    bgit(['commit', '-q', '-m', 'Shift eol context']);
    await writeFile(join(byteRepo, 'eol.txt'), Buffer.from('ctx1\nctx2_shifted\ntarget_changed\r\nctx3\nctx4\n'));
    bgit(['add', 'eol.txt']);
    bgit(['commit', '-q', '-m', 'Edit eol line']);
    expect(bgit(['cherry', 'dev', cEol])).toMatch(/^\+\s+/u);
    resetTaskPairCommitCacheForTests();
    expect(await listTaskPairCommitsNotInAnyBranch(wtEol, byteBase)).toEqual([cEol]);

    // Sanity check: exact LF bytes at the same shifted position DO match in Tier-3.
    bgit(['reset', '--hard', 'HEAD~1']);
    await writeFile(join(byteRepo, 'eol.txt'), Buffer.from('ctx1\nctx2_shifted\ntarget_changed\nctx3\nctx4\n'));
    bgit(['add', 'eol.txt']);
    bgit(['commit', '-q', '-m', 'Edit eol line']);
    expect(bgit(['cherry', 'dev', cEol])).toMatch(/^\+\s+/u);
    resetTaskPairCommitCacheForTests();
    expect(await listTaskPairCommitsNotInAnyBranch(wtEol, byteBase)).toEqual([]);

    const wtRaw = join(byteRoot, 'wtRaw');
    bgit(['worktree', 'add', '--detach', '-q', wtRaw, byteBase]);
    await writeFile(join(wtRaw, 'raw.bin'), Buffer.concat([Buffer.from('prefix\n'), Buffer.from([0x80, 0x0a])]));
    bgit(['add', 'raw.bin'], wtRaw);
    bgit(['commit', '-q', '-m', 'Edit raw byte'], wtRaw);
    const cRaw = bgit(['rev-parse', 'HEAD'], wtRaw);

    await writeFile(join(byteRepo, 'raw.bin'), Buffer.concat([Buffer.from('prefix\n'), Buffer.from([0x81, 0x0a])]));
    bgit(['add', 'raw.bin']);
    bgit(['commit', '-q', '-m', 'Edit raw byte']);
    expect(bgit(['cherry', 'dev', cRaw])).toMatch(/^\+\s+/u);
    resetTaskPairCommitCacheForTests();
    expect(await listTaskPairCommitsNotInAnyBranch(wtRaw, byteBase)).toEqual([cRaw]);
  });

  it('bounds Tier-3 raw patch cache bytes with LRU eviction, reuses hits, and fails safe when budget is exceeded', async () => {
    const root = await makeRoot('supervision-tier3-budget-');
    const repo = join(root, 'repo');
    await mkdir(repo, { recursive: true });
    const git = (args: string[], cwd = repo) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    git(['init', '-q', '-b', 'dev']);
    git(['config', 'user.email', 'gc@example.test']);
    git(['config', 'user.name', 'GC Test']);

    const makePayload = (tag: string, targetLine = 'target = base') => {
      const lines = Array.from({ length: 600 }, (_, i) => {
        if (i === 300) return targetLine;
        return `${tag}_row_${String(i).padStart(4, '0')}_${'x'.repeat(56)}`;
      });
      return lines.join('\n') + '\n';
    };

    await writeFile(join(repo, 'big.txt'), makePayload('seed'));
    git(['add', 'big.txt']);
    git(['commit', '-q', '-m', 'seed']);
    const base = git(['rev-parse', 'HEAD']);

    // Build 8 same-subject candidates on dev (~40 KiB diff each -> >320 KiB total if unbounded).
    for (let i = 0; i < 8; i += 1) {
      await writeFile(join(repo, 'big.txt'), makePayload(`dev_${i}`, `target = dev_${i}`));
      git(['add', 'big.txt']);
      git(['commit', '-q', '-m', 'Update big file']);
    }

    // Unmerged pair commit with same subject/file but distinct content.
    const wtMiss = join(root, 'wtMiss');
    git(['worktree', 'add', '--detach', '-q', wtMiss, base]);
    await writeFile(join(wtMiss, 'big.txt'), makePayload('pair_only', 'target = pair_only'));
    git(['add', 'big.txt'], wtMiss);
    git(['commit', '-q', '-m', 'Update big file'], wtMiss);
    const cMiss = git(['rev-parse', 'HEAD'], wtMiss);
    expect(git(['cherry', 'dev', cMiss])).toMatch(/^\+\s+/u);

    // 1. Small byte budget caps peak & retained bytes and evicts old candidates while preserving retention.
    const budgetBytes = 200 * 1024;
    setTier3BranchScanLimitsForTests({ maxRawCacheBytes: budgetBytes });
    const cache = createTaskPairBranchPatchCache();
    resetTaskPairCommitCacheForTests();
    expect(await listTaskPairCommitsNotInAnyBranch(wtMiss, base, { cache })).toEqual([cMiss]);
    const stats1 = getTier3RawCacheStatsForTests(cache);
    expect(stats1.maxBytes).toBe(budgetBytes);
    expect(stats1.peakBytes).toBeLessThanOrEqual(budgetBytes);
    expect(stats1.cachedBytes).toBeLessThanOrEqual(budgetBytes);
    expect(stats1.inFlightBytes).toBe(0);
    expect(stats1.evictions).toBeGreaterThan(0);

    // 2. Repeated scan of the same pair commit with a larger budget reuses cached entries (`hits > 0`).
    setTier3BranchScanLimitsForTests({ maxRawCacheBytes: 4 * 1024 * 1024 });
    const hitCache = createTaskPairBranchPatchCache();
    resetTaskPairCommitCacheForTests();
    expect(await listTaskPairCommitsNotInAnyBranch(wtMiss, base, { cache: hitCache })).toEqual([cMiss]);
    const wtMiss2 = join(root, 'wtMiss2');
    git(['worktree', 'add', '--detach', '-q', wtMiss2, base]);
    // Distinct payload ensures a distinct commit SHA even within the same second so it enters Tier-3 (not worktreeResultCache).
    await writeFile(join(wtMiss2, 'big.txt'), makePayload('pair_only_2', 'target = pair_only_2'));
    git(['add', 'big.txt'], wtMiss2);
    const distinctAuthorDate = new Date((Number(git(['show', '-s', '--format=%at', cMiss])) + 60) * 1000).toISOString();
    git(['commit', '-q', '--date', distinctAuthorDate, '-m', 'Update big file'], wtMiss2);
    const cMiss2 = git(['rev-parse', 'HEAD'], wtMiss2);
    expect(cMiss2).not.toBe(cMiss);
    expect(await listTaskPairCommitsNotInAnyBranch(wtMiss2, base, { cache: hitCache })).toEqual([cMiss2]);
    const hitStats = getTier3RawCacheStatsForTests(hitCache);
    expect(hitStats.hits).toBeGreaterThan(0);
    expect(hitStats.peakBytes).toBeLessThanOrEqual(4 * 1024 * 1024);
    expect(hitStats.inFlightBytes).toBe(0);

    // 3. Budget too small for pair + candidate fails safe and retains even a REAL shifted-context cherry-pick.
    const smallFile = 'shifted.txt';
    await writeFile(join(repo, smallFile), Array.from({ length: 400 }, (_, i) => `s_${String(i).padStart(3, '0')}_${'y'.repeat(40)}`).join('\n') + '\n');
    git(['add', smallFile]);
    git(['commit', '-q', '-m', 'small seed']);
    const sBase = git(['rev-parse', 'HEAD']);
    const wtMatch = join(root, 'wtMatch');
    git(['worktree', 'add', '--detach', '-q', wtMatch, sBase]);
    const sPairLines = Array.from({ length: 400 }, (_, i) => (i === 200 ? 'line 200 updated' : `s_${String(i).padStart(3, '0')}_${'y'.repeat(40)}`));
    await writeFile(join(wtMatch, smallFile), sPairLines.join('\n') + '\n');
    git(['add', smallFile], wtMatch);
    git(['commit', '-q', '-m', 'Update shifted line'], wtMatch);
    const cMatch = git(['rev-parse', 'HEAD'], wtMatch);

    const sDevShift = Array.from({ length: 400 }, (_, i) => (i === 198 || i === 199 ? `ctx_shifted_${i}` : `s_${String(i).padStart(3, '0')}_${'y'.repeat(40)}`));
    await writeFile(join(repo, smallFile), sDevShift.join('\n') + '\n');
    git(['add', smallFile]);
    git(['commit', '-q', '-m', 'Shift context']);
    const sDevMatch = [...sDevShift];
    sDevMatch[200] = 'line 200 updated';
    await writeFile(join(repo, smallFile), sDevMatch.join('\n') + '\n');
    git(['add', smallFile]);
    git(['commit', '-q', '-m', 'Update shifted line']);
    expect(git(['cherry', 'dev', cMatch])).toMatch(/^\+\s+/u);

    // Fits normally -> [].
    setTier3BranchScanLimitsForTests({ maxRawCacheBytes: 256 * 1024 });
    const okCache = createTaskPairBranchPatchCache();
    resetTaskPairCommitCacheForTests();
    expect(await listTaskPairCommitsNotInAnyBranch(wtMatch, sBase, { cache: okCache })).toEqual([]);
    expect(getTier3RawCacheStatsForTests(okCache).inFlightBytes).toBe(0);

    // Tiny budget (200 bytes) rejects raw patch buffering -> safely retains [cMatch] without exceeding budget.
    setTier3BranchScanLimitsForTests({ maxRawCacheBytes: 200 });
    const tinyCache = createTaskPairBranchPatchCache();
    resetTaskPairCommitCacheForTests();
    expect(await listTaskPairCommitsNotInAnyBranch(wtMatch, sBase, { cache: tinyCache })).toEqual([cMatch]);
    const tinyStats = getTier3RawCacheStatsForTests(tinyCache);
    expect(tinyStats.peakBytes).toBeLessThanOrEqual(200);
    expect(tinyStats.inFlightBytes).toBe(0);
    expect(tinyStats.budgetRejections).toBeGreaterThan(0);

    // 4. Over-budget abort with queued stdout data/close events MUST release all inFlightBytes
    // so subsequent candidates using the same sweep cache can still match shifted-context cherry-picks.
    const abortRoot = await makeRoot('supervision-tier3-abort-');
    const abortRepo = join(abortRoot, 'repo');
    await mkdir(abortRepo, { recursive: true });
    const agit = (args: string[], cwd = abortRepo) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    agit(['init', '-q', '-b', 'dev']);
    agit(['config', 'user.email', 'gc@example.test']);
    agit(['config', 'user.name', 'GC Test']);
    const makeSized = (sizeBytes: number, prefix: string) => {
      const lineLen = 100;
      const count = Math.ceil(sizeBytes / lineLen);
      return Array.from({ length: count }, (_, i) => `${prefix}_${String(i).padStart(5, '0')}_`.padEnd(lineLen - 1, 'z')).join('\n') + '\n';
    };
    await writeFile(join(abortRepo, 'large.txt'), makeSized(150 * 1024, 'base'));
    agit(['add', 'large.txt']);
    agit(['commit', '-q', '-m', 'large seed']);
    const aBase = agit(['rev-parse', 'HEAD']);

    const wtAbortPair = join(abortRoot, 'wtAbortPair');
    agit(['worktree', 'add', '--detach', '-q', wtAbortPair, aBase]);
    await writeFile(join(wtAbortPair, 'large.txt'), makeSized(150 * 1024, 'pair'));
    agit(['add', 'large.txt'], wtAbortPair);
    agit(['commit', '-q', '-m', 'Update large file'], wtAbortPair);
    const cAbortPair = agit(['rev-parse', 'HEAD'], wtAbortPair);

    await writeFile(join(abortRepo, 'large.txt'), makeSized(350 * 1024, 'dev'));
    agit(['add', 'large.txt']);
    agit(['commit', '-q', '-m', 'Update large file']);

    // Also add a small real shifted-context cherry-pick in the same repo.
    const aSmall = 'small.txt';
    await writeFile(join(abortRepo, aSmall), Array.from({ length: 20 }, (_, i) => `row ${i}`).join('\n') + '\n');
    agit(['add', aSmall]);
    agit(['commit', '-q', '-m', 'small seed']);
    const aSmallBase = agit(['rev-parse', 'HEAD']);
    const wtSmallMatch = join(abortRoot, 'wtSmallMatch');
    agit(['worktree', 'add', '--detach', '-q', wtSmallMatch, aSmallBase]);
    await writeFile(join(wtSmallMatch, aSmall), Array.from({ length: 20 }, (_, i) => (i === 10 ? 'row 10 merged' : `row ${i}`)).join('\n') + '\n');
    agit(['add', aSmall], wtSmallMatch);
    agit(['commit', '-q', '-m', 'Merge small edit'], wtSmallMatch);
    const cSmallMatch = agit(['rev-parse', 'HEAD'], wtSmallMatch);
    await writeFile(join(abortRepo, aSmall), Array.from({ length: 20 }, (_, i) => (i === 8 || i === 9 ? `row ${i} shifted` : `row ${i}`)).join('\n') + '\n');
    agit(['add', aSmall]);
    agit(['commit', '-q', '-m', 'Shift small context']);
    await writeFile(join(abortRepo, aSmall), Array.from({ length: 20 }, (_, i) => (i === 8 || i === 9 ? `row ${i} shifted` : i === 10 ? 'row 10 merged' : `row ${i}`)).join('\n') + '\n');
    agit(['add', aSmall]);
    agit(['commit', '-q', '-m', 'Merge small edit']);
    expect(agit(['cherry', 'dev', cSmallMatch])).toMatch(/^\+\s+/u);

    for (const budget of [350 * 1024, 390 * 1024]) {
      setTier3BranchScanLimitsForTests({ maxRawCacheBytes: budget });
      const abortCache = createTaskPairBranchPatchCache();
      resetTaskPairCommitCacheForTests();
      expect(await listTaskPairCommitsNotInAnyBranch(wtAbortPair, aBase, { cache: abortCache })).toEqual([cAbortPair]);
      await new Promise((resolve) => setTimeout(resolve, 100));
      const abortStats = getTier3RawCacheStatsForTests(abortCache);
      expect(abortStats.inFlightBytes).toBe(0);
      expect(abortStats.cachedBytes).toBeLessThanOrEqual(budget);
      expect(abortStats.peakBytes).toBeLessThanOrEqual(budget);
      // Same cache must still have quota to recognize the real shifted-context cherry-pick.
      expect(await listTaskPairCommitsNotInAnyBranch(wtSmallMatch, aSmallBase, { cache: abortCache })).toEqual([]);
      const afterStats = getTier3RawCacheStatsForTests(abortCache);
      expect(afterStats.inFlightBytes).toBe(0);
      expect(afterStats.peakBytes).toBeLessThanOrEqual(budget);
    }
    setTier3BranchScanLimitsForTests(undefined);
  });

  it('checks primary integration refs first in Tier-3 so stale branches past maxCommits do not block origin/dev matches', async () => {
    const root = await makeRoot('supervision-tier3-primary-first-');
    const repo = join(root, 'repo');
    await mkdir(repo, { recursive: true });
    const git = (args: string[], cwd = repo) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    git(['init', '-q', '-b', 'dev']);
    git(['config', 'user.email', 'gc@example.test']);
    git(['config', 'user.name', 'GC Test']);

    const targetFile = 'target.txt';
    await writeFile(join(repo, targetFile), Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n') + '\n');
    git(['add', targetFile]);
    git(['commit', '-q', '-m', 'seed']);
    const base = git(['rev-parse', 'HEAD']);

    // Build two pair worktrees whose edits are cherry-picked onto origin/dev with shifted context (git cherry = `+`).
    const makePairEdit = async (name: string, lineIdx: number, content: string, subject: string) => {
      const wt = join(root, name);
      git(['worktree', 'add', '--detach', '-q', wt, base]);
      await writeFile(
        join(wt, targetFile),
        Array.from({ length: 20 }, (_, i) => (i === lineIdx ? content : `line ${i}`)).join('\n') + '\n',
      );
      git(['add', targetFile], wt);
      git(['commit', '-q', '-m', subject], wt);
      return { wt, sha: git(['rev-parse', 'HEAD'], wt) };
    };
    const p1 = await makePairEdit('wtPrimary1', 10, 'line 10 merged', 'fix: merged line 10');
    const p2 = await makePairEdit('wtPrimary2', 15, 'line 15 merged', 'fix: merged line 15');

    // Also build a genuinely unmerged pair commit (absent from origin/dev and stale branches).
    const pUnmerged = await makePairEdit('wtUnmerged', 18, 'line 18 unmerged', 'fix: never merged');

    // Move dev (and origin/dev) by 3 commits (<= maxCommits 5): context shift + two shifted-context cherry-picks.
    await writeFile(
      join(repo, targetFile),
      Array.from({ length: 20 }, (_, i) => (i === 8 || i === 9 || i === 13 || i === 14 ? `line ${i} moved` : `line ${i}`)).join('\n') + '\n',
    );
    git(['add', targetFile]);
    git(['commit', '-q', '-m', 'shift context']);
    await writeFile(
      join(repo, targetFile),
      Array.from({ length: 20 }, (_, i) => {
        if (i === 8 || i === 9 || i === 13 || i === 14) return `line ${i} moved`;
        if (i === 10) return 'line 10 merged';
        return `line ${i}`;
      }).join('\n') + '\n',
    );
    git(['add', targetFile]);
    git(['commit', '-q', '-m', 'fix: merged line 10']);
    await writeFile(
      join(repo, targetFile),
      Array.from({ length: 20 }, (_, i) => {
        if (i === 8 || i === 9 || i === 13 || i === 14) return `line ${i} moved`;
        if (i === 10) return 'line 10 merged';
        if (i === 15) return 'line 15 merged';
        return `line ${i}`;
      }).join('\n') + '\n',
    );
    git(['add', targetFile]);
    git(['commit', '-q', '-m', 'fix: merged line 15']);
    const devTip = git(['rev-parse', 'HEAD']);
    git(['update-ref', 'refs/remotes/origin/dev', devTip]);
    // Keep only origin/dev as the primary ref (delete local dev head to mirror remote-only origin/dev check).
    git(['checkout', '-q', '--detach', devTip]);
    git(['branch', '-D', 'dev']);

    expect(git(['cherry', 'refs/remotes/origin/dev', p1.sha])).toMatch(/^\+\s+/u);
    expect(git(['cherry', 'refs/remotes/origin/dev', p2.sha])).toMatch(/^\+\s+/u);

    // Create unrelated non-ephemeral stale branch with 7 commits (> maxCommits 5) so combined scan MUST truncate.
    git(['branch', 'stale/old', base]);
    const wtStale = join(root, 'wtStale');
    git(['worktree', 'add', '-q', wtStale, 'stale/old']);
    for (let i = 0; i < 7; i += 1) {
      await writeFile(join(wtStale, `stale-${i}.txt`), `stale ${i}\n`);
      git(['add', `stale-${i}.txt`], wtStale);
      git(['commit', '-q', '-m', `stale commit ${i}`], wtStale);
    }

    // Create partial branch holding commit B of a 2-commit pair whose commit A is on origin/dev.
    const wtPartial = join(root, 'wtPartial');
    git(['worktree', 'add', '--detach', '-q', wtPartial, base]);
    await writeFile(
      join(wtPartial, targetFile),
      Array.from({ length: 20 }, (_, i) => (i === 10 ? 'line 10 merged' : `line ${i}`)).join('\n') + '\n',
    );
    git(['add', targetFile], wtPartial);
    git(['commit', '-q', '-m', 'fix: merged line 10'], wtPartial);
    const cPartialA = git(['rev-parse', 'HEAD'], wtPartial);
    await writeFile(join(wtPartial, 'only-feature.txt'), 'feature only\n');
    git(['add', 'only-feature.txt'], wtPartial);
    git(['commit', '-q', '-m', 'feat: partial only'], wtPartial);
    const cPartialOnly = git(['rev-parse', 'HEAD'], wtPartial);
    git(['branch', 'feature/partial', base]);
    const wtFeatPartial = join(root, 'wtFeatPartial');
    git(['worktree', 'add', '-q', wtFeatPartial, 'feature/partial']);
    git(['cherry-pick', cPartialOnly], wtFeatPartial);

    setTier3BranchScanLimitsForTests({ maxCommits: 5 });
    // Sanity check: combined non-ephemeral commit count exceeds maxCommits=5 while origin/dev is <= 5.
    expect(Number.parseInt(git(['rev-list', '--count', '--no-merges', '--branches', '--remotes', '--not', base]), 10)).toBeGreaterThan(5);
    expect(Number.parseInt(git(['rev-list', '--count', '--no-merges', 'refs/remotes/origin/dev', '--not', base]), 10)).toBeLessThanOrEqual(5);

    // 1. Multi-worktree sweep reuses the cached primaryRefs index (only 1 `log --stdin` call, no stale-branch scan).
    const scanCalls: string[][] = [];
    setTaskPairGitObserverForTests((ev) => {
      if (ev.phase === 'start' && ev.subcommand === 'log' && ev.args.includes('--stdin')) {
        scanCalls.push([...ev.args]);
      }
    });
    const sweepCache = createTaskPairBranchPatchCache();
    sweepCache.registerWorktreeBase(p1.wt, base);
    sweepCache.registerWorktreeBase(p2.wt, base);
    resetTaskPairCommitCacheForTests();
    const [res1, res2] = await Promise.all([
      listTaskPairCommitsNotInAnyBranch(p1.wt, base, { cache: sweepCache }),
      listTaskPairCommitsNotInAnyBranch(p2.wt, base, { cache: sweepCache }),
    ]);
    expect(res1).toEqual([]);
    expect(res2).toEqual([]);
    expect(scanCalls).toHaveLength(1);
    setTaskPairGitObserverForTests(undefined);

    // 2. Genuinely unmerged commit is still retained (fail-safe preserved when stale branch truncates).
    resetTaskPairCommitCacheForTests();
    expect(await listTaskPairCommitsNotInAnyBranch(pUnmerged.wt, base)).toEqual([pUnmerged.sha]);

    // 3. Single-branch full-coverage invariant: commit A on origin/dev + commit B only on feature/partial -> MUST NOT return [].
    // (Tier-2 matches commit B on feature/partial leaving [cPartialA]; Stage 1 checks origin/dev which misses commit B.)
    resetTaskPairCommitCacheForTests();
    expect(await listTaskPairCommitsNotInAnyBranch(wtPartial, base)).toEqual([cPartialA]);

    // 4. When origin/dev itself exceeds maxCommits (> 5) and no other branch covers the commit, MUST fail safe and retain.
    for (let i = 0; i < 4; i += 1) {
      await writeFile(join(repo, `dev-extra-${i}.txt`), `extra ${i}\n`);
      git(['add', `dev-extra-${i}.txt`]);
      git(['commit', '-q', '-m', `dev extra ${i}`]);
    }
    git(['update-ref', 'refs/remotes/origin/dev', git(['rev-parse', 'HEAD'])]);
    expect(Number.parseInt(git(['rev-list', '--count', '--no-merges', 'refs/remotes/origin/dev', '--not', base]), 10)).toBeGreaterThan(5);
    resetTaskPairCommitCacheForTests();
    expect(await listTaskPairCommitsNotInAnyBranch(p1.wt, base)).toEqual([p1.sha]);

    setTier3BranchScanLimitsForTests(undefined);
  });

  it('retries primary tips individually on truncation and preserves all refs in Tier-3 full fallback', async () => {
    const targetFile = 'target.txt';
    setTier3BranchScanLimitsForTests({ maxCommits: 5 });

    // 5. Stale local `dev` (> maxCommits) MUST NOT truncate healthy `origin/dev` (<= maxCommits) containing real cherry-pick.
    const staleDevRoot = await makeRoot('supervision-tier3-stale-dev-');
    const sdRepo = join(staleDevRoot, 'repo');
    await mkdir(sdRepo, { recursive: true });
    const sdgit = (args: string[], cwd = sdRepo) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    sdgit(['init', '-q', '-b', 'dev']);
    sdgit(['config', 'user.email', 'gc@example.test']);
    sdgit(['config', 'user.name', 'GC Test']);
    await writeFile(join(sdRepo, targetFile), Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n') + '\n');
    sdgit(['add', targetFile]);
    sdgit(['commit', '-q', '-m', 'seed']);
    const sdBase = sdgit(['rev-parse', 'HEAD']);

    const wtSdPair = join(staleDevRoot, 'wtSdPair');
    sdgit(['worktree', 'add', '--detach', '-q', wtSdPair, sdBase]);
    await writeFile(
      join(wtSdPair, targetFile),
      Array.from({ length: 20 }, (_, i) => (i === 10 ? 'line 10 sd merged' : `line ${i}`)).join('\n') + '\n',
    );
    sdgit(['add', targetFile], wtSdPair);
    sdgit(['commit', '-q', '-m', 'fix: sd merged'], wtSdPair);
    const sdPairSha = sdgit(['rev-parse', 'HEAD'], wtSdPair);

    // origin/dev has only 2 commits (<= 5): context shift + shifted-context cherry-pick.
    const wtSdOrigin = join(staleDevRoot, 'wtSdOrigin');
    sdgit(['worktree', 'add', '--detach', '-q', wtSdOrigin, sdBase]);
    await writeFile(
      join(wtSdOrigin, targetFile),
      Array.from({ length: 20 }, (_, i) => (i === 8 || i === 9 ? `line ${i} shifted` : `line ${i}`)).join('\n') + '\n',
    );
    sdgit(['add', targetFile], wtSdOrigin);
    sdgit(['commit', '-q', '-m', 'shift context'], wtSdOrigin);
    await writeFile(
      join(wtSdOrigin, targetFile),
      Array.from({ length: 20 }, (_, i) => (i === 8 || i === 9 ? `line ${i} shifted` : i === 10 ? 'line 10 sd merged' : `line ${i}`)).join('\n') + '\n',
    );
    sdgit(['add', targetFile], wtSdOrigin);
    sdgit(['commit', '-q', '-m', 'fix: sd merged'], wtSdOrigin);
    const sdOriginTip = sdgit(['rev-parse', 'HEAD'], wtSdOrigin);
    sdgit(['update-ref', 'refs/remotes/origin/dev', sdOriginTip]);
    expect(sdgit(['cherry', 'refs/remotes/origin/dev', sdPairSha])).toMatch(/^\+\s+/u);

    // Local `dev` diverges from base with 6 commits (> 5), pushing combined primary tips to 8 > 5.
    for (let i = 0; i < 6; i += 1) {
      await writeFile(join(sdRepo, `stale-dev-${i}.txt`), `stale ${i}\n`);
      sdgit(['add', `stale-dev-${i}.txt`]);
      sdgit(['commit', '-q', '-m', `stale dev ${i}`]);
    }
    expect(Number.parseInt(sdgit(['rev-list', '--count', '--no-merges', 'refs/heads/dev', '--not', sdBase]), 10)).toBe(6);
    expect(Number.parseInt(sdgit(['rev-list', '--count', '--no-merges', 'refs/remotes/origin/dev', '--not', sdBase]), 10)).toBe(2);
    expect(Number.parseInt(sdgit(['rev-list', '--count', '--no-merges', '--branches', '--remotes', '--not', sdBase]), 10)).toBe(8);
    resetTaskPairCommitCacheForTests();
    expect(await listTaskPairCommitsNotInAnyBranch(wtSdPair, sdBase)).toEqual([]);

    // 6. Full-branch fallback MUST include primary refs so when primary (6) and full (8) both exceed maxCommits (5),
    // a small non-primary branch `release/covered` (2) does NOT bypass full-branch truncation fail-safe.
    const fbRoot = await makeRoot('supervision-tier3-full-fallback-');
    const fbRepo = join(fbRoot, 'repo');
    await mkdir(fbRepo, { recursive: true });
    const fbgit = (args: string[], cwd = fbRepo) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    fbgit(['init', '-q', '-b', 'dev']);
    fbgit(['config', 'user.email', 'gc@example.test']);
    fbgit(['config', 'user.name', 'GC Test']);
    await writeFile(join(fbRepo, targetFile), Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n') + '\n');
    fbgit(['add', targetFile]);
    fbgit(['commit', '-q', '-m', 'seed']);
    const fbBase = fbgit(['rev-parse', 'HEAD']);

    const wtFbPair = join(fbRoot, 'wtFbPair');
    fbgit(['worktree', 'add', '--detach', '-q', wtFbPair, fbBase]);
    await writeFile(
      join(wtFbPair, targetFile),
      Array.from({ length: 20 }, (_, i) => (i === 10 ? 'line 10 fb' : `line ${i}`)).join('\n') + '\n',
    );
    fbgit(['add', targetFile], wtFbPair);
    fbgit(['commit', '-q', '-m', 'fix: fb edit'], wtFbPair);
    const fbPairSha = fbgit(['rev-parse', 'HEAD'], wtFbPair);

    // Primary `origin/dev` has 6 commits (> 5) without the edit.
    for (let i = 0; i < 6; i += 1) {
      await writeFile(join(fbRepo, `fb-dev-${i}.txt`), `dev ${i}\n`);
      fbgit(['add', `fb-dev-${i}.txt`]);
      fbgit(['commit', '-q', '-m', `fb dev ${i}`]);
    }
    fbgit(['update-ref', 'refs/remotes/origin/dev', fbgit(['rev-parse', 'HEAD'])]);
    fbgit(['checkout', '-q', '--detach', fbgit(['rev-parse', 'HEAD'])]);
    fbgit(['branch', '-D', 'dev']);

    // `release/covered` alone has 2 commits (<= 5) with real shifted-context cherry-pick; total across all refs is 8 > 5.
    fbgit(['branch', 'release/covered', fbBase]);
    const wtFbRel = join(fbRoot, 'wtFbRel');
    fbgit(['worktree', 'add', '-q', wtFbRel, 'release/covered']);
    await writeFile(
      join(wtFbRel, targetFile),
      Array.from({ length: 20 }, (_, i) => (i === 8 || i === 9 ? `line ${i} shifted` : `line ${i}`)).join('\n') + '\n',
    );
    fbgit(['add', targetFile], wtFbRel);
    fbgit(['commit', '-q', '-m', 'rel shift'], wtFbRel);
    await writeFile(
      join(wtFbRel, targetFile),
      Array.from({ length: 20 }, (_, i) => (i === 8 || i === 9 ? `line ${i} shifted` : i === 10 ? 'line 10 fb' : `line ${i}`)).join('\n') + '\n',
    );
    fbgit(['add', targetFile], wtFbRel);
    fbgit(['commit', '-q', '-m', 'fix: fb edit'], wtFbRel);
    expect(fbgit(['cherry', 'release/covered', fbPairSha])).toMatch(/^\+\s+/u);
    expect(Number.parseInt(fbgit(['rev-list', '--count', '--no-merges', '--branches', '--remotes', '--not', fbBase]), 10)).toBe(8);
    resetTaskPairCommitCacheForTests();
    expect(await listTaskPairCommitsNotInAnyBranch(wtFbPair, fbBase)).toEqual([fbPairSha]);

    // 7. Primary ref moving away mid-scan while a non-primary alias `release/covered` stays at the same
    // integrated snapshot tip: Stage 2 full `integrationRefs` fallback MUST still match [].
    const aliasRoot = await makeRoot('supervision-tier3-alias-move-');
    const alRepo = join(aliasRoot, 'repo');
    await mkdir(alRepo, { recursive: true });
    const algit = (args: string[], cwd = alRepo) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    algit(['init', '-q', '-b', 'dev']);
    algit(['config', 'user.email', 'gc@example.test']);
    algit(['config', 'user.name', 'GC Test']);
    await writeFile(join(alRepo, targetFile), Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n') + '\n');
    algit(['add', targetFile]);
    algit(['commit', '-q', '-m', 'seed']);
    const alBase = algit(['rev-parse', 'HEAD']);

    const wtAlPair = join(aliasRoot, 'wtAlPair');
    algit(['worktree', 'add', '--detach', '-q', wtAlPair, alBase]);
    await writeFile(
      join(wtAlPair, targetFile),
      Array.from({ length: 20 }, (_, i) => (i === 10 ? 'line 10 alias' : `line ${i}`)).join('\n') + '\n',
    );
    algit(['add', targetFile], wtAlPair);
    algit(['commit', '-q', '-m', 'fix: alias edit'], wtAlPair);
    const alPairSha = algit(['rev-parse', 'HEAD'], wtAlPair);

    // Build an unrelated tip for origin/dev to move to during Stage 1.
    const wtAlOther = join(aliasRoot, 'wtAlOther');
    algit(['worktree', 'add', '--detach', '-q', wtAlOther, alBase]);
    await writeFile(join(wtAlOther, 'other.txt'), 'moved away\n');
    algit(['add', 'other.txt'], wtAlOther);
    algit(['commit', '-q', '-m', 'unrelated tip'], wtAlOther);
    const alMovedTip = algit(['rev-parse', 'HEAD'], wtAlOther);

    // Integrated tip with context shift + shifted-context cherry-pick; both origin/dev and release/covered point here initially.
    await writeFile(
      join(alRepo, targetFile),
      Array.from({ length: 20 }, (_, i) => (i === 8 || i === 9 ? `line ${i} shifted` : `line ${i}`)).join('\n') + '\n',
    );
    algit(['add', targetFile]);
    algit(['commit', '-q', '-m', 'alias shift']);
    await writeFile(
      join(alRepo, targetFile),
      Array.from({ length: 20 }, (_, i) => (i === 8 || i === 9 ? `line ${i} shifted` : i === 10 ? 'line 10 alias' : `line ${i}`)).join('\n') + '\n',
    );
    algit(['add', targetFile]);
    algit(['commit', '-q', '-m', 'fix: alias edit']);
    const alIntegratedTip = algit(['rev-parse', 'HEAD']);
    algit(['update-ref', 'refs/remotes/origin/dev', alIntegratedTip]);
    algit(['branch', 'release/covered', alIntegratedTip]);
    algit(['checkout', '-q', '--detach', alIntegratedTip]);
    algit(['branch', '-D', 'dev']);
    expect(algit(['cherry', 'refs/remotes/origin/dev', alPairSha])).toMatch(/^\+\s+/u);

    let movedOriginDev = false;
    setTaskPairGitObserverForTests((ev) => {
      if (!movedOriginDev && ev.phase === 'start' && ev.subcommand === 'log' && ev.args.includes('--stdin')) {
        movedOriginDev = true;
        algit(['update-ref', 'refs/remotes/origin/dev', alMovedTip]);
      }
    });
    resetTaskPairCommitCacheForTests();
    const aliasRes = await listTaskPairCommitsNotInAnyBranch(wtAlPair, alBase);
    setTaskPairGitObserverForTests(undefined);
    expect(movedOriginDev).toBe(true);
    expect(aliasRes).toEqual([]);

    setTier3BranchScanLimitsForTests(undefined);
  });

  it('uses 0ms retention for cancelled task pairs in resolveTaskPairWorktree', async () => {
    const { taskPairWorkspaceRetentionMs } = await import('../../shared/task-pair.js');
    const now = Date.now();
    expect(taskPairWorkspaceRetentionMs({
      status: 'cancelled',
      workspace: { kind: 'worktree', path: '/tmp/w', base: 'a'.repeat(40), status: 'ended', createdAt: now, endedAt: now },
    })).toBe(0);
    expect(taskPairWorkspaceRetentionMs({
      status: 'done',
      workspace: { kind: 'worktree', path: '/tmp/w', base: 'a'.repeat(40), status: 'ended', createdAt: now, endedAt: now },
    }, 5_000)).toBe(5_000);
    expect(taskPairWorkspaceRetentionMs({
      status: 'done',
      workspace: { kind: 'dir', path: '/tmp/d', status: 'ended', createdAt: now, endedAt: now },
    }, 5_000)).toBe(48 * 60 * 60_000);
  });
});
