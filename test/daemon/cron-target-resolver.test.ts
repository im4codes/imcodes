import { describe, expect, it, vi } from 'vitest';
import {
  cronSessionBelongsToProject,
  resolveCronTargetForProject,
  type CronTargetSessionRecord,
} from '../../src/daemon/cron-target-resolver.js';
import { createMemoryMcpToolHandlers } from '../../src/daemon/memory-mcp-tools.js';
import { MCP_ERROR_REASONS } from '../../shared/memory-mcp-errors.js';
import { MEMORY_MCP_TOOL_NAMES } from '../../shared/memory-mcp-contracts.js';
import { EXECUTION_CLONE_KIND } from '../../shared/execution-clone.js';
import type { SessionRecord } from '../../src/store/session-store.js';

function makeSession(overrides: Partial<SessionRecord>): SessionRecord {
  return {
    name: 'deck_myproj_brain',
    projectName: 'myproj',
    role: 'brain',
    agentType: 'claude-code',
    projectDir: '/tmp/myproj',
    state: 'idle',
    restarts: 0,
    restartTimestamps: [],
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

const baseSessions: CronTargetSessionRecord[] = [
  makeSession({ name: 'deck_myproj_brain', projectName: 'myproj', role: 'brain', agentType: 'claude-code' }),
  makeSession({ name: 'deck_myproj_w1', projectName: 'myproj', role: 'w1', agentType: 'codex-sdk' }),
  makeSession({ name: 'deck_myproj_w2', projectName: 'myproj', role: 'w2', agentType: 'shell' }),
  makeSession({ name: 'deck_my_proj_w1', projectName: 'my_proj', role: 'w1', agentType: 'codex-sdk' }),
  makeSession({ name: 'deck_sub_w1', projectName: 'myproj', role: 'w1', agentType: 'agy-sdk', parentSession: 'deck_myproj_brain' }),
  makeSession({ name: 'deck_sub_shell', projectName: 'myproj', role: 'w1', agentType: 'shell', parentSession: 'deck_myproj_brain' }),
  makeSession({ name: 'deck_sub_script', projectName: 'myproj', role: 'w1', agentType: 'script', parentSession: 'deck_myproj_brain' }),
  makeSession({
    name: 'deck_sub_clone',
    projectName: 'myproj',
    role: 'w1',
    agentType: 'codex-sdk',
    parentSession: 'deck_myproj_brain',
    executionCloneMetadata: {
      kind: EXECUTION_CLONE_KIND,
      parentSession: 'deck_myproj_brain',
      parentRunId: 'run-1',
      parentStage: 'generic_execution',
      cleanupState: 'active',
      createdAt: 1,
    },
  }),
  makeSession({ name: 'deck_other_brain', projectName: 'other', role: 'brain', agentType: 'claude-code' }),
  makeSession({ name: 'deck_sub_other', projectName: 'other', role: 'w1', agentType: 'codex-sdk', parentSession: 'deck_other_brain' }),
];

describe('resolveCronTargetForProject', () => {
  it('normalizes same-project main session names (including underscore projects) to role + null', () => {
    expect(resolveCronTargetForProject({
      projectName: 'myproj',
      hasTargetSessionName: true,
      targetSessionName: 'deck_myproj_brain',
      actionType: 'command',
      sessions: baseSessions,
      isCreate: true,
    })).toEqual({ ok: true, targetRole: 'brain', targetSessionName: null });

    expect(resolveCronTargetForProject({
      projectName: 'my_proj',
      hasTargetSessionName: true,
      targetSessionName: 'deck_my_proj_w1',
      actionType: 'command',
      sessions: baseSessions,
      isCreate: true,
    })).toEqual({ ok: true, targetRole: 'w1', targetSessionName: null });
  });

  it('keeps same-project sub-session targets and preserves explicit null on update', () => {
    expect(resolveCronTargetForProject({
      projectName: 'myproj',
      hasTargetSessionName: true,
      targetSessionName: 'deck_sub_w1',
      actionType: 'command',
      sessions: baseSessions,
      isCreate: true,
    })).toEqual({ ok: true, targetRole: 'brain', targetSessionName: 'deck_sub_w1' });

    expect(resolveCronTargetForProject({
      projectName: 'myproj',
      targetRole: 'w1',
      hasTargetSessionName: true,
      targetSessionName: null,
      actionType: 'command',
      sessions: baseSessions,
      isCreate: false,
    })).toEqual({ ok: true, targetRole: 'w1', targetSessionName: null });
  });

  it('fails closed for cross-project, clone, shell/script, missing, conflicting, and invalid targets', () => {
    expect(resolveCronTargetForProject({
      projectName: 'myproj',
      hasTargetSessionName: true,
      targetSessionName: 'deck_other_brain',
      actionType: 'command',
      sessions: baseSessions,
      isCreate: true,
    })).toMatchObject({ ok: false, reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN });

    expect(resolveCronTargetForProject({
      projectName: 'myproj',
      hasTargetSessionName: true,
      targetSessionName: 'deck_sub_other',
      actionType: 'command',
      sessions: baseSessions,
      isCreate: true,
    })).toMatchObject({ ok: false, reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN });

    expect(resolveCronTargetForProject({
      projectName: 'myproj',
      hasTargetSessionName: true,
      targetSessionName: 'deck_sub_clone',
      actionType: 'command',
      sessions: baseSessions,
      isCreate: true,
    })).toMatchObject({ ok: false, reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN });

    for (const rawTarget of ['deck_sub_shell', 'deck_sub_script', 'deck_myproj_w2']) {
      expect(resolveCronTargetForProject({
        projectName: 'myproj',
        hasTargetSessionName: true,
        targetSessionName: rawTarget,
        actionType: 'command',
        sessions: baseSessions,
        isCreate: true,
      })).toMatchObject({ ok: false, reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN });
    }

    expect(resolveCronTargetForProject({
      projectName: 'myproj',
      hasTargetSessionName: true,
      targetSessionName: 'deck_sub_missing',
      actionType: 'command',
      sessions: baseSessions,
      isCreate: true,
    })).toMatchObject({ ok: false, reason: MCP_ERROR_REASONS.VALIDATION_FAILED });

    expect(resolveCronTargetForProject({
      projectName: 'myproj',
      hasTargetSessionName: true,
      targetSessionName: 'not-a-session',
      actionType: 'command',
      sessions: baseSessions,
      isCreate: true,
    })).toMatchObject({ ok: false, reason: MCP_ERROR_REASONS.VALIDATION_FAILED });

    expect(resolveCronTargetForProject({
      projectName: 'myproj',
      targetRole: 'w1',
      hasTargetSessionName: true,
      targetSessionName: 'deck_myproj_brain',
      actionType: 'command',
      sessions: baseSessions,
      isCreate: true,
    })).toMatchObject({ ok: false, reason: MCP_ERROR_REASONS.VALIDATION_FAILED });

    expect(resolveCronTargetForProject({
      projectName: 'myproj',
      hasTargetSessionName: true,
      targetSessionName: 'deck_sub_w1',
      actionType: 'command',
      hasPreCheck: true,
      isParticipantTurn: true,
      sessions: baseSessions,
      isCreate: true,
    })).toMatchObject({ ok: false, reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN });

    expect(resolveCronTargetForProject({
      projectName: 'myproj',
      hasTargetSessionName: false,
      actionType: 'command',
      existingTarget: { targetRole: 'brain', targetSessionName: 'deck_sub_shell' },
      sessions: baseSessions,
      isCreate: false,
    })).toMatchObject({ ok: false, reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN });
  });

  it('distinguishes sub_-prefixed project main sessions from real sub-sessions using parent relationship', () => {
    const subProjSessions: CronTargetSessionRecord[] = [
      makeSession({ name: 'deck_sub_tools_brain', projectName: 'sub_tools', role: 'brain', agentType: 'claude-code' }),
      makeSession({ name: 'deck_sub_tools_w2', projectName: 'sub_tools', role: 'w2', agentType: 'codex-sdk' }),
      makeSession({ name: 'deck_sub_real', projectName: 'sub_tools', role: 'w1', agentType: 'agy-sdk', parentSession: 'deck_sub_tools_brain' }),
      makeSession({ name: 'deck_sub_w1', projectName: 'myproj', role: 'w1', agentType: 'agy-sdk' }),
    ];

    expect(resolveCronTargetForProject({
      projectName: 'sub_tools',
      hasTargetSessionName: true,
      targetSessionName: 'deck_sub_tools_w2',
      actionType: 'command',
      sessions: subProjSessions,
      isCreate: true,
    })).toEqual({ ok: true, targetRole: 'w2', targetSessionName: null });

    expect(resolveCronTargetForProject({
      projectName: 'sub_tools',
      hasTargetSessionName: true,
      targetSessionName: 'deck_sub_tools_w2',
      actionType: 'command',
      sessions: [],
      isCreate: true,
    })).toEqual({ ok: true, targetRole: 'w2', targetSessionName: null });

    expect(resolveCronTargetForProject({
      projectName: 'sub_tools',
      hasTargetSessionName: true,
      targetSessionName: 'deck_sub_tools_w2',
      actionType: 'command',
      sessions: [
        makeSession({ name: 'deck_sub_tools_brain', projectName: 'sub_tools', role: 'brain', agentType: 'claude-code' }),
        makeSession({ name: 'deck_sub_tools_w2', projectName: 'sub_tools', role: 'w2', agentType: 'codex-sdk', parentSession: 'deck_sub_tools_brain' }),
      ],
      isCreate: true,
    })).toEqual({ ok: true, targetRole: 'brain', targetSessionName: 'deck_sub_tools_w2' });

    expect(resolveCronTargetForProject({
      projectName: 'sub_tools',
      hasTargetSessionName: true,
      targetSessionName: 'deck_sub_real',
      actionType: 'command',
      sessions: subProjSessions,
      isCreate: true,
    })).toEqual({ ok: true, targetRole: 'brain', targetSessionName: 'deck_sub_real' });

    expect(resolveCronTargetForProject({
      projectName: 'sub_tools',
      hasTargetSessionName: true,
      targetSessionName: 'deck_sub_missing',
      actionType: 'command',
      sessions: subProjSessions,
      isCreate: true,
    })).toMatchObject({ ok: false, reason: MCP_ERROR_REASONS.VALIDATION_FAILED });

    expect(resolveCronTargetForProject({
      projectName: 'myproj',
      hasTargetSessionName: true,
      targetSessionName: 'deck_sub_w1',
      actionType: 'command',
      sessions: subProjSessions,
      isCreate: true,
    })).toEqual({ ok: true, targetRole: 'brain', targetSessionName: 'deck_sub_w1' });
  });

  it('accepts same-project main sessions with sanitized/custom prefixes and still rejects cross-project records', () => {
    const customPrefixSessions: CronTargetSessionRecord[] = [
      makeSession({ name: 'deck_e2emcp_abc_w1', projectName: 'e2e-mcp-project', role: 'w1', agentType: 'codex-sdk' }),
      makeSession({ name: 'deck_u8463_1_brain', projectName: '项目', role: 'brain', agentType: 'claude-code' }),
      makeSession({ name: 'deck_myproj_w1', projectName: 'other', role: 'w1', agentType: 'codex-sdk' }),
    ];

    expect(resolveCronTargetForProject({
      projectName: 'e2e-mcp-project',
      hasTargetSessionName: true,
      targetSessionName: 'deck_e2emcp_abc_w1',
      actionType: 'command',
      sessions: customPrefixSessions,
      isCreate: true,
    })).toEqual({ ok: true, targetRole: 'w1', targetSessionName: null });

    expect(resolveCronTargetForProject({
      projectName: '项目',
      hasTargetSessionName: true,
      targetSessionName: 'deck_u8463_1_brain',
      actionType: 'command',
      sessions: customPrefixSessions,
      isCreate: true,
    })).toEqual({ ok: true, targetRole: 'brain', targetSessionName: null });

    expect(resolveCronTargetForProject({
      projectName: 'myproj',
      hasTargetSessionName: true,
      targetSessionName: 'deck_myproj_w1',
      actionType: 'command',
      sessions: customPrefixSessions,
      isCreate: true,
    })).toMatchObject({ ok: false, reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN });

    // Unknown main session name (not in sessions) still falls back to prefix/role validation.
    expect(resolveCronTargetForProject({
      projectName: 'myproj',
      hasTargetSessionName: true,
      targetSessionName: 'deck_myproj_w3',
      actionType: 'command',
      sessions: [],
      isCreate: true,
    })).toEqual({ ok: true, targetRole: 'w3', targetSessionName: null });

    // Ambiguous custom-prefix main sessions sharing (projectName, role) fail closed.
    const ambiguousSessions: CronTargetSessionRecord[] = [
      makeSession({ name: 'deck_e2emcp_a_w1', projectName: 'e2e-mcp-project', role: 'w1', agentType: 'codex-sdk' }),
      makeSession({ name: 'deck_e2emcp_b_w1', projectName: 'e2e-mcp-project', role: 'w1', agentType: 'codex-sdk' }),
    ];
    expect(resolveCronTargetForProject({
      projectName: 'e2e-mcp-project',
      hasTargetSessionName: true,
      targetSessionName: 'deck_e2emcp_a_w1',
      actionType: 'command',
      sessions: ambiguousSessions,
      isCreate: true,
    })).toMatchObject({ ok: false, reason: MCP_ERROR_REASONS.VALIDATION_FAILED });

    // Non-canonical main session shadowed by canonical deck_<project>_<role> fails closed instead of misrouting.
    const shadowedSessions: CronTargetSessionRecord[] = [
      makeSession({ name: 'deck_myproj_w1', projectName: 'myproj', role: 'w1', agentType: 'codex-sdk' }),
      makeSession({ name: 'deck_myproj_alt_w1', projectName: 'myproj', role: 'w1', agentType: 'codex-sdk' }),
    ];
    expect(resolveCronTargetForProject({
      projectName: 'myproj',
      hasTargetSessionName: true,
      targetSessionName: 'deck_myproj_alt_w1',
      actionType: 'command',
      sessions: shadowedSessions,
      isCreate: true,
    })).toMatchObject({ ok: false, reason: MCP_ERROR_REASONS.VALIDATION_FAILED });

    // Role-only command targeting a custom-prefix shell main session fails closed.
    const shellCustomSessions: CronTargetSessionRecord[] = [
      makeSession({ name: 'deck_e2emcp_abc_w1', projectName: 'e2e-mcp-project', role: 'w1', agentType: 'shell' }),
    ];
    expect(resolveCronTargetForProject({
      projectName: 'e2e-mcp-project',
      targetRole: 'w1',
      hasTargetSessionName: true,
      targetSessionName: null,
      actionType: 'command',
      sessions: shellCustomSessions,
      isCreate: true,
    })).toMatchObject({ ok: false, reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN });
  });

  it('prevents prefix confusion when parent is missing and fails closed by default for exact delivery', () => {
    const childOfAppTools = makeSession({
      name: 'deck_sub_child',
      projectName: 'app_tools',
      parentSession: 'deck_app_tools_brain',
      role: 'w1',
      agentType: 'codex-sdk',
    });

    // Exact-target default mode (allowMissingParentCanonicalMatch omitted/false) fails closed when parent record is absent.
    expect(cronSessionBelongsToProject(childOfAppTools, 'app', [childOfAppTools])).toBe(false);
    expect(cronSessionBelongsToProject(childOfAppTools, 'app_tools', [childOfAppTools])).toBe(false);

    // Legacy canonical-match opt-in distinguishes `app` from `app_tools` instead of using startsWith.
    expect(cronSessionBelongsToProject(childOfAppTools, 'app', [childOfAppTools], { allowMissingParentCanonicalMatch: true })).toBe(false);
    expect(cronSessionBelongsToProject(childOfAppTools, 'app_tools', [childOfAppTools], { allowMissingParentCanonicalMatch: true })).toBe(true);

    // When the parent record IS present (even with a custom sanitized prefix), both modes agree on the effective project.
    const customParent = makeSession({
      name: 'deck_e2emcp_abc_brain',
      projectName: 'e2e-memory-mcp',
      role: 'brain',
      agentType: 'claude-code',
    });
    const customChild = makeSession({
      name: 'deck_sub_custom_child',
      projectName: 'e2e-memory-mcp',
      parentSession: customParent.name,
      role: 'w1',
      agentType: 'codex-sdk',
    });
    expect(cronSessionBelongsToProject(customChild, 'e2e-memory-mcp', [customParent, customChild])).toBe(true);
    expect(cronSessionBelongsToProject(customChild, 'other', [customParent, customChild])).toBe(false);
    expect(cronSessionBelongsToProject(customChild, 'e2e-memory-mcp', [customChild])).toBe(false);
  });
});

describe('cron_create / cron_update MCP handlers for same-project targets', () => {
  function setupHandlers(opts?: { isParticipantTurn?: boolean; existingJobs?: unknown[] }) {
    const cronCreate = vi.fn(async () => ({ status: 'ok' as const, body: { job: { id: 'job-new' } } }));
    const cronUpdate = vi.fn(async () => ({ status: 'ok' as const, body: { job: { id: 'job-1' } } }));
    const cronList = vi.fn(async () => ({ status: 'ok' as const, body: { jobs: opts?.existingJobs ?? [] }, limit: 100 }));
    const handlers = createMemoryMcpToolHandlers(
      {
        userId: 'u1',
        namespace: { scope: 'personal', projectId: 'myproj', userId: 'u1' },
        serverId: 'srv-1',
        projectName: 'myproj',
        sessionName: 'deck_myproj_brain',
        ...(opts?.isParticipantTurn ? { isParticipantTurn: true, participantAuthority: 'auth-tok' } : {}),
      },
      {
        cronCreate,
        cronUpdate,
        cronList,
        cronOptions: {
          endpoint: { serverId: 'srv-1', workerUrl: 'https://worker.test', token: 'tok' },
        },
        sendDeps: {
          listSessions: () => baseSessions as SessionRecord[],
        } as never,
      },
    );
    return { handlers, cronCreate, cronUpdate, cronList };
  }

  it('creates command + preCheck targeting a same-project sub-session and normalizes main session names', async () => {
    const { handlers, cronCreate } = setupHandlers();
    const preCheck = { script: 'echo ok', triggerOn: { nonZeroExit: true } };

    const subRes = await handlers[MEMORY_MCP_TOOL_NAMES.CRON_CREATE]({
      name: '子会话巡检',
      cronExpr: '*/20 * * * *',
      targetSessionName: 'deck_sub_w1',
      action: { type: 'command', command: 'Check status', onlyWhenIdle: true, preCheck },
    });
    expect(subRes).toMatchObject({ status: 'ok' });
    expect(cronCreate).toHaveBeenCalledWith(expect.objectContaining({
      projectName: 'myproj',
      targetRole: 'brain',
      targetSessionName: 'deck_sub_w1',
      action: { type: 'command', command: 'Check status', onlyWhenIdle: true, preCheck },
    }), expect.anything());

    const mainRes = await handlers[MEMORY_MCP_TOOL_NAMES.CRON_CREATE]({
      name: '工作会话巡检',
      cronExpr: '*/20 * * * *',
      targetSessionName: 'deck_myproj_w1',
      action: { type: 'command', command: 'Review queue' },
    });
    expect(mainRes).toMatchObject({ status: 'ok' });
    expect(cronCreate).toHaveBeenLastCalledWith(expect.objectContaining({
      projectName: 'myproj',
      targetRole: 'w1',
      targetSessionName: null,
    }), expect.anything());
  });

  it('preserves explicit targetSessionName: null on cron_update and blocks inherited shell targets', async () => {
    const { handlers, cronUpdate } = setupHandlers({
      existingJobs: [
        {
          id: 'job-sub',
          name: '子会话任务',
          projectName: 'myproj',
          targetRole: 'brain',
          targetSessionName: 'deck_sub_w1',
          completionPolicy: 'recurring',
          action: { type: 'command', command: 'old', selfManaged: true },
        },
        {
          id: 'job-shell',
          name: 'Shell 任务',
          projectName: 'myproj',
          targetRole: 'brain',
          targetSessionName: 'deck_sub_shell',
          completionPolicy: 'recurring',
          action: { type: 'send', target: 'w1', message: 'hi' },
        },
      ],
    });

    const clearRes = await handlers[MEMORY_MCP_TOOL_NAMES.CRON_UPDATE]({
      id: 'job-sub',
      targetRole: 'w1',
      targetSessionName: null,
    });
    expect(clearRes).toMatchObject({ status: 'ok' });
    expect(cronUpdate).toHaveBeenCalledWith(expect.objectContaining({
      id: 'job-sub',
      projectName: 'myproj',
      expectedProjectName: 'myproj',
      targetRole: 'w1',
      targetSessionName: null,
    }), expect.anything());

    const shellRes = await handlers[MEMORY_MCP_TOOL_NAMES.CRON_UPDATE]({
      id: 'job-shell',
      action: { type: 'command', command: 'ls' },
    });
    expect(shellRes).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN });

    cronUpdate.mockClear();
    const otherProjRes = await handlers[MEMORY_MCP_TOOL_NAMES.CRON_UPDATE]({
      id: 'job-from-other-project',
      action: { type: 'command', command: 'hijack' },
    });
    expect(otherProjRes).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN });
    const otherProjRename = await handlers[MEMORY_MCP_TOOL_NAMES.CRON_UPDATE]({
      id: 'job-from-other-project',
      name: 'Renamed other project job',
    });
    expect(otherProjRename).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN });
    const otherProjSend = await handlers[MEMORY_MCP_TOOL_NAMES.CRON_UPDATE]({
      id: 'job-from-other-project',
      action: { type: 'send', target: 'w1', message: 'hijack' },
    });
    expect(otherProjSend).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN });
    expect(cronUpdate).not.toHaveBeenCalled();
  });

  it('blocks shared participants from attaching preCheck on cron_create / cron_update', async () => {
    const { handlers, cronCreate, cronUpdate, cronList } = setupHandlers({ isParticipantTurn: true });
    const preCheck = { script: 'echo ok', triggerOn: { nonZeroExit: true } };

    const createRes = await handlers[MEMORY_MCP_TOOL_NAMES.CRON_CREATE]({
      name: '禁止',
      cronExpr: '*/20 * * * *',
      targetSessionName: 'deck_sub_w1',
      action: { type: 'command', command: 'run', preCheck },
    });
    expect(createRes).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN });

    const updateRes = await handlers[MEMORY_MCP_TOOL_NAMES.CRON_UPDATE]({
      id: 'job-1',
      action: { type: 'command', command: 'run', preCheck },
    });
    expect(updateRes).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN });
    expect(cronCreate).not.toHaveBeenCalled();
    expect(cronUpdate).not.toHaveBeenCalled();
    expect(cronList).not.toHaveBeenCalled();
  });
});
