/**
 * @vitest-environment jsdom
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { useState } from 'preact/hooks';
import { act } from 'preact/test-utils';
import { MEMORY_WS } from '@shared/memory-ws.js';
import { MEMORY_FEATURE_FLAGS_BY_NAME } from '@shared/feature-flags.js';
import {
  DEFAULT_AGY_CONTEXT_MODEL,
  DEFAULT_MEMORY_PRIMARY_CONTEXT_MODEL,
} from '@shared/shared-context-runtime-config.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

const listTeamsMock = vi.fn();
const createTeamMock = vi.fn();
const getTeamMock = vi.fn();
const createTeamInviteMock = vi.fn();
const joinTeamByTokenMock = vi.fn();
const updateTeamMemberRoleMock = vi.fn();
const removeTeamMemberMock = vi.fn();
const listSharedWorkspacesMock = vi.fn();
const createSharedWorkspaceMock = vi.fn();
const listSharedProjectsMock = vi.fn();
const enrollSharedProjectMock = vi.fn();
const updateSharedProjectPolicyMock = vi.fn();
const getSharedProjectPolicyMock = vi.fn();
const listSharedDocumentsMock = vi.fn();
const createSharedDocumentMock = vi.fn();
const createSharedDocumentVersionMock = vi.fn();
const activateSharedDocumentVersionMock = vi.fn();
const listSharedDocumentBindingsMock = vi.fn();
const createSharedDocumentBindingMock = vi.fn();
const fetchSharedContextRuntimeConfigMock = vi.fn();
const updateSharedContextRuntimeConfigMock = vi.fn();
const patchSharedContextMemorySettingsMock = vi.fn();
const getPersonalCloudMemoryMock = vi.fn();
const getEnterpriseSharedMemoryMock = vi.fn();
const deletePersonalCloudMemoryMock = vi.fn();
const deleteEnterpriseSharedMemoryMock = vi.fn();

vi.mock('../../src/api.js', () => ({
  apiFetch: vi.fn().mockResolvedValue({}),
  ApiError: class ApiError extends Error {
    code: string | null;
    constructor(public status: number, public body: string) {
      super(body);
      this.code = body;
    }
  },
  listTeams: (...args: unknown[]) => listTeamsMock(...args),
  createTeam: (...args: unknown[]) => createTeamMock(...args),
  getTeam: (...args: unknown[]) => getTeamMock(...args),
  createTeamInvite: (...args: unknown[]) => createTeamInviteMock(...args),
  joinTeamByToken: (...args: unknown[]) => joinTeamByTokenMock(...args),
  updateTeamMemberRole: (...args: unknown[]) => updateTeamMemberRoleMock(...args),
  removeTeamMember: (...args: unknown[]) => removeTeamMemberMock(...args),
  listSharedWorkspaces: (...args: unknown[]) => listSharedWorkspacesMock(...args),
  createSharedWorkspace: (...args: unknown[]) => createSharedWorkspaceMock(...args),
  listSharedProjects: (...args: unknown[]) => listSharedProjectsMock(...args),
  enrollSharedProject: (...args: unknown[]) => enrollSharedProjectMock(...args),
  updateSharedProjectPolicy: (...args: unknown[]) => updateSharedProjectPolicyMock(...args),
  getSharedProjectPolicy: (...args: unknown[]) => getSharedProjectPolicyMock(...args),
  listSharedDocuments: (...args: unknown[]) => listSharedDocumentsMock(...args),
  createSharedDocument: (...args: unknown[]) => createSharedDocumentMock(...args),
  createSharedDocumentVersion: (...args: unknown[]) => createSharedDocumentVersionMock(...args),
  activateSharedDocumentVersion: (...args: unknown[]) => activateSharedDocumentVersionMock(...args),
  listSharedDocumentBindings: (...args: unknown[]) => listSharedDocumentBindingsMock(...args),
  createSharedDocumentBinding: (...args: unknown[]) => createSharedDocumentBindingMock(...args),
  fetchSharedContextRuntimeConfig: (...args: unknown[]) => fetchSharedContextRuntimeConfigMock(...args),
  updateSharedContextRuntimeConfig: (...args: unknown[]) => updateSharedContextRuntimeConfigMock(...args),
  patchSharedContextMemorySettings: (...args: unknown[]) => patchSharedContextMemorySettingsMock(...args),
  getPersonalCloudMemory: (...args: unknown[]) => getPersonalCloudMemoryMock(...args),
  getEnterpriseSharedMemory: (...args: unknown[]) => getEnterpriseSharedMemoryMock(...args),
  deletePersonalCloudMemory: (...args: unknown[]) => deletePersonalCloudMemoryMock(...args),
  deleteEnterpriseSharedMemory: (...args: unknown[]) => deleteEnterpriseSharedMemoryMock(...args),
}));

import { ApiError } from '../../src/api.js';
import { SharedContextManagementPanel } from '../../src/components/SharedContextManagementPanel.js';

async function flush() {
  await act(async () => {
    await Promise.resolve();
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('SharedContextManagementPanel', () => {
  beforeEach(() => {
    listTeamsMock.mockResolvedValue([{ id: 'team-1', name: 'Acme', role: 'owner' }]);
    getTeamMock.mockResolvedValue({
      id: 'team-1',
      name: 'Acme',
      myRole: 'owner',
      members: [
        { user_id: 'user-owner', username: 'owner', display_name: 'Owner User', role: 'owner', joined_at: 1 },
        { user_id: 'user-member', username: 'member', display_name: null, role: 'member', joined_at: 2 },
      ],
    });
    listSharedWorkspacesMock.mockResolvedValue([{ id: 'ws-1', enterpriseId: 'team-1', name: 'Platform' }]);
    listSharedProjectsMock.mockResolvedValue([{ id: 'enr-1', workspaceId: 'ws-1', canonicalRepoId: 'github.com/acme/repo', displayName: 'Repo', scope: 'project_shared', status: 'active' }]);
    getSharedProjectPolicyMock.mockResolvedValue({
      enrollmentId: 'enr-1',
      enterpriseId: 'team-1',
      allowDegradedProviderSupport: true,
      allowLocalFallback: false,
      requireFullProviderSupport: false,
    });
    listSharedDocumentsMock.mockResolvedValue([{ id: 'doc-1', enterpriseId: 'team-1', kind: 'coding_standard', title: 'Rules', versions: [{ id: 'ver-1', versionNumber: 1, status: 'active' }] }]);
    listSharedDocumentBindingsMock.mockResolvedValue([{ id: 'bind-1', workspaceId: 'ws-1', enrollmentId: 'enr-1', documentId: 'doc-1', versionId: 'ver-1', mode: 'required', applicabilityRepoId: 'github.com/acme/repo', applicabilityLanguage: 'typescript', applicabilityPathPattern: 'src/**', status: 'active' }]);
    createTeamMock.mockResolvedValue({ id: 'team-2', name: 'New Team', role: 'owner' });
    createTeamInviteMock.mockResolvedValue({ token: 'invite-token', expiresAt: 123 });
    joinTeamByTokenMock.mockResolvedValue({ ok: true, teamId: 'team-1', role: 'member' });
    createSharedWorkspaceMock.mockResolvedValue({ id: 'ws-2', enterpriseId: 'team-1', name: 'Infra' });
    enrollSharedProjectMock.mockResolvedValue({ id: 'enr-2' });
    updateSharedProjectPolicyMock.mockResolvedValue({ ok: true });
    createSharedDocumentMock.mockResolvedValue({ id: 'doc-2' });
    createSharedDocumentVersionMock.mockResolvedValue({ id: 'ver-2', documentId: 'doc-1', versionNumber: 2, status: 'draft' });
    activateSharedDocumentVersionMock.mockResolvedValue({ ok: true, versionId: 'ver-1', status: 'active' });
    createSharedDocumentBindingMock.mockResolvedValue({ id: 'bind-2' });
    updateTeamMemberRoleMock.mockResolvedValue({ ok: true });
    removeTeamMemberMock.mockResolvedValue({ ok: true });
    fetchSharedContextRuntimeConfigMock.mockResolvedValue({
      snapshot: {
        persisted: {
          primaryContextBackend: 'claude-code-sdk',
          primaryContextModel: 'sonnet',
          primaryContextPreset: undefined,
          backupContextBackend: undefined,
          backupContextModel: undefined,
          backupContextPreset: undefined,
          memoryRecallMinScore: 0.4,
          memoryScoringWeights: {
            similarity: 0.4,
            recency: 0.25,
            frequency: 0.15,
            project: 0.2,
          },
          enablePersonalMemorySync: false,
        },
        effective: {
          primaryContextBackend: 'claude-code-sdk',
          primaryContextModel: 'sonnet',
          primaryContextPreset: undefined,
          backupContextBackend: undefined,
          backupContextModel: undefined,
          backupContextPreset: undefined,
          memoryRecallMinScore: 0.4,
          memoryScoringWeights: {
            similarity: 0.4,
            recency: 0.25,
            frequency: 0.15,
            project: 0.2,
          },
          enablePersonalMemorySync: false,
        },
        envPrimaryOverrideActive: false,
        envBackupOverrideActive: false,
        defaultPrimaryContextBackend: 'claude-code-sdk',
        defaultPrimaryContextModel: 'sonnet',
      },
    });
    updateSharedContextRuntimeConfigMock.mockResolvedValue({
      snapshot: {
        persisted: {
          primaryContextBackend: 'codex-sdk',
          primaryContextModel: 'gpt-5.4',
          primaryContextPreset: undefined,
          backupContextBackend: 'claude-code-sdk',
          backupContextModel: 'haiku',
          backupContextPreset: undefined,
          memoryRecallMinScore: 0.37,
          memoryScoringWeights: {
            similarity: 0.5,
            recency: 0.2,
            frequency: 0.1,
            project: 0.2,
          },
          enablePersonalMemorySync: true,
        },
        effective: {
          primaryContextBackend: 'codex-sdk',
          primaryContextModel: 'gpt-5.4',
          primaryContextPreset: undefined,
          backupContextBackend: 'claude-code-sdk',
          backupContextModel: 'haiku',
          backupContextPreset: undefined,
          memoryRecallMinScore: 0.37,
          memoryScoringWeights: {
            similarity: 0.5,
            recency: 0.2,
            frequency: 0.1,
            project: 0.2,
          },
          enablePersonalMemorySync: true,
        },
        envPrimaryOverrideActive: false,
        envBackupOverrideActive: false,
        defaultPrimaryContextBackend: 'claude-code-sdk',
        defaultPrimaryContextModel: 'sonnet',
      },
    });
    patchSharedContextMemorySettingsMock.mockImplementation(async (_serverId: string, _patch: Record<string, unknown>, legacyFallback?: Record<string, unknown>) => ({
      snapshot: {
        persisted: legacyFallback ?? {
          primaryContextBackend: 'claude-code-sdk',
          primaryContextModel: 'sonnet',
          enablePersonalMemorySync: true,
        },
        effective: legacyFallback ?? {
          primaryContextBackend: 'claude-code-sdk',
          primaryContextModel: 'sonnet',
          enablePersonalMemorySync: true,
        },
        envPrimaryOverrideActive: false,
        envBackupOverrideActive: false,
        defaultPrimaryContextBackend: 'claude-code-sdk',
        defaultPrimaryContextModel: 'sonnet',
      },
    }));
    getPersonalCloudMemoryMock.mockResolvedValue({
      stats: {
        totalRecords: 2,
        matchedRecords: 1,
        recentSummaryCount: 1,
        durableCandidateCount: 1,
        projectCount: 1,
        stagedEventCount: 0,
        dirtyTargetCount: 0,
        pendingJobCount: 0,
      },
      records: [
        {
          id: 'cloud-personal-1',
          scope: 'personal',
          projectId: 'github.com/acme/repo',
          summary: 'Cloud personal decision',
          projectionClass: 'durable_memory_candidate',
          sourceEventCount: 3,
          updatedAt: 1700000000000,
        },
      ],
      pendingRecords: [],
    });
    deletePersonalCloudMemoryMock.mockResolvedValue({ ok: true });
    deleteEnterpriseSharedMemoryMock.mockResolvedValue({ ok: true });
    vi.stubGlobal('confirm', vi.fn(() => true));
    getEnterpriseSharedMemoryMock.mockResolvedValue({
      stats: {
        totalRecords: 4,
        matchedRecords: 2,
        recentSummaryCount: 3,
        durableCandidateCount: 1,
        projectCount: 2,
        stagedEventCount: 0,
        dirtyTargetCount: 0,
        pendingJobCount: 0,
      },
      records: [
        {
          id: 'shared-1',
          scope: 'project_shared',
          projectId: 'github.com/acme/repo',
          summary: 'Shared coding standard reminder',
          projectionClass: 'recent_summary',
          sourceEventCount: 4,
          updatedAt: 1700000001000,
        },
      ],
      pendingRecords: [],
    });
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it('defaults to the memory tab, renders only personal/runtime tabs in order, and omits retired enterprise tabs and requests', async () => {
    const sent: Array<Record<string, unknown>> = [];
    const ws = {
      send(message: Record<string, unknown>) {
        sent.push(message);
      },
      onMessage() {
        return () => undefined;
      },
    };

    const { container } = render(
      <SharedContextManagementPanel
        enterpriseId="legacy-ent-1"
        serverId="srv-1"
        ws={ws as never}
      />,
    );
    await flush();

    const tabButtons = [...container.querySelectorAll('.shared-context-tabbar-tech .shared-context-tab-tech')];
    expect(tabButtons.map((btn) => btn.textContent)).toEqual([
      'sharedContext.management.tabs.memory',
      'sharedContext.management.tabs.processing',
      'sharedContext.management.tabs.mcp',
      'sharedContext.management.tabs.skills',
    ]);
    expect(tabButtons[0]?.className).toContain('is-active');

    expect(screen.queryByText('sharedContext.management.tabs.enterprise')).toBeNull();
    expect(screen.queryByText('sharedContext.management.tabs.members')).toBeNull();
    expect(screen.queryByText('sharedContext.management.tabs.projects')).toBeNull();
    expect(screen.queryByText('sharedContext.management.tabs.knowledge')).toBeNull();
    expect(screen.queryByText('sharedContext.management.selectEnterprise')).toBeNull();
    expect(screen.queryByPlaceholderText('sharedContext.management.enterpriseNamePlaceholder')).toBeNull();
    expect(screen.queryByText('sharedContext.management.createEnterprise')).toBeNull();
    expect(screen.queryByText('sharedContext.management.statEnterprise')).toBeNull();
    expect(screen.queryByText('sharedContext.management.statMembers')).toBeNull();
    expect(screen.queryByText('sharedContext.management.statProjects')).toBeNull();
    expect(screen.queryByText('sharedContext.management.statKnowledgeDocs')).toBeNull();
    expect(screen.queryByText('sharedContext.management.memoryTabPersonal')).toBeNull();
    expect(screen.queryByText('sharedContext.management.memoryTabEnterprise')).toBeNull();
    expect(screen.queryByText('sharedContext.management.memorySummaryLine3')).toBeNull();

    // Switch through every tab to confirm no enterprise requests are triggered anywhere.
    for (const tabKey of [
      'sharedContext.management.tabs.processing',
      'sharedContext.management.tabs.mcp',
      'sharedContext.management.tabs.skills',
      'sharedContext.management.tabs.memory',
    ]) {
      await act(async () => {
        fireEvent.click(screen.getByText(tabKey));
      });
    }
    expect(screen.queryByText('sharedContext.management.processingSummaryLine3')).toBeNull();

    expect(listTeamsMock).not.toHaveBeenCalled();
    expect(getTeamMock).not.toHaveBeenCalled();
    expect(listSharedWorkspacesMock).not.toHaveBeenCalled();
    expect(listSharedProjectsMock).not.toHaveBeenCalled();
    expect(getSharedProjectPolicyMock).not.toHaveBeenCalled();
    expect(listSharedDocumentsMock).not.toHaveBeenCalled();
    expect(listSharedDocumentBindingsMock).not.toHaveBeenCalled();
    expect(getEnterpriseSharedMemoryMock).not.toHaveBeenCalled();
  });

  it('wires the hero refresh button to the active tab', async () => {
    const sent: Array<Record<string, unknown>> = [];
    const ws = {
      send(message: Record<string, unknown>) {
        sent.push(message);
      },
      onMessage() {
        return () => undefined;
      },
    };

    render(<SharedContextManagementPanel serverId="srv-1" ws={ws as never} />);
    await flush();

    const cloudCallsBefore = getPersonalCloudMemoryMock.mock.calls.length;
    const runtimeCallsBefore = fetchSharedContextRuntimeConfigMock.mock.calls.length;
    const personalQueriesBefore = sent.filter((m) => m.type === MEMORY_WS.PERSONAL_QUERY).length;

    await act(async () => {
      fireEvent.click(screen.getAllByText('sharedContext.refresh')[0]);
    });
    expect(getPersonalCloudMemoryMock.mock.calls.length).toBeGreaterThan(cloudCallsBefore);
    expect(fetchSharedContextRuntimeConfigMock.mock.calls.length).toBeGreaterThan(runtimeCallsBefore);
    expect(sent.filter((m) => m.type === MEMORY_WS.PERSONAL_QUERY).length).toBeGreaterThan(personalQueriesBefore);

    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.tabs.processing'));
    });
    const runtimeCallsOnProcessing = fetchSharedContextRuntimeConfigMock.mock.calls.length;
    await act(async () => {
      fireEvent.click(screen.getAllByText('sharedContext.refresh')[0]);
    });
    expect(fetchSharedContextRuntimeConfigMock.mock.calls.length).toBeGreaterThan(runtimeCallsOnProcessing);

    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.tabs.mcp'));
    });
    const mcpQueriesBefore = sent.filter((m) => m.type === MEMORY_WS.MCP_STATUS_QUERY).length;
    await act(async () => {
      fireEvent.click(screen.getAllByText('sharedContext.refresh')[0]);
    });
    expect(sent.filter((m) => m.type === MEMORY_WS.MCP_STATUS_QUERY).length).toBeGreaterThan(mcpQueriesBefore);
  });

  it('ignores stale concurrent runtime-config responses/errors when hero refresh or reload races', async () => {
    render(<SharedContextManagementPanel serverId="srv-1" />);
    await flush();

    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.tabs.processing'));
    });
    await flush();

    const first = deferred<Awaited<ReturnType<typeof fetchSharedContextRuntimeConfigMock>>>();
    const second = deferred<Awaited<ReturnType<typeof fetchSharedContextRuntimeConfigMock>>>();
    fetchSharedContextRuntimeConfigMock
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);

    await act(async () => {
      fireEvent.click(screen.getAllByText('sharedContext.refresh')[0]);
      fireEvent.click(screen.getAllByText('sharedContext.refresh')[0]);
    });

    await act(async () => {
      second.resolve({
        snapshot: {
          persisted: {
            primaryContextBackend: 'claude-code-sdk',
            primaryContextModel: 'opus',
            backupContextBackend: 'codex-sdk',
            backupContextModel: 'gpt-6-luna',
            enablePersonalMemorySync: false,
          },
          effective: {
            primaryContextBackend: 'claude-code-sdk',
            primaryContextModel: 'opus',
            backupContextBackend: 'codex-sdk',
            backupContextModel: 'gpt-6-luna',
            enablePersonalMemorySync: false,
          },
          envPrimaryOverrideActive: false,
          envBackupOverrideActive: false,
          defaultPrimaryContextBackend: 'codex-sdk',
          defaultPrimaryContextModel: 'gpt-6-luna',
        },
      });
      await second.promise;
    });
    expect((screen.getByLabelText('primary:model') as HTMLSelectElement).value).toBe('opus');

    await act(async () => {
      first.reject(new ApiError(500, 'stale_error'));
      await first.promise.catch(() => undefined);
    });
    expect((screen.getByLabelText('primary:model') as HTMLSelectElement).value).toBe('opus');
    expect(document.querySelector('[data-load-error="runtimeConfig"]')).toBeNull();
  });

  it('loads and saves server-backed processing config', async () => {
    render(<SharedContextManagementPanel serverId="srv-1" />);
    await flush();

    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.tabs.processing'));
    });

    await waitFor(() => expect(fetchSharedContextRuntimeConfigMock).toHaveBeenCalledWith('srv-1'));

    expect(screen.queryByLabelText('sharedContext.management.processingPrimaryBackend: qwen')).toBeNull();
    expect(screen.getByLabelText('sharedContext.management.processingPrimaryBackend: agy-sdk').textContent).toBe('antigravity (agy-sdk)');
    expect(screen.getByLabelText('sharedContext.management.processingPrimaryBackend: opencode-sdk').textContent).toBe('opencode-sdk');

    const primaryBackend = screen.getByLabelText('sharedContext.management.processingPrimaryBackend: codex-sdk');
    const backupBackend = screen.getByLabelText('sharedContext.management.processingBackupBackend: agy-sdk');
    fireEvent.click(primaryBackend);
    fireEvent.click(backupBackend);
    await flush();
    expect((screen.getByLabelText('backup:model') as HTMLSelectElement).value).toBe(DEFAULT_AGY_CONTEXT_MODEL);

    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.processingSave'));
    });

    await waitFor(() => expect(updateSharedContextRuntimeConfigMock).toHaveBeenCalledWith('srv-1', {
      modelSelectionMode: 'manual',
      primaryContextBackend: 'codex-sdk',
      primaryContextModel: DEFAULT_MEMORY_PRIMARY_CONTEXT_MODEL,
      primaryContextPreset: undefined,
      backupContextBackend: 'agy-sdk',
      backupContextModel: DEFAULT_AGY_CONTEXT_MODEL,
      backupContextPreset: undefined,
      memoryRecallMinScore: 0.4,
      memoryScoringWeights: {
        similarity: 0.4,
        recency: 0.25,
        frequency: 0.15,
        project: 0.2,
      },
      enablePersonalMemorySync: false,
    }));
    expect((screen.getByLabelText('primary:model') as HTMLSelectElement).value).toBe('gpt-5.4');
    expect(await screen.findByText('sharedContext.management.processingSavedPrimaryBackend')).toBeDefined();
  });

  it('pre-fills memory processing with the Codex Luna primary and Claude Haiku backup when unconfigured', async () => {
    const snapshot = {
      primaryContextBackend: 'codex-sdk',
      primaryContextModel: 'gpt-6-luna',
      primaryContextPreset: undefined,
      backupContextBackend: 'claude-code-sdk',
      backupContextModel: 'haiku',
      backupContextPreset: undefined,
      memoryRecallMinScore: 0.4,
      memoryScoringWeights: { similarity: 0.4, recency: 0.25, frequency: 0.15, project: 0.2 },
      enablePersonalMemorySync: false,
    };
    fetchSharedContextRuntimeConfigMock.mockResolvedValue({
      snapshot: {
        persisted: snapshot,
        effective: snapshot,
        envPrimaryOverrideActive: false,
        envBackupOverrideActive: false,
        defaultPrimaryContextBackend: 'codex-sdk',
        defaultPrimaryContextModel: 'gpt-6-luna',
      },
    });
    render(<SharedContextManagementPanel serverId="srv-1" />);
    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.tabs.processing'));
    });
    await waitFor(() => expect(fetchSharedContextRuntimeConfigMock).toHaveBeenCalledWith('srv-1'));

    expect(screen.getByLabelText('sharedContext.management.processingPrimaryBackend: codex-sdk')).toBeDefined();
    expect((screen.getByLabelText('primary:model') as HTMLSelectElement).value).toBe('gpt-6-luna');
    expect(screen.getByLabelText('sharedContext.management.processingBackupBackend: claude-code-sdk')).toBeDefined();
    expect((screen.getByLabelText('backup:model') as HTMLSelectElement).value).toBe('haiku');
  });

  it('loads and saves the message recall threshold from memory settings', async () => {
    render(<SharedContextManagementPanel serverId="srv-1" />);
    await flush();

    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.tabs.memory'));
    });

    const thresholdInput = await screen.findByLabelText('sharedContext.management.memoryRecallThresholdLabel') as HTMLInputElement;
    expect(thresholdInput.value).toBe('0.4');

    fireEvent.input(thresholdInput, { target: { value: '0.36', valueAsNumber: 0.36 } });

    await act(async () => {
      fireEvent.click(screen.getAllByText('sharedContext.management.processingSave')[0]);
    });

    await waitFor(() => expect(patchSharedContextMemorySettingsMock).toHaveBeenCalledWith(
      'srv-1',
      { memoryRecallMinScore: 0.36 },
      {
        modelSelectionMode: 'manual',
        primaryContextBackend: 'claude-code-sdk',
        primaryContextModel: 'sonnet',
        primaryContextPreset: undefined,
        backupContextBackend: 'codex-sdk',
        backupContextModel: 'gpt-6-luna',
        backupContextPreset: undefined,
        memoryRecallMinScore: 0.36,
        memoryScoringWeights: {
          similarity: 0.4,
          recency: 0.25,
          frequency: 0.15,
          project: 0.2,
        },
        enablePersonalMemorySync: false,
      },
    ));
    expect(updateSharedContextRuntimeConfigMock).not.toHaveBeenCalled();
  });

  it('shows advanced scoring controls only after toggling and saves custom weights', async () => {
    render(<SharedContextManagementPanel serverId="srv-1" />);
    await flush();

    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.tabs.memory'));
    });

    expect(screen.queryByLabelText('sharedContext.management.memoryWeightSimilarity')).toBeNull();

    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.memoryAdvancedScoringShow'));
    });

    const similarity = await screen.findByLabelText('sharedContext.management.memoryWeightSimilarity') as HTMLInputElement;
    const recency = screen.getByLabelText('sharedContext.management.memoryWeightRecency') as HTMLInputElement;
    fireEvent.input(similarity, { target: { value: '0.5', valueAsNumber: 0.5 } });
    fireEvent.input(recency, { target: { value: '0.2', valueAsNumber: 0.2 } });

    await act(async () => {
      fireEvent.click(screen.getAllByText('sharedContext.management.processingSave')[1]);
    });

    await waitFor(() => expect(patchSharedContextMemorySettingsMock).toHaveBeenCalledWith(
      'srv-1',
      {
        memoryScoringWeights: {
          similarity: 0.4762,
          recency: 0.1905,
          frequency: 0.1429,
          project: 0.1905,
        },
      },
      {
        modelSelectionMode: 'manual',
        primaryContextBackend: 'claude-code-sdk',
        primaryContextModel: 'sonnet',
        primaryContextPreset: undefined,
        backupContextBackend: 'codex-sdk',
        backupContextModel: 'gpt-6-luna',
        backupContextPreset: undefined,
        memoryRecallMinScore: 0.4,
        memoryScoringWeights: {
          similarity: 0.4762,
          recency: 0.1905,
          frequency: 0.1429,
          project: 0.1905,
        },
        enablePersonalMemorySync: false,
      },
    ));
    expect(updateSharedContextRuntimeConfigMock).not.toHaveBeenCalled();
  });

  it('renders a shortened server label in the header but keeps the full server scope in processing details', async () => {
    const { container } = render(<SharedContextManagementPanel serverId="6f380811d06730a7d21cba1c" />);
    await flush();

    await waitFor(() => {
      expect(container.querySelector('.shared-context-hero-tech')?.textContent).toContain('6f380811…ba1c');
    });

    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.tabs.processing'));
    });

    expect(await screen.findByText('6f380811d06730a7d21cba1c')).toBeDefined();
  });

  it('switches to a backend-appropriate default model when the backend changes', async () => {
    render(<SharedContextManagementPanel serverId="srv-1" />);
    await flush();

    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.tabs.processing'));
    });

    await waitFor(() => {
      expect((screen.getByLabelText('primary:model') as HTMLSelectElement).value).toBe('sonnet');
    });

    await act(async () => {
      fireEvent.click(screen.getByLabelText('sharedContext.management.processingPrimaryBackend: agy-sdk'));
    });
    expect((screen.getByLabelText('primary:model') as HTMLSelectElement).value).toBe(DEFAULT_AGY_CONTEXT_MODEL);

    await act(async () => {
      fireEvent.click(screen.getByLabelText('sharedContext.management.processingPrimaryBackend: opencode-sdk'));
    });
    expect((screen.getByLabelText('primary:model') as HTMLSelectElement).value).toBe('opencode/big-pickle');

    await act(async () => {
      fireEvent.click(screen.getByLabelText('sharedContext.management.processingPrimaryBackend: claude-code-sdk'));
    });
    expect((screen.getByLabelText('primary:model') as HTMLSelectElement).value).toBe('haiku');
  });

  it('forces Codex-backed memory processing without a preset to gpt-6-luna', async () => {
    render(<SharedContextManagementPanel serverId="srv-1" />);
    await flush();

    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.tabs.processing'));
    });
    await waitFor(() => {
      expect((screen.getByLabelText('primary:model') as HTMLSelectElement).value).toBe('sonnet');
    });
    await act(async () => {
      fireEvent.click(screen.getByLabelText('sharedContext.management.processingPrimaryBackend: codex-sdk'));
    });

    const primaryModel = await screen.findByLabelText('primary:model') as HTMLSelectElement;
    expect(primaryModel.value).toBe(DEFAULT_MEMORY_PRIMARY_CONTEXT_MODEL);
    expect([...primaryModel.options].map((option) => option.value)).toContain('gpt-6-luna');
    expect([...primaryModel.options].map((option) => option.value)).toContain('gpt-5.4');
  });

  it('allows selecting a backup model from the backend-specific dropdown', async () => {
    render(<SharedContextManagementPanel serverId="srv-1" />);
    await flush();

    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.tabs.processing'));
    });

    await act(async () => {
      fireEvent.click(screen.getByLabelText('sharedContext.management.processingBackupBackend: agy-sdk'));
    });
    const agyModel = await screen.findByLabelText('backup:model') as HTMLSelectElement;
    fireEvent.change(agyModel, { target: { value: 'gemini-4-hydrogen-high' } });
    expect(agyModel.value).toBe('gemini-4-hydrogen-high');
  });

  it('preloads a backend-appropriate backup model as soon as the backup backend changes', async () => {
    render(<SharedContextManagementPanel serverId="srv-1" />);
    await flush();

    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.tabs.processing'));
    });

    await waitFor(() => {
      expect((screen.getByLabelText('backup:model') as HTMLSelectElement).value).toBe('gpt-6-luna');
    });

    await act(async () => {
      fireEvent.click(screen.getByLabelText('sharedContext.management.processingBackupBackend: claude-code-sdk'));
    });
    expect((screen.getByLabelText('backup:model') as HTMLSelectElement).value).toBe('haiku');

    await act(async () => {
      fireEvent.click(screen.getByLabelText('sharedContext.management.processingBackupBackend: agy-sdk'));
    });
    expect((screen.getByLabelText('backup:model') as HTMLSelectElement).value).toBe(DEFAULT_AGY_CONTEXT_MODEL);

    await act(async () => {
      fireEvent.click(screen.getByLabelText('sharedContext.management.processingBackupBackend: opencode-sdk'));
    });
    expect((screen.getByLabelText('backup:model') as HTMLSelectElement).value).toBe('opencode/big-pickle');
  });

  it('loads codex-sdk presets from ws, persists the selected preset with its derived model, and restores gpt-6-luna when cleared', async () => {
    const sent: Array<Record<string, unknown>> = [];
    const messageHandlers = new Set<(message: unknown) => void>();
    const ws = {
      connected: true,
      send(message: Record<string, unknown>) {
        sent.push(message);
      },
      onMessage(handler: (message: unknown) => void) {
        messageHandlers.add(handler);
        return () => {
          messageHandlers.delete(handler);
        };
      },
    };

    render(<SharedContextManagementPanel serverId="srv-1" ws={ws as never} />);
    await flush();

    expect(sent.some((message) => message.type === 'cc.presets.list')).toBe(true);

    await act(async () => {
      for (const handler of messageHandlers) {
        handler({
          type: 'cc.presets.list_response',
          presets: [
            { name: 'Codex Team', env: { ANTHROPIC_MODEL: 'codex-team-model' } },
          ],
        });
      }
    });

    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.tabs.processing'));
    });
    await waitFor(() => expect(fetchSharedContextRuntimeConfigMock).toHaveBeenCalledWith('srv-1'));
    await flush();

    await act(async () => {
      fireEvent.click(screen.getByLabelText('sharedContext.management.processingPrimaryBackend: codex-sdk'));
    });

    const presetSelect = await screen.findByLabelText('primary:preset') as HTMLSelectElement;
    fireEvent.input(presetSelect, { target: { value: 'Codex Team' } });
    await waitFor(() => {
      expect((screen.getByLabelText('primary:preset') as HTMLSelectElement).value).toBe('Codex Team');
      expect((screen.getByLabelText('primary:model') as HTMLSelectElement).value).toBe('codex-team-model');
    });

    const modelRequest = await waitFor(() => {
      const request = sent.find((message) => (
        message.type === 'transport.list_models'
        && message.agentType === 'codex-sdk'
        && message.ccPreset === 'Codex Team'
      ));
      expect(request).toBeDefined();
      return request!;
    });
    await act(async () => {
      for (const handler of messageHandlers) {
        handler({
          type: 'transport.models_response',
          requestId: modelRequest.requestId,
          agentType: 'codex-sdk',
          ccPreset: 'Codex Team',
          models: [
            { id: 'codex-team-model' },
            { id: 'codex-team-model-v2' },
          ],
          defaultModel: 'codex-team-model',
        });
      }
    });
    const primaryModel = screen.getByLabelText('primary:model') as HTMLSelectElement;
    await waitFor(() => {
      expect([...primaryModel.options].some((option) => option.value === 'codex-team-model-v2')).toBe(true);
    });
    fireEvent.input(primaryModel, { target: { value: 'codex-team-model-v2' } });
    expect((screen.getByLabelText('primary:preset') as HTMLSelectElement).value).toBe('Codex Team');

    updateSharedContextRuntimeConfigMock.mockResolvedValueOnce({
      snapshot: {
        persisted: {
          modelSelectionMode: 'manual',
          primaryContextBackend: 'codex-sdk',
          primaryContextModel: 'codex-team-model-v2',
          primaryContextPreset: 'Codex Team',
          backupContextBackend: 'codex-sdk',
          backupContextModel: 'gpt-6-luna',
          backupContextPreset: undefined,
          memoryRecallMinScore: 0.4,
          memoryScoringWeights: { similarity: 0.4, recency: 0.25, frequency: 0.15, project: 0.2 },
          enablePersonalMemorySync: false,
        },
        effective: {
          modelSelectionMode: 'manual',
          primaryContextBackend: 'codex-sdk',
          primaryContextModel: 'codex-team-model-v2',
          primaryContextPreset: 'Codex Team',
          backupContextBackend: 'codex-sdk',
          backupContextModel: 'gpt-6-luna',
          backupContextPreset: undefined,
          memoryRecallMinScore: 0.4,
          memoryScoringWeights: { similarity: 0.4, recency: 0.25, frequency: 0.15, project: 0.2 },
          enablePersonalMemorySync: false,
        },
        envPrimaryOverrideActive: false,
        envBackupOverrideActive: false,
        defaultPrimaryContextBackend: 'codex-sdk',
        defaultPrimaryContextModel: 'gpt-6-luna',
      },
    });

    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.processingSave'));
    });

    await waitFor(() => expect(updateSharedContextRuntimeConfigMock).toHaveBeenCalledWith('srv-1', {
      modelSelectionMode: 'manual',
      primaryContextBackend: 'codex-sdk',
      primaryContextModel: 'codex-team-model-v2',
      primaryContextPreset: 'Codex Team',
      backupContextBackend: 'codex-sdk',
      backupContextModel: 'gpt-6-luna',
      backupContextPreset: undefined,
      memoryRecallMinScore: 0.4,
      memoryScoringWeights: {
        similarity: 0.4,
        recency: 0.25,
        frequency: 0.15,
        project: 0.2,
      },
      enablePersonalMemorySync: false,
    }));

    // Clearing the preset on codex-sdk immediately forces the model back to gpt-6-luna.
    fireEvent.input(screen.getByLabelText('primary:preset'), { target: { value: '' } });
    await waitFor(() => {
      expect((screen.getByLabelText('primary:model') as HTMLSelectElement).value).toBe('gpt-6-luna');
    });
  });

  it('preserves a persisted codex-sdk preset and custom model when HTTP snapshot resolves before WS presets arrive', async () => {
    const sent: Array<Record<string, unknown>> = [];
    const messageHandlers = new Set<(message: unknown) => void>();
    const ws = {
      connected: true,
      send(message: Record<string, unknown>) {
        sent.push(message);
      },
      onMessage(handler: (message: unknown) => void) {
        messageHandlers.add(handler);
        return () => {
          messageHandlers.delete(handler);
        };
      },
    };
    const presetSnapshot = {
      primaryContextBackend: 'codex-sdk',
      primaryContextModel: 'codex-custom-model',
      primaryContextPreset: 'Codex Team',
      backupContextBackend: 'codex-sdk',
      backupContextModel: 'gpt-6-luna',
      backupContextPreset: undefined,
      memoryRecallMinScore: 0.4,
      memoryScoringWeights: { similarity: 0.4, recency: 0.25, frequency: 0.15, project: 0.2 },
      enablePersonalMemorySync: false,
    };
    fetchSharedContextRuntimeConfigMock.mockResolvedValue({
      snapshot: {
        persisted: presetSnapshot,
        effective: presetSnapshot,
        envPrimaryOverrideActive: false,
        envBackupOverrideActive: false,
        defaultPrimaryContextBackend: 'codex-sdk',
        defaultPrimaryContextModel: 'gpt-6-luna',
      },
    });

    render(<SharedContextManagementPanel serverId="srv-1" ws={ws as never} />);
    await flush();

    // Switch to Processing tab BEFORE cc.presets.list_response has arrived: HTTP snapshot resolves first,
    // and persisted preset + custom model must remain intact while WS presets are still loading.
    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.tabs.processing'));
    });
    await waitFor(() => expect(fetchSharedContextRuntimeConfigMock).toHaveBeenCalledWith('srv-1'));
    await flush();
    expect((screen.getByLabelText('primary:model') as HTMLSelectElement).value).toBe('codex-custom-model');

    // Now WS presets arrive late containing the saved preset.
    await act(async () => {
      for (const handler of messageHandlers) {
        handler({
          type: 'cc.presets.list_response',
          presets: [
            { name: 'Codex Team', env: { ANTHROPIC_MODEL: 'codex-custom-model' } },
          ],
        });
      }
    });
    expect((screen.getByLabelText('primary:preset') as HTMLSelectElement).value).toBe('Codex Team');
    expect((screen.getByLabelText('primary:model') as HTMLSelectElement).value).toBe('codex-custom-model');

    // Save an unrelated setting in Memory tab -> sends narrow patch + preserves saved Codex preset and custom model.
    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.tabs.memory'));
    });
    const savedPresetSnapshot = { ...presetSnapshot, memoryRecallMinScore: 0.45 };
    patchSharedContextMemorySettingsMock.mockResolvedValueOnce({
      snapshot: {
        persisted: savedPresetSnapshot,
        effective: savedPresetSnapshot,
        envPrimaryOverrideActive: false,
        envBackupOverrideActive: false,
        defaultPrimaryContextBackend: 'codex-sdk',
        defaultPrimaryContextModel: 'gpt-6-luna',
      },
    });
    const thresholdInput = await screen.findByLabelText('sharedContext.management.memoryRecallThresholdLabel') as HTMLInputElement;
    fireEvent.input(thresholdInput, { target: { value: '0.45', valueAsNumber: 0.45 } });
    await act(async () => {
      fireEvent.click(screen.getAllByText('sharedContext.management.processingSave')[0]);
    });

    await waitFor(() => expect(patchSharedContextMemorySettingsMock).toHaveBeenCalledWith(
      'srv-1',
      { memoryRecallMinScore: 0.45 },
      {
        modelSelectionMode: 'manual',
        primaryContextBackend: 'codex-sdk',
        primaryContextModel: 'codex-custom-model',
        primaryContextPreset: 'Codex Team',
        backupContextBackend: 'codex-sdk',
        backupContextModel: 'gpt-6-luna',
        backupContextPreset: undefined,
        memoryRecallMinScore: 0.45,
        memoryScoringWeights: { similarity: 0.4, recency: 0.25, frequency: 0.15, project: 0.2 },
        enablePersonalMemorySync: false,
      },
    ));
    expect(updateSharedContextRuntimeConfigMock).not.toHaveBeenCalled();

    // Once the server authoritatively responds with an updated list missing the deleted preset,
    // cleanup drops the removed preset and resets codex-sdk back to gpt-6-luna.
    await act(async () => {
      for (const handler of messageHandlers) {
        handler({
          type: 'cc.presets.list_response',
          presets: [],
        });
      }
    });
    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.tabs.processing'));
    });
    expect((screen.getByLabelText('primary:model') as HTMLSelectElement).value).toBe('gpt-6-luna');
  });

  it('loads local and cloud personal memory views and saves personal sync settings', async () => {
    const sent: Array<Record<string, unknown>> = [];
    const messageHandlers = new Set<(message: unknown) => void>();
    const ws = {
      send(message: Record<string, unknown>) {
        sent.push(message);
      },
      onMessage(handler: (message: unknown) => void) {
        messageHandlers.add(handler);
        return () => {
          messageHandlers.delete(handler);
        };
      },
    };

    render(<SharedContextManagementPanel serverId="srv-1" ws={ws as never} />);
    await flush();

    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.tabs.memory'));
    });

    await waitFor(() => expect(fetchSharedContextRuntimeConfigMock).toHaveBeenCalledWith('srv-1'));
    await waitFor(() => expect(getPersonalCloudMemoryMock).toHaveBeenCalledWith(expect.any(Object)));
    expect(getEnterpriseSharedMemoryMock).not.toHaveBeenCalled();

    const queryCommand = [...sent].reverse().find((message) => message.type === MEMORY_WS.PERSONAL_QUERY);
    expect(queryCommand).toBeDefined();

    await act(async () => {
      for (const handler of messageHandlers) handler({
        type: MEMORY_WS.PERSONAL_RESPONSE,
        requestId: queryCommand?.requestId,
        stats: {
          totalRecords: 3,
          matchedRecords: 2,
          recentSummaryCount: 2,
          durableCandidateCount: 1,
          projectCount: 2,
          stagedEventCount: 5,
          dirtyTargetCount: 1,
          pendingJobCount: 1,
        },
        records: [
          {
            id: 'local-personal-1',
            scope: 'personal',
            projectId: 'github.com/acme/repo',
            summary: 'User intent: Local personal request\nCurrent outcome: Local compressed summary with enough detail to trigger the collapsed preview control in the management panel.\nKey constraints: keep the summary concise for runtime use, preserve the latest decision, and retain the working preference that was stated earlier in the session.\nCompressed from 5 events.',
            projectionClass: 'recent_summary',
            sourceEventCount: 2,
            updatedAt: 1700000002000,
          },
        ],
        pendingRecords: [
          {
            id: 'pending-1',
            projectId: 'github.com/acme/repo',
            sessionName: 'deck_repo_brain',
            eventType: 'user.turn',
            content: 'Pending raw local event',
            createdAt: 1700000001500,
          },
        ],
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId('memory-record-content-local-personal-1').textContent).toContain('Local compressed summary');
    });
    await waitFor(() => {
      expect(screen.getAllByText('sharedContext.management.memoryLocalTitle').length).toBeGreaterThan(0);
    });
    expect((await screen.findAllByText('sharedContext.management.memoryRecentDescription')).length).toBeGreaterThan(0);

    const memoryContent = screen.getByTestId('memory-record-content-local-personal-1') as HTMLDivElement;
    expect(memoryContent.style.maxHeight).toBe('4.8em');
    // Expand by clicking on the collapsed content area (corner fold is SVG, click parent)
    await act(async () => {
      fireEvent.click(memoryContent.parentElement!);
    });
    expect(memoryContent.style.maxHeight).toBe('none');

    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.memoryTabCloud'));
    });
    expect(await screen.findByText('Cloud personal decision')).toBeDefined();
    expect((await screen.findAllByText('sharedContext.management.memoryDurableDescription')).length).toBeGreaterThan(0);
    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.memoryTabLocalPending'));
    });
    expect(await screen.findByText('Pending raw local event')).toBeDefined();
    expect(await screen.findByText('sharedContext.management.memoryPendingTitle')).toBeDefined();
    expect((await screen.findAllByText('sharedContext.management.memoryStatusPending')).length).toBeGreaterThan(0);
    expect(await screen.findByText('sharedContext.management.memoryProcessedNote')).toBeDefined();
    expect((await screen.findAllByText('sharedContext.management.memoryStatDirtyTargets')).length).toBeGreaterThan(0);
    expect((await screen.findAllByText('sharedContext.management.memoryStatPendingJobs')).length).toBeGreaterThan(0);

    const toggle = screen.getByRole('switch');
    expect(toggle.getAttribute('aria-checked')).toBe('false');

    // Click the toggle row — auto-saves
    await act(async () => {
      fireEvent.click(toggle);
    });

    await waitFor(() => expect(patchSharedContextMemorySettingsMock).toHaveBeenCalledWith(
      'srv-1',
      { enablePersonalMemorySync: true },
      expect.objectContaining({
        enablePersonalMemorySync: true,
      }),
    ));
    expect(updateSharedContextRuntimeConfigMock).not.toHaveBeenCalled();
  });

  it('auto-scopes personal memory to the selected project and explains cloud-only personal memory', async () => {
    // Auto-select can run loadMemoryViews twice (initial, then scoped to the
    // active project), so make the cloud mock persistent rather than once.
    getPersonalCloudMemoryMock.mockResolvedValue({
      stats: {
        totalRecords: 16059,
        matchedRecords: 16059,
        recentSummaryCount: 0,
        durableCandidateCount: 16059,
        projectCount: 12,
        stagedEventCount: 0,
        dirtyTargetCount: 0,
        pendingJobCount: 0,
      },
      records: [
        {
          id: 'cloud-personal-large',
          scope: 'personal',
          projectId: 'github.com/acme/repo',
          summary: 'Large synced personal memory set',
          projectionClass: 'durable_memory_candidate',
          sourceEventCount: 8,
          updatedAt: 1700000003000,
        },
      ],
      pendingRecords: [],
    });
    const sent: Array<Record<string, unknown>> = [];
    const messageHandlers = new Set<(message: unknown) => void>();
    const ws = {
      send(message: Record<string, unknown>) {
        sent.push(message);
      },
      onMessage(handler: (message: unknown) => void) {
        messageHandlers.add(handler);
        return () => {
          messageHandlers.delete(handler);
        };
      },
    };

    render(<SharedContextManagementPanel serverId="srv-1" ws={ws as never} />);
    await flush();

    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.tabs.memory'));
    });

    const localQuery = [...sent].reverse().find((message) => message.type === MEMORY_WS.PERSONAL_QUERY);
    expect(localQuery).toBeDefined();

    await act(async () => {
      for (const handler of messageHandlers) handler({
        type: MEMORY_WS.PERSONAL_RESPONSE,
        requestId: localQuery?.requestId,
        stats: {
          totalRecords: 0,
          matchedRecords: 0,
          recentSummaryCount: 0,
          durableCandidateCount: 0,
          projectCount: 0,
          stagedEventCount: 0,
          dirtyTargetCount: 0,
          pendingJobCount: 0,
        },
        records: [],
        pendingRecords: [],
      });
    });

    expect(await screen.findByText('sharedContext.management.memoryProcessedEmptyWithCloud')).toBeDefined();
    expect((await screen.findAllByText('16059')).length).toBeGreaterThan(0);
    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.memoryViewPersonalCloud'));
    });
    expect(await screen.findByText('Large synced personal memory set')).toBeDefined();
  });

  it('adds daemon memory project indexes to the unified project dropdown', async () => {
    const sent: Array<Record<string, unknown>> = [];
    const messageHandlers = new Set<(message: unknown) => void>();
    const ws = {
      send(message: Record<string, unknown>) {
        sent.push(message);
      },
      onMessage(handler: (message: unknown) => void) {
        messageHandlers.add(handler);
        return () => {
          messageHandlers.delete(handler);
        };
      },
    };

    render(<SharedContextManagementPanel serverId="srv-1" ws={ws as never} />);
    await flush();

    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.tabs.memory'));
    });

    const localQuery = [...sent].reverse().find((message) => message.type === MEMORY_WS.PERSONAL_QUERY);
    expect(localQuery).toBeDefined();

    await act(async () => {
      for (const handler of messageHandlers) handler({
        type: MEMORY_WS.PERSONAL_RESPONSE,
        requestId: localQuery?.requestId,
        stats: {
          totalRecords: 42,
          matchedRecords: 42,
          recentSummaryCount: 20,
          durableCandidateCount: 22,
          projectCount: 2,
          stagedEventCount: 0,
          dirtyTargetCount: 0,
          pendingJobCount: 0,
        },
        records: [],
        pendingRecords: [],
        projects: [
          {
            projectId: 'github.com/im4codes/imcodes',
            displayName: 'im4codes/imcodes',
            totalRecords: 40,
            recentSummaryCount: 19,
            durableCandidateCount: 21,
            updatedAt: 1700000005000,
          },
          {
            projectId: 'local/201eaffedeeb',
            totalRecords: 2,
            recentSummaryCount: 1,
            durableCandidateCount: 1,
          },
        ],
      });
    });

    const browseSelect = await screen.findByLabelText('sharedContext.management.memoryBrowseProjectFilter') as HTMLSelectElement;
    const optionValues = Array.from(browseSelect.options).map((option) => option.value);
    expect(optionValues).toContain('github.com/im4codes/imcodes');
    expect(optionValues).toContain('local/201eaffedeeb');

    await act(async () => {
      fireEvent.input(browseSelect, { target: { value: 'github.com/im4codes/imcodes' } });
    });

    await waitFor(() => {
      const filteredQuery = [...sent].reverse().find((message) => (
        message.type === MEMORY_WS.PERSONAL_QUERY
        && message.canonicalRepoId === 'github.com/im4codes/imcodes'
      ));
      expect(filteredQuery).toMatchObject({
        canonicalRepoId: 'github.com/im4codes/imcodes',
        projectId: 'github.com/im4codes/imcodes',
      });
    });
  });

  it('shows actionable daemon and feature-state reasons instead of disabled/unknown-only memory UI', async () => {
    render(<SharedContextManagementPanel serverId="srv-1" />);
    await flush();

    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.tabs.memory'));
    });

    expect((await screen.findAllByText('sharedContext.management.memoryFeatureUnavailable')).length).toBeGreaterThan(0);
    expect(await screen.findByText('sharedContext.management.memoryLocalStatusUnavailable')).toBeDefined();

    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.memoryToolTabPreferences'));
    });
    expect((await screen.findAllByText('sharedContext.management.memoryToolDisabledNoDaemon')).length).toBeGreaterThan(0);
  });

  describe('a failed load names the request and its cause instead of a bare "API 404: not_found"', () => {
    const notFound = () => new ApiError(404, 'not_found');
    const makeWs = () => {
      const sent: Array<Record<string, unknown>> = [];
      return {
        sent,
        ws: {
          send(message: Record<string, unknown>) { sent.push(message); },
          onMessage() { return () => undefined; },
        },
      };
    };

    it('the memory tab keeps every section that loaded when another answers 404 (older server / server the account does not own)', async () => {
      fetchSharedContextRuntimeConfigMock.mockRejectedValue(notFound());
      const { ws, sent } = makeWs();
      render(<SharedContextManagementPanel serverId="srv-1" ws={ws as never} />);
      await flush();
      await act(async () => { fireEvent.click(screen.getByText('sharedContext.management.tabs.memory')); });

      // Each failed request is its own line, in the cause's words, never the raw code.
      await waitFor(() => {
        const sections = [...document.querySelectorAll('[data-load-error]')].map((node) => node.getAttribute('data-load-error')).sort();
        expect(sections).toEqual(['runtimeConfig']);
      });
      expect(screen.getAllByText('sharedContext.management.loadError.not_found')).toHaveLength(1);
      expect(document.body.textContent).not.toContain('API 404');
      // The requests that did not fail still ran and rendered: the local query was sent
      // and the personal cloud memory is on screen.
      expect(sent.some((message) => message.type === MEMORY_WS.PERSONAL_QUERY)).toBe(true);
      expect(getPersonalCloudMemoryMock).toHaveBeenCalled();
      expect(getEnterpriseSharedMemoryMock).not.toHaveBeenCalled();
      expect(document.querySelector('[data-load-error="cloudMemory"]')).toBeNull();
    });

    it('a failing personal cloud request surfaces its load error without blocking local WS memory queries', async () => {
      getPersonalCloudMemoryMock.mockRejectedValue(notFound());
      const { ws, sent } = makeWs();
      render(<SharedContextManagementPanel serverId="srv-1" ws={ws as never} />);
      await flush();
      await act(async () => { fireEvent.click(screen.getByText('sharedContext.management.tabs.memory')); });
      await waitFor(() => expect(document.querySelector('[data-load-error="cloudMemory"]')).not.toBeNull());
      expect(sent.some((message) => message.type === MEMORY_WS.PERSONAL_QUERY)).toBe(true);
      expect(getEnterpriseSharedMemoryMock).not.toHaveBeenCalled();
    });

    it('a load error is shown only on the tabs that display what failed', async () => {
      fetchSharedContextRuntimeConfigMock.mockRejectedValue(notFound());
      const { ws } = makeWs();
      render(<SharedContextManagementPanel serverId="srv-1" ws={ws as never} />);
      await flush();
      await act(async () => { fireEvent.click(screen.getByText('sharedContext.management.tabs.processing')); });
      await waitFor(() => expect(document.querySelector('[data-load-error="runtimeConfig"]')).not.toBeNull());
      await act(async () => { fireEvent.click(screen.getByText('sharedContext.management.tabs.skills')); });
      expect(document.querySelector('[data-load-error]')).toBeNull();
    });

    it('a legacy enterpriseId prop never triggers team or enterprise memory requests', async () => {
      const { ws } = makeWs();
      render(<SharedContextManagementPanel enterpriseId="gone-team" serverId="srv-1" ws={ws as never} />);
      await flush();
      await waitFor(() => expect(getPersonalCloudMemoryMock).toHaveBeenCalled());
      expect(listTeamsMock).not.toHaveBeenCalled();
      expect(getTeamMock).not.toHaveBeenCalled();
      expect(getEnterpriseSharedMemoryMock).not.toHaveBeenCalled();
      expect(document.querySelector('[data-load-error]')).toBeNull();
    });
  });

  it('shows local memory as unavailable instead of rendering zero counts', async () => {
    const sent: Array<Record<string, unknown>> = [];
    const handlers = new Set<(message: unknown) => void>();
    const ws = {
      send(message: Record<string, unknown>) { sent.push(message); },
      onMessage(handler: (message: unknown) => void) { handlers.add(handler); return () => handlers.delete(handler); },
    };
    render(<SharedContextManagementPanel serverId="srv-1" ws={ws as never} />);
    await flush();
    await act(async () => { fireEvent.click(screen.getByText('sharedContext.management.tabs.memory')); });
    const query = [...sent].reverse().find((message) => message.type === MEMORY_WS.PERSONAL_QUERY);
    expect(query).toBeDefined();
    await act(async () => {
      for (const handler of handlers) handler({
        type: MEMORY_WS.PERSONAL_RESPONSE,
        requestId: query?.requestId,
        stats: {
          totalRecords: 0, matchedRecords: 0, recentSummaryCount: 0,
          durableCandidateCount: 0, projectCount: 0, stagedEventCount: 0,
          dirtyTargetCount: 0, pendingJobCount: 0, localUnavailable: true,
        },
        records: [], pendingRecords: [], projects: [],
      });
    });
    expect(await screen.findByText('sharedContext.management.memoryLocalStatusUnavailable')).toBeDefined();
    const processedTab = screen.getByText('sharedContext.management.memoryTabLocalProcessed').closest('button');
    expect(processedTab?.querySelector('span')).toBeNull();
    expect(screen.queryByText('sharedContext.management.memoryProcessedEmptyPending')).toBeNull();
  });

  it('surfaces manual memory save validation instead of silently ignoring clicks', async () => {
    listSharedProjectsMock.mockResolvedValueOnce([]);
    const sent: Array<Record<string, unknown>> = [];
    const ws = {
      send(message: Record<string, unknown>) {
        sent.push(message);
      },
      onMessage() {
        return () => {};
      },
    };

    render(<SharedContextManagementPanel serverId="srv-1" ws={ws as never} />);
    await flush();

    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.tabs.memory'));
    });
    await act(async () => {
      fireEvent.input(screen.getByLabelText('sharedContext.management.memoryManualAddTextLabel'), {
        target: { value: 'Remember this project-specific decision.' },
      });
    });
    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.memoryManualAddSave'));
    });

    expect(sent.some((message) => message.type === MEMORY_WS.CREATE)).toBe(false);
    expect((await screen.findAllByText('sharedContext.management.memoryManualAddProjectRequired')).length).toBeGreaterThan(1);
  });

  it('renders requested-on dependency-blocked memory features as blocked instead of plain disabled', async () => {
    const sent: Array<Record<string, unknown>> = [];
    const messageHandlers = new Set<(message: unknown) => void>();
    const ws = {
      send(message: Record<string, unknown>) {
        sent.push(message);
      },
      onMessage(handler: (message: unknown) => void) {
        messageHandlers.add(handler);
        return () => {
          messageHandlers.delete(handler);
        };
      },
    };

    render(<SharedContextManagementPanel serverId="srv-1" ws={ws as never} />);
    await flush();

    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.tabs.memory'));
    });

    await waitFor(() => expect(sent.some((message) => message.type === MEMORY_WS.FEATURES_QUERY)).toBe(true));
    await screen.findByRole('group', {
      name: 'sharedContext.management.memoryFeatureLabel.preferences: sharedContext.management.memoryFeatureLoading',
    });
    const requestId = [...sent].reverse().find((message) => message.type === MEMORY_WS.FEATURES_QUERY)?.requestId as string | undefined;
    expect(requestId).toBeTruthy();

    await act(async () => {
      for (const handler of messageHandlers) handler({
        type: MEMORY_WS.FEATURES_RESPONSE,
        requestId,
        records: [
          {
            flag: MEMORY_FEATURE_FLAGS_BY_NAME.preferences,
            requested: true,
            enabled: false,
            source: 'persisted_config',
            envKey: 'IMCODES_MEM_FEATURE_PREFERENCES',
            dependencies: [MEMORY_FEATURE_FLAGS_BY_NAME.namespaceRegistry, MEMORY_FEATURE_FLAGS_BY_NAME.observationStore],
            dependencyBlocked: [MEMORY_FEATURE_FLAGS_BY_NAME.namespaceRegistry, MEMORY_FEATURE_FLAGS_BY_NAME.observationStore],
            disabledBehavior: 'Preferences blocked.',
          },
        ],
      });
    });
    await flush();

    expect(await screen.findByRole('group', {
      name: 'sharedContext.management.memoryFeatureLabel.preferences: sharedContext.management.memoryFeatureBlocked',
    })).toBeDefined();
    expect(screen.queryByRole('group', {
      name: 'sharedContext.management.memoryFeatureLabel.preferences: sharedContext.management.memoryFeatureDisabled',
    })).toBeNull();
    expect(screen.getByText('sharedContext.management.memoryFeatureDisableAction')).toBeDefined();
    expect(screen.queryByText(MEMORY_FEATURE_FLAGS_BY_NAME.preferences)).toBeNull();
    expect(screen.queryByText('Preferences blocked.')).toBeNull();
  });

  it('does not render local daemon errors as healthy zero memory stats', async () => {
    const sent: Array<Record<string, unknown>> = [];
    const messageHandlers = new Set<(message: unknown) => void>();
    const ws = {
      send(message: Record<string, unknown>) {
        sent.push(message);
      },
      onMessage(handler: (message: unknown) => void) {
        messageHandlers.add(handler);
        return () => {
          messageHandlers.delete(handler);
        };
      },
    };

    render(<SharedContextManagementPanel serverId="srv-1" ws={ws as never} />);
    await flush();

    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.tabs.memory'));
    });

    const localQuery = [...sent].reverse().find((message) => message.type === MEMORY_WS.PERSONAL_QUERY);
    expect(localQuery).toBeDefined();

    await act(async () => {
      for (const handler of messageHandlers) handler({
        type: MEMORY_WS.PERSONAL_RESPONSE,
        requestId: localQuery?.requestId,
        errorCode: 'management_request_unrouted',
        error: 'missing management context',
        stats: {
          totalRecords: 0,
          matchedRecords: 0,
          recentSummaryCount: 0,
          durableCandidateCount: 0,
          projectCount: 0,
          stagedEventCount: 0,
          dirtyTargetCount: 0,
          pendingJobCount: 0,
        },
        records: [],
        pendingRecords: [],
      });
    });

    expect(await screen.findByText('sharedContext.management.memoryLocalStatusError')).toBeDefined();
    expect(screen.queryByText('sharedContext.management.memoryStatTotal')).toBeNull();
    expect(screen.queryByText('sharedContext.management.memoryProcessedEmptyPending')).toBeNull();
  });

  it('ignores stale cloud memory responses after a newer project filter load starts', async () => {
    const firstCloud = deferred<Awaited<ReturnType<typeof getPersonalCloudMemoryMock>>>();
    const secondCloud = deferred<Awaited<ReturnType<typeof getPersonalCloudMemoryMock>>>();

    const sent: Array<Record<string, unknown>> = [];
    const messageHandlers = new Set<(message: unknown) => void>();
    const ws = {
      send(message: Record<string, unknown>) {
        sent.push(message);
      },
      onMessage(handler: (message: unknown) => void) {
        messageHandlers.add(handler);
        return () => {
          messageHandlers.delete(handler);
        };
      },
    };

    render(
      <SharedContextManagementPanel
        serverId="srv-1"
        ws={ws as never}
        activeProjectDir="/work/repo"
        memoryProjectCandidates={[{
          projectDir: '/work/repo',
          displayName: 'Repo',
          canonicalRepoId: 'github.com/acme/repo',
          source: 'active_session',
        }]}
      />,
    );
    await flush();

    getPersonalCloudMemoryMock
      .mockReturnValueOnce(firstCloud.promise)
      .mockReturnValueOnce(secondCloud.promise);

    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.memoryShowArchived'));
    });
    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.memoryShowArchived'));
    });

    await act(async () => {
      secondCloud.resolve({
        stats: {
          totalRecords: 7,
          matchedRecords: 7,
          recentSummaryCount: 0,
          durableCandidateCount: 7,
          projectCount: 1,
          stagedEventCount: 0,
          dirtyTargetCount: 0,
          pendingJobCount: 0,
        },
        records: [{
          id: 'latest-cloud',
          scope: 'personal',
          projectId: 'github.com/acme/repo',
          summary: 'Latest cloud memory',
          projectionClass: 'durable_memory_candidate',
          sourceEventCount: 1,
          updatedAt: 1700000004000,
        }],
        pendingRecords: [],
      });
      await secondCloud.promise;
    });

    await act(async () => {
      firstCloud.resolve({
        stats: {
          totalRecords: 99,
          matchedRecords: 99,
          recentSummaryCount: 0,
          durableCandidateCount: 99,
          projectCount: 1,
          stagedEventCount: 0,
          dirtyTargetCount: 0,
          pendingJobCount: 0,
        },
        records: [{
          id: 'stale-cloud',
          scope: 'personal',
          projectId: 'github.com/old/repo',
          summary: 'Stale cloud memory',
          projectionClass: 'durable_memory_candidate',
          sourceEventCount: 1,
          updatedAt: 1700000001000,
        }],
        pendingRecords: [],
      });
      await firstCloud.promise;
    });

    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.memoryTabCloud'));
    });
    expect(await screen.findByText('Latest cloud memory')).toBeDefined();
    expect(screen.queryByText('Stale cloud memory')).toBeNull();
  });

  it('deletes local and cloud personal memory records', async () => {
    const sent: Array<Record<string, unknown>> = [];
    const messageHandlers = new Set<(message: unknown) => void>();
    const ws = {
      send(message: Record<string, unknown>) {
        sent.push(message);
      },
      onMessage(handler: (message: unknown) => void) {
        messageHandlers.add(handler);
        return () => {
          messageHandlers.delete(handler);
        };
      },
    };

    render(<SharedContextManagementPanel serverId="srv-1" ws={ws as never} />);
    await flush();

    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.tabs.memory'));
    });

    const localQuery = [...sent].reverse().find((message) => message.type === MEMORY_WS.PERSONAL_QUERY);
    expect(localQuery).toBeDefined();

    await act(async () => {
      for (const handler of messageHandlers) handler({
        type: MEMORY_WS.PERSONAL_RESPONSE,
        requestId: localQuery?.requestId,
        stats: {
          totalRecords: 1,
          matchedRecords: 1,
          recentSummaryCount: 1,
          durableCandidateCount: 0,
          projectCount: 1,
          stagedEventCount: 0,
          dirtyTargetCount: 0,
          pendingJobCount: 0,
        },
        records: [
          {
            id: 'local-personal-1',
            scope: 'personal',
            projectId: 'github.com/acme/repo',
            summary: 'Local personal summary',
            projectionClass: 'recent_summary',
            sourceEventCount: 1,
            updatedAt: 1700000000000,
          },
        ],
        pendingRecords: [],
      });
    });

    await screen.findByText('Local personal summary');
    await act(async () => {
      fireEvent.click((await screen.findAllByText('sharedContext.management.memoryEdit'))[0]);
    });
    const memoryEditField = await screen.findByLabelText('sharedContext.management.memoryEditTextLabel');
    await act(async () => {
      fireEvent.input(memoryEditField, {
        target: { value: 'Edited local personal summary' },
      });
    });
    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.memoryUpdate'));
      fireEvent.click(screen.getByText('sharedContext.management.memoryPin'));
    });
    const updateCommand = sent.find((message) => message.type === MEMORY_WS.UPDATE);
    expect(updateCommand).toMatchObject({
      id: 'local-personal-1',
      text: 'Edited local personal summary',
      canonicalRepoId: 'github.com/acme/repo',
    });
    const pinCommand = sent.find((message) => message.type === MEMORY_WS.PIN);
    expect(pinCommand).toMatchObject({
      id: 'local-personal-1',
      canonicalRepoId: 'github.com/acme/repo',
    });

    const localDeleteButtons = await screen.findAllByText('sharedContext.management.memoryDelete');
    await act(async () => {
      fireEvent.click(localDeleteButtons[0]);
    });
    const deleteCommand = sent.find((message) => message.type === MEMORY_WS.DELETE);
    expect(deleteCommand).toMatchObject({ id: 'local-personal-1' });
    await act(async () => {
      for (const handler of messageHandlers) handler({ type: MEMORY_WS.DELETE_RESPONSE, requestId: deleteCommand?.requestId, success: true });
    });

    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.memoryTabCloud'));
    });
    const cloudDeleteButtons = await screen.findAllByText('sharedContext.management.memoryDelete');
    await act(async () => {
      fireEvent.click(cloudDeleteButtons[0]);
    });
    await waitFor(() => expect(deletePersonalCloudMemoryMock).toHaveBeenCalledWith('cloud-personal-1'));
    expect(deleteEnterpriseSharedMemoryMock).not.toHaveBeenCalled();
  });

  it('resolves directory-only memory project options through the daemon before using the canonical id', async () => {
    const sent: Array<Record<string, unknown>> = [];
    const messageHandlers = new Set<(message: unknown) => void>();
    const ws = {
      send(message: Record<string, unknown>) {
        sent.push(message);
      },
      onMessage(handler: (message: unknown) => void) {
        messageHandlers.add(handler);
        return () => {
          messageHandlers.delete(handler);
        };
      },
    };

    render(
      <SharedContextManagementPanel
        serverId="srv-1"
        ws={ws as never}
        activeProjectDir="/work/repo"
        memoryProjectCandidates={[{
          projectDir: '/work/repo',
          displayName: 'Repo',
          source: 'active_session',
        }]}
      />,
    );
    await flush();

    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.tabs.memory'));
    });

    await waitFor(() => {
      expect(sent.some((message) => message.type === MEMORY_WS.PROJECT_RESOLVE && message.projectDir === '/work/repo')).toBe(true);
    });
    const resolveCommand = [...sent].reverse().find((message) => message.type === MEMORY_WS.PROJECT_RESOLVE);
    await act(async () => {
      for (const handler of messageHandlers) handler({
        type: MEMORY_WS.PROJECT_RESOLVE_RESPONSE,
        requestId: resolveCommand?.requestId,
        success: true,
        status: 'resolved',
        projectDir: '/work/repo',
        canonicalRepoId: 'github.com/acme/repo',
        displayName: 'acme/repo',
      });
    });

    await waitFor(() => {
      // The dir-only project resolves to its canonical id and is auto-selected,
      // so the personal query is scoped to the canonical id (not the directory).
      const latestPersonalQuery = [...sent].reverse().find((message) => message.type === MEMORY_WS.PERSONAL_QUERY);
      expect(latestPersonalQuery).toMatchObject({
        canonicalRepoId: 'github.com/acme/repo',
        projectId: 'github.com/acme/repo',
      });
    });

    await act(async () => {
      const browseSelect = screen.getByLabelText('sharedContext.management.memoryBrowseProjectFilter') as HTMLSelectElement;
      fireEvent.input(browseSelect, { target: { value: 'github.com/acme/repo' } });
    });

    await waitFor(() => {
      const latestPersonalQuery = [...sent].reverse().find((message) => (
        message.type === MEMORY_WS.PERSONAL_QUERY
        && message.canonicalRepoId === 'github.com/acme/repo'
      ));
      expect(latestPersonalQuery).toMatchObject({
        canonicalRepoId: 'github.com/acme/repo',
        projectId: 'github.com/acme/repo',
      });
    });
    expect(screen.getAllByText('github.com/acme/repo').length).toBeGreaterThan(0);
    expect(screen.getAllByText('/work/repo').length).toBeGreaterThan(0);
  });

  it('exposes post-1.1 preference, skill, markdown, and observation management controls', async () => {
    const sent: Array<Record<string, unknown>> = [];
    const messageHandlers = new Set<(message: unknown) => void>();
    const ws = {
      send(message: Record<string, unknown>) {
        sent.push(message);
      },
      onMessage(handler: (message: unknown) => void) {
        messageHandlers.add(handler);
        return () => {
          messageHandlers.delete(handler);
        };
      },
    };

    render(<SharedContextManagementPanel serverId="srv-1" ws={ws as never} />);
    await flush();

    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.tabs.memory'));
    });

    await waitFor(() => expect(sent.some((message) => message.type === MEMORY_WS.PREF_QUERY)).toBe(true));
    expect(sent.some((message) => message.type === MEMORY_WS.FEATURES_QUERY)).toBe(true);
    expect(sent.some((message) => message.type === MEMORY_WS.SKILL_QUERY)).toBe(true);
    expect(sent.some((message) => message.type === MEMORY_WS.OBSERVATION_QUERY)).toBe(true);
    const latestRequestId = (type: string) => [...sent].reverse().find((message) => message.type === type)?.requestId as string | undefined;
    const latestCommand = (type: string) => [...sent].reverse().find((message) => message.type === type) as Record<string, unknown> | undefined;
    await act(async () => {
      fireEvent.input(screen.getByPlaceholderText('sharedContext.management.memoryPreferenceTextPlaceholder'), {
        target: { value: 'Prefer ignored stale response.' },
      });
    });
    expect(screen.getByText('sharedContext.management.memoryPreferenceSave')).toHaveProperty('disabled', true);
    await act(async () => {
      for (const handler of messageHandlers) handler({
        type: MEMORY_WS.PREF_RESPONSE,
        requestId: 'stale-or-other-tab',
        featureEnabled: true,
        records: [{
          id: 'pref-stale',
          userId: 'daemon-local',
          text: 'Stale response should not render.',
          fingerprint: 'fp-stale',
          origin: 'user_note',
          state: 'active',
          createdAt: 1700000000000,
          updatedAt: 1700000000000,
        }],
      });
    });
    expect(screen.queryByText('Stale response should not render.')).toBeNull();

    await act(async () => {
      for (const handler of messageHandlers) handler({
        type: MEMORY_WS.FEATURES_RESPONSE,
        requestId: latestRequestId(MEMORY_WS.FEATURES_QUERY),
        records: [
          { flag: MEMORY_FEATURE_FLAGS_BY_NAME.preferences, enabled: true, disabledBehavior: 'Preferences enabled.' },
          { flag: MEMORY_FEATURE_FLAGS_BY_NAME.mdIngest, enabled: true, disabledBehavior: 'MD ingest enabled.' },
          { flag: MEMORY_FEATURE_FLAGS_BY_NAME.skills, enabled: true, disabledBehavior: 'Skills enabled.' },
          { flag: MEMORY_FEATURE_FLAGS_BY_NAME.skillAutoCreation, enabled: true, disabledBehavior: 'Skill review enabled.' },
          { flag: MEMORY_FEATURE_FLAGS_BY_NAME.observationStore, enabled: true, disabledBehavior: 'Observation store enabled.' },
          { flag: MEMORY_FEATURE_FLAGS_BY_NAME.namespaceRegistry, enabled: true, disabledBehavior: 'Namespace registry enabled.' },
        ],
      });
      for (const handler of messageHandlers) handler({
        type: MEMORY_WS.PREF_RESPONSE,
        requestId: latestRequestId(MEMORY_WS.PREF_QUERY),
        featureEnabled: true,
        records: [{
          id: 'pref-1',
          userId: 'daemon-local',
          text: 'Always prefer tests.',
          fingerprint: 'fp-pref',
          origin: 'user_note',
          state: 'active',
          createdAt: 1700000000000,
          updatedAt: 1700000000000,
        }],
      });
      for (const handler of messageHandlers) handler({
        type: MEMORY_WS.SKILL_RESPONSE,
        requestId: latestRequestId(MEMORY_WS.SKILL_QUERY),
        featureEnabled: true,
        entries: [{
          key: 'typescript/test-runner',
          layer: 'user_default',
          name: 'Test Runner',
          category: 'typescript',
          description: 'Run focused tests.',
          displayPath: '~/.imcodes/skills/typescript/test-runner.md',
          uri: 'skill://user_default/typescript%2Ftest-runner',
          fingerprint: 'fp-skill',
          updatedAt: 1700000001000,
        }],
      });
      for (const handler of messageHandlers) handler({
        type: MEMORY_WS.OBSERVATION_RESPONSE,
        requestId: latestRequestId(MEMORY_WS.OBSERVATION_QUERY),
        featureEnabled: true,
        records: [{
          id: 'obs-1',
          scope: 'personal',
          class: 'decision',
          origin: 'chat_compacted',
          state: 'active',
          text: 'Use registry hints for skills.',
          fingerprint: 'fp-obs',
          namespaceId: 'ns-1',
          updatedAt: 1700000002000,
          createdAt: 1700000002000,
        }],
      });
    });

    expect(await screen.findByText('Always prefer tests.')).toBeDefined();
    expect(await screen.findByText('Test Runner')).toBeDefined();
    expect(await screen.findByText('Use registry hints for skills.')).toBeDefined();
    expect(await screen.findByText('sharedContext.management.memoryFeatureStatusTitle')).toBeDefined();
    expect(screen.getByLabelText('sharedContext.management.memoryFeatureLabel.preferences: sharedContext.management.memoryFeatureEnabled')).toBeDefined();
    expect(screen.getAllByText('sharedContext.management.memoryFeatureDisableAction').length).toBeGreaterThan(0);

    await act(async () => {
      fireEvent.click(screen.getAllByText('sharedContext.management.memoryFeatureDisableAction')[0]);
    });
    const featureSet = latestCommand(MEMORY_WS.FEATURES_SET);
    expect(featureSet).toMatchObject({
      type: MEMORY_WS.FEATURES_SET,
      flag: MEMORY_FEATURE_FLAGS_BY_NAME.preferences,
      enabled: false,
    });
    await act(async () => {
      for (const handler of messageHandlers) handler({
        type: MEMORY_WS.FEATURES_SET_RESPONSE,
        requestId: featureSet?.requestId,
        success: true,
        flag: MEMORY_FEATURE_FLAGS_BY_NAME.preferences,
        requested: false,
        enabled: false,
        records: [
          { flag: MEMORY_FEATURE_FLAGS_BY_NAME.preferences, requested: false, enabled: false, source: 'persisted_config', envKey: 'IMCODES_MEM_FEATURE_PREFERENCES', dependencies: [], dependencyBlocked: [], disabledBehavior: 'Preferences disabled.' },
          { flag: MEMORY_FEATURE_FLAGS_BY_NAME.mdIngest, requested: true, enabled: true, source: 'persisted_config', envKey: 'IMCODES_MEM_FEATURE_MD_INGEST', dependencies: [], dependencyBlocked: [], disabledBehavior: 'MD ingest enabled.' },
          { flag: MEMORY_FEATURE_FLAGS_BY_NAME.skills, requested: true, enabled: true, source: 'persisted_config', envKey: 'IMCODES_MEM_FEATURE_SKILLS', dependencies: [], dependencyBlocked: [], disabledBehavior: 'Skills enabled.' },
          { flag: MEMORY_FEATURE_FLAGS_BY_NAME.skillAutoCreation, requested: true, enabled: true, source: 'persisted_config', envKey: 'IMCODES_MEM_FEATURE_SKILL_AUTO_CREATION', dependencies: [], dependencyBlocked: [], disabledBehavior: 'Skill review enabled.' },
          { flag: MEMORY_FEATURE_FLAGS_BY_NAME.observationStore, requested: true, enabled: true, source: 'persisted_config', envKey: 'IMCODES_MEM_FEATURE_OBSERVATION_STORE', dependencies: [], dependencyBlocked: [], disabledBehavior: 'Observation store enabled.' },
          { flag: MEMORY_FEATURE_FLAGS_BY_NAME.namespaceRegistry, requested: true, enabled: true, source: 'persisted_config', envKey: 'IMCODES_MEM_FEATURE_NAMESPACE_REGISTRY', dependencies: [], dependencyBlocked: [], disabledBehavior: 'Namespace registry enabled.' },
        ],
      });
    });
    expect(await screen.findByText('sharedContext.notice.memoryFeatureDisabled')).toBeDefined();
    await act(async () => {
      for (const handler of messageHandlers) handler({
        type: MEMORY_WS.FEATURES_RESPONSE,
        requestId: latestRequestId(MEMORY_WS.FEATURES_QUERY),
        records: [
          { flag: MEMORY_FEATURE_FLAGS_BY_NAME.preferences, requested: false, enabled: false, source: 'persisted_config', envKey: 'IMCODES_MEM_FEATURE_PREFERENCES', dependencies: [], dependencyBlocked: [], disabledBehavior: 'Preferences disabled.' },
          { flag: MEMORY_FEATURE_FLAGS_BY_NAME.mdIngest, requested: true, enabled: true, source: 'persisted_config', envKey: 'IMCODES_MEM_FEATURE_MD_INGEST', dependencies: [], dependencyBlocked: [], disabledBehavior: 'MD ingest enabled.' },
          { flag: MEMORY_FEATURE_FLAGS_BY_NAME.skills, requested: true, enabled: true, source: 'persisted_config', envKey: 'IMCODES_MEM_FEATURE_SKILLS', dependencies: [], dependencyBlocked: [], disabledBehavior: 'Skills enabled.' },
          { flag: MEMORY_FEATURE_FLAGS_BY_NAME.skillAutoCreation, requested: true, enabled: true, source: 'persisted_config', envKey: 'IMCODES_MEM_FEATURE_SKILL_AUTO_CREATION', dependencies: [], dependencyBlocked: [], disabledBehavior: 'Skill review enabled.' },
          { flag: MEMORY_FEATURE_FLAGS_BY_NAME.observationStore, requested: true, enabled: true, source: 'persisted_config', envKey: 'IMCODES_MEM_FEATURE_OBSERVATION_STORE', dependencies: [], dependencyBlocked: [], disabledBehavior: 'Observation store enabled.' },
          { flag: MEMORY_FEATURE_FLAGS_BY_NAME.namespaceRegistry, requested: true, enabled: true, source: 'persisted_config', envKey: 'IMCODES_MEM_FEATURE_NAMESPACE_REGISTRY', dependencies: [], dependencyBlocked: [], disabledBehavior: 'Namespace registry enabled.' },
        ],
      });
    });
    expect(screen.getByLabelText('sharedContext.management.memoryFeatureLabel.preferences: sharedContext.management.memoryFeatureDisabled')).toBeDefined();
    expect(screen.getAllByText('sharedContext.management.memoryFeatureEnableAction').length).toBeGreaterThan(0);
    await act(async () => {
      for (const handler of messageHandlers) handler({
        type: MEMORY_WS.FEATURES_RESPONSE,
        requestId: latestRequestId(MEMORY_WS.FEATURES_QUERY),
        records: [
          { flag: MEMORY_FEATURE_FLAGS_BY_NAME.preferences, requested: true, enabled: true, source: 'persisted_config', envKey: 'IMCODES_MEM_FEATURE_PREFERENCES', dependencies: [], dependencyBlocked: [], disabledBehavior: 'Preferences enabled.' },
          { flag: MEMORY_FEATURE_FLAGS_BY_NAME.mdIngest, requested: true, enabled: true, source: 'persisted_config', envKey: 'IMCODES_MEM_FEATURE_MD_INGEST', dependencies: [], dependencyBlocked: [], disabledBehavior: 'MD ingest enabled.' },
          { flag: MEMORY_FEATURE_FLAGS_BY_NAME.skills, requested: true, enabled: true, source: 'persisted_config', envKey: 'IMCODES_MEM_FEATURE_SKILLS', dependencies: [], dependencyBlocked: [], disabledBehavior: 'Skills enabled.' },
          { flag: MEMORY_FEATURE_FLAGS_BY_NAME.skillAutoCreation, requested: true, enabled: true, source: 'persisted_config', envKey: 'IMCODES_MEM_FEATURE_SKILL_AUTO_CREATION', dependencies: [], dependencyBlocked: [], disabledBehavior: 'Skill review enabled.' },
          { flag: MEMORY_FEATURE_FLAGS_BY_NAME.observationStore, requested: true, enabled: true, source: 'persisted_config', envKey: 'IMCODES_MEM_FEATURE_OBSERVATION_STORE', dependencies: [], dependencyBlocked: [], disabledBehavior: 'Observation store enabled.' },
          { flag: MEMORY_FEATURE_FLAGS_BY_NAME.namespaceRegistry, requested: true, enabled: true, source: 'persisted_config', envKey: 'IMCODES_MEM_FEATURE_NAMESPACE_REGISTRY', dependencies: [], dependencyBlocked: [], disabledBehavior: 'Namespace registry enabled.' },
        ],
      });
    });

    expect(screen.getByPlaceholderText('sharedContext.management.memoryPreferenceTextPlaceholder')).toBeDefined();
    expect(screen.getByText('sharedContext.management.memoryPreferenceSave')).toBeDefined();

    await act(async () => {
      fireEvent.input(screen.getByLabelText('sharedContext.management.memoryToolProjectSelector'), {
        target: { value: 'github.com/acme/repo' },
      });
      fireEvent.input(screen.getAllByPlaceholderText('sharedContext.management.memoryProjectPlaceholder')[0], {
        target: { value: 'github.com/acme/repo' },
      });
      fireEvent.input(screen.getAllByPlaceholderText('sharedContext.management.memoryProjectDirPlaceholder')[0], {
        target: { value: '/work/repo' },
      });
    });
    await act(async () => {
      fireEvent.input(screen.getByLabelText('sharedContext.management.memoryManualAddTextLabel'), {
        target: { value: 'Remember the local test command.' },
      });
    });
    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.memoryManualAddSave'));
    });
    const memoryCreate = latestCommand(MEMORY_WS.CREATE);
    expect(memoryCreate).toMatchObject({
      type: MEMORY_WS.CREATE,
      text: 'Remember the local test command.',
      projectionClass: 'durable_memory_candidate',
      canonicalRepoId: 'github.com/acme/repo',
      projectDir: '/work/repo',
    });
    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.memoryPreferenceSave'));
    });
    const prefCreate = latestCommand(MEMORY_WS.PREF_CREATE);
    expect(prefCreate).toMatchObject({
      type: MEMORY_WS.PREF_CREATE,
      text: 'Prefer ignored stale response.',
    });
    expect(prefCreate).not.toHaveProperty('userId');
    expect(prefCreate).not.toHaveProperty('actorId');
    expect(prefCreate).not.toHaveProperty('role');

    await act(async () => {
      fireEvent.click(screen.getAllByText('sharedContext.management.memoryEdit')[0]);
      fireEvent.input(screen.getByPlaceholderText('sharedContext.management.memoryPreferenceTextPlaceholder'), {
        target: { value: 'Always prefer focused tests.' },
      });
    });
    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.memoryPreferenceUpdate'));
    });
    const prefUpdate = latestCommand(MEMORY_WS.PREF_UPDATE);
    expect(prefUpdate).toMatchObject({
      type: MEMORY_WS.PREF_UPDATE,
      id: 'pref-1',
      text: 'Always prefer focused tests.',
    });

    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.memorySkillRebuildRegistry'));
      fireEvent.click(screen.getByText('sharedContext.management.memorySkillPreview'));
    });
    const rebuildCommand = latestCommand(MEMORY_WS.SKILL_REBUILD);
    expect(rebuildCommand).toMatchObject({
      type: MEMORY_WS.SKILL_REBUILD,
      projectDir: '/work/repo',
      canonicalRepoId: 'github.com/acme/repo',
    });
    const readCommand = latestCommand(MEMORY_WS.SKILL_READ);
    expect(readCommand).toMatchObject({
      type: MEMORY_WS.SKILL_READ,
      key: 'typescript/test-runner',
      layer: 'user_default',
      projectDir: '/work/repo',
      canonicalRepoId: 'github.com/acme/repo',
    });

    await act(async () => {
      for (const handler of messageHandlers) handler({
        type: MEMORY_WS.SKILL_READ_RESPONSE,
        requestId: readCommand?.requestId,
        success: true,
        key: 'typescript/test-runner',
        layer: 'user_default',
        content: '# Test Runner\nUse pnpm test.',
      });
    });
    expect(await screen.findByText(/Use pnpm test/)).toBeDefined();

    expect(screen.getAllByPlaceholderText('sharedContext.management.memoryProjectDirPlaceholder').length).toBeGreaterThan(0);
    expect(screen.getByText('sharedContext.management.memoryMdIngestRun')).toBeDefined();
    expect(screen.getByText('sharedContext.management.memoryPromotionHelp')).toBeDefined();

    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.memoryMdIngestRun'));
      fireEvent.click(screen.getByText('sharedContext.management.memoryToolTabObservations'));
    });
    await act(async () => {
      const editButtons = screen.getAllByText('sharedContext.management.memoryEdit');
      fireEvent.click(editButtons[editButtons.length - 1]);
    });
    const observationEditField = await screen.findByLabelText('sharedContext.management.memoryObservationEditTextLabel');
    await act(async () => {
      fireEvent.input(observationEditField, {
        target: { value: 'Use on-demand registry hints for skills.' },
      });
    });
    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.memoryObservationUpdate'));
    });
    await act(async () => {
      const deleteButtons = screen.getAllByText('sharedContext.management.memoryDelete');
      fireEvent.click(deleteButtons[deleteButtons.length - 1]);
      fireEvent.click(screen.getByText('sharedContext.management.memoryObservationPromoteTo'));
    });
    const mdIngestCommand = latestCommand(MEMORY_WS.MD_INGEST_RUN);
    expect(mdIngestCommand).toMatchObject({
      type: MEMORY_WS.MD_INGEST_RUN,
      projectDir: '/work/repo',
      canonicalRepoId: 'github.com/acme/repo',
      scope: 'personal',
    });
    expect(mdIngestCommand).not.toHaveProperty('projectId');
    const observationUpdate = latestCommand(MEMORY_WS.OBSERVATION_UPDATE);
    expect(observationUpdate).toMatchObject({
      type: MEMORY_WS.OBSERVATION_UPDATE,
      id: 'obs-1',
      expectedFromScope: 'personal',
      text: 'Use on-demand registry hints for skills.',
    });
    const observationDelete = latestCommand(MEMORY_WS.OBSERVATION_DELETE);
    expect(observationDelete).toMatchObject({
      type: MEMORY_WS.OBSERVATION_DELETE,
      id: 'obs-1',
      expectedFromScope: 'personal',
    });
    expect(latestCommand(MEMORY_WS.OBSERVATION_PROMOTE)).toBeUndefined();
    expect(screen.getByText('sharedContext.management.memoryPromotionConfirmTitle')).toBeDefined();
    expect(screen.getByText('sharedContext.management.memoryPromotionConfirmBody')).toBeDefined();

    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.memoryPromotionConfirmAction'));
    });
    const promoteCommand = latestCommand(MEMORY_WS.OBSERVATION_PROMOTE);
    expect(promoteCommand).toMatchObject({
      type: MEMORY_WS.OBSERVATION_PROMOTE,
      id: 'obs-1',
      projectDir: '/work/repo',
      canonicalRepoId: 'github.com/acme/repo',
      expectedFromScope: 'personal',
      toScope: 'project_shared',
    });
  });

  it('toggles Auto and Manual model selection mode, switches to Manual on manual edits, and preserves Auto across personal sync toggles', async () => {
    fetchSharedContextRuntimeConfigMock.mockResolvedValue({
      snapshot: {
        persisted: {
          modelSelectionMode: 'auto',
          primaryContextBackend: 'codex-sdk',
          primaryContextModel: 'gpt-6-luna',
          primaryContextPreset: undefined,
          backupContextBackend: 'codex-sdk',
          backupContextModel: 'gpt-6-luna',
          backupContextPreset: undefined,
          enablePersonalMemorySync: false,
          memoryRecallMinScore: 0.45,
          memoryScoringWeights: { similarity: 0.4, recency: 0.25, frequency: 0.15, project: 0.2 },
        },
        effective: {
          modelSelectionMode: 'auto',
          primaryContextBackend: 'codex-sdk',
          primaryContextModel: 'gpt-6-luna',
          primaryContextPreset: undefined,
          backupContextBackend: 'codex-sdk',
          backupContextModel: 'gpt-6-luna',
          backupContextPreset: undefined,
          enablePersonalMemorySync: false,
          memoryRecallMinScore: 0.45,
          memoryScoringWeights: { similarity: 0.4, recency: 0.25, frequency: 0.15, project: 0.2 },
        },
        envPrimaryOverrideActive: false,
        envBackupOverrideActive: false,
        defaultPrimaryContextBackend: 'codex-sdk',
        defaultPrimaryContextModel: 'gpt-6-luna',
      },
    });

    render(<SharedContextManagementPanel serverId="srv-1" />);
    await flush();

    // Toggling personal memory sync on the Memory tab must preserve modelSelectionMode: 'auto'.
    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.tabs.memory'));
    });
    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.memoryTabLocalPending'));
    });
    const toggle = await screen.findByRole('switch');
    await act(async () => {
      fireEvent.click(toggle);
    });
    await waitFor(() => expect(patchSharedContextMemorySettingsMock).toHaveBeenLastCalledWith(
      'srv-1',
      { enablePersonalMemorySync: true },
      expect.objectContaining({
        modelSelectionMode: 'auto',
        enablePersonalMemorySync: true,
      }),
    ));
    expect(updateSharedContextRuntimeConfigMock).not.toHaveBeenCalled();

    // Switch to Processing tab and verify Auto mode UI state.
    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.tabs.processing'));
    });
    const autoBtn = await screen.findByLabelText('sharedContext.management.processingModeAuto');
    const manualBtn = screen.getByLabelText('sharedContext.management.processingModeManual');
    expect(autoBtn.getAttribute('aria-pressed')).toBe('true');
    expect(manualBtn.getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByText('sharedContext.management.processingModeAutoHint')).toBeDefined();

    // Selecting a different primary backend automatically switches the mode to 'manual'.
    await act(async () => {
      fireEvent.click(screen.getByLabelText('sharedContext.management.processingPrimaryBackend: claude-code-sdk'));
    });
    expect(manualBtn.getAttribute('aria-pressed')).toBe('true');
    expect(autoBtn.getAttribute('aria-pressed')).toBe('false');

    await act(async () => {
      fireEvent.click(screen.getAllByText('sharedContext.management.processingSave')[0]);
    });
    await waitFor(() => expect(updateSharedContextRuntimeConfigMock).toHaveBeenLastCalledWith('srv-1', expect.objectContaining({
      modelSelectionMode: 'manual',
      primaryContextBackend: 'claude-code-sdk',
      primaryContextModel: 'haiku',
    })));

    // Clicking Auto switches back to 'auto' and persists 'auto'.
    await act(async () => {
      fireEvent.click(autoBtn);
    });
    expect(autoBtn.getAttribute('aria-pressed')).toBe('true');
    await act(async () => {
      fireEvent.click(screen.getAllByText('sharedContext.management.processingSave')[0]);
    });
    await waitFor(() => expect(updateSharedContextRuntimeConfigMock).toHaveBeenLastCalledWith('srv-1', expect.objectContaining({
      modelSelectionMode: 'auto',
    })));
  });

  it('does not submit uncommitted Manual model edits when saving personal sync, recall threshold, or scoring weights, and preserves Manual codex-sdk gpt-5.4', async () => {
    fetchSharedContextRuntimeConfigMock.mockResolvedValue({
      snapshot: {
        persisted: {
          modelSelectionMode: 'auto',
          primaryContextBackend: 'claude-code-sdk',
          primaryContextModel: 'MiniMax-M2.7',
          primaryContextPreset: 'Claude Team',
          backupContextBackend: 'codex-sdk',
          backupContextModel: 'gpt-6-luna',
          backupContextPreset: undefined,
          enablePersonalMemorySync: false,
          memoryRecallMinScore: 0.45,
          memoryScoringWeights: { similarity: 0.4, recency: 0.25, frequency: 0.15, project: 0.2 },
        },
        effective: {
          modelSelectionMode: 'auto',
          primaryContextBackend: 'claude-code-sdk',
          primaryContextModel: 'MiniMax-M2.7',
          primaryContextPreset: 'Claude Team',
          backupContextBackend: 'codex-sdk',
          backupContextModel: 'gpt-6-luna',
          backupContextPreset: undefined,
          enablePersonalMemorySync: false,
          memoryRecallMinScore: 0.45,
          memoryScoringWeights: { similarity: 0.4, recency: 0.25, frequency: 0.15, project: 0.2 },
        },
        envPrimaryOverrideActive: false,
        envBackupOverrideActive: false,
        defaultPrimaryContextBackend: 'codex-sdk',
        defaultPrimaryContextModel: 'gpt-6-luna',
      },
    });
    updateSharedContextRuntimeConfigMock.mockImplementation(async (_serverId: string, payload: Record<string, unknown>) => ({
      snapshot: {
        persisted: payload,
        effective: payload,
        envPrimaryOverrideActive: false,
        envBackupOverrideActive: false,
        defaultPrimaryContextBackend: 'codex-sdk',
        defaultPrimaryContextModel: 'gpt-6-luna',
      },
    }));

    render(<SharedContextManagementPanel serverId="srv-1" />);
    await flush();

    // Edit model draft to Manual Codex gpt-5.4 (primary & backup), WITHOUT clicking Processing Save.
    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.tabs.processing'));
    });
    await act(async () => {
      fireEvent.click(screen.getByLabelText('sharedContext.management.processingPrimaryBackend: codex-sdk'));
      fireEvent.click(screen.getByLabelText('sharedContext.management.processingBackupBackend: codex-sdk'));
    });
    const primaryModelSelect = await screen.findByLabelText('primary:model');
    const backupModelSelect = await screen.findByLabelText('backup:model');
    await act(async () => {
      fireEvent.input(primaryModelSelect, { target: { value: 'gpt-5.4' } });
      fireEvent.input(backupModelSelect, { target: { value: 'gpt-5.6' } });
    });
    expect((screen.getByLabelText('sharedContext.management.processingModeManual')).getAttribute('aria-pressed')).toBe('true');

    // Switch to Memory tab and save all 3 memory controls -> must keep persisted Auto + Claude Team preset!
    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.tabs.memory'));
    });
    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.memoryTabLocalPending'));
    });
    const toggle = await screen.findByRole('switch');
    await act(async () => {
      fireEvent.click(toggle);
    });
    await waitFor(() => expect(patchSharedContextMemorySettingsMock).toHaveBeenLastCalledWith(
      'srv-1',
      { enablePersonalMemorySync: true },
      expect.objectContaining({
        modelSelectionMode: 'auto',
        primaryContextBackend: 'claude-code-sdk',
        primaryContextModel: 'MiniMax-M2.7',
        primaryContextPreset: 'Claude Team',
        enablePersonalMemorySync: true,
      }),
    ));

    const thresholdInput = screen.getByLabelText('sharedContext.management.memoryRecallThresholdLabel') as HTMLInputElement;
    fireEvent.input(thresholdInput, { target: { value: '0.52', valueAsNumber: 0.52 } });
    await act(async () => {
      fireEvent.click(screen.getAllByText('sharedContext.management.processingSave')[0]);
    });
    await waitFor(() => expect(patchSharedContextMemorySettingsMock).toHaveBeenLastCalledWith(
      'srv-1',
      { memoryRecallMinScore: 0.52 },
      expect.objectContaining({
        modelSelectionMode: 'auto',
        primaryContextBackend: 'claude-code-sdk',
        primaryContextModel: 'MiniMax-M2.7',
        primaryContextPreset: 'Claude Team',
        memoryRecallMinScore: 0.52,
      }),
    ));

    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.memoryAdvancedScoringShow'));
    });
    const simInput = await screen.findByLabelText('sharedContext.management.memoryWeightSimilarity') as HTMLInputElement;
    fireEvent.input(simInput, { target: { value: '0.5', valueAsNumber: 0.5 } });
    await act(async () => {
      fireEvent.click(screen.getAllByText('sharedContext.management.processingSave')[1]);
    });
    await waitFor(() => expect(patchSharedContextMemorySettingsMock).toHaveBeenLastCalledWith(
      'srv-1',
      {
        memoryScoringWeights: expect.objectContaining({
          similarity: expect.any(Number),
        }),
      },
      expect.objectContaining({
        modelSelectionMode: 'auto',
        primaryContextBackend: 'claude-code-sdk',
        primaryContextModel: 'MiniMax-M2.7',
        primaryContextPreset: 'Claude Team',
      }),
    ));
    expect(updateSharedContextRuntimeConfigMock).not.toHaveBeenCalled();

    // Hero refresh on Memory tab must also preserve the uncommitted Manual gpt-5.4/gpt-5.6 draft!
    const runtimeCallsBeforeRefresh = fetchSharedContextRuntimeConfigMock.mock.calls.length;
    await act(async () => {
      fireEvent.click(screen.getAllByText('sharedContext.refresh')[0]);
    });
    await flush();
    await waitFor(() => expect(fetchSharedContextRuntimeConfigMock.mock.calls.length).toBeGreaterThan(runtimeCallsBeforeRefresh));

    // Returning to Processing tab still shows the uncommitted Manual gpt-5.4/gpt-5.6 draft, and saving it sends Manual + gpt-5.4/gpt-5.6!
    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.tabs.processing'));
    });
    expect((screen.getByLabelText('sharedContext.management.processingModeManual')).getAttribute('aria-pressed')).toBe('true');
    expect((screen.getByLabelText('primary:model') as HTMLSelectElement).value).toBe('gpt-5.4');
    expect((screen.getByLabelText('backup:model') as HTMLSelectElement).value).toBe('gpt-5.6');

    await act(async () => {
      fireEvent.click(screen.getAllByText('sharedContext.management.processingSave')[0]);
    });
    await waitFor(() => expect(updateSharedContextRuntimeConfigMock).toHaveBeenLastCalledWith('srv-1', expect.objectContaining({
      modelSelectionMode: 'manual',
      primaryContextBackend: 'codex-sdk',
      primaryContextModel: 'gpt-5.4',
      backupContextBackend: 'codex-sdk',
      backupContextModel: 'gpt-5.6',
    })));
  });

  it('blocks memory-side saves while runtime config GET is pending or failed, then enables and preserves persisted Manual + preset once loaded', async () => {
    const manualSnapshot = {
      snapshot: {
        persisted: {
          modelSelectionMode: 'manual',
          primaryContextBackend: 'claude-code-sdk',
          primaryContextModel: 'MiniMax-M2.7',
          primaryContextPreset: 'Claude Team',
          backupContextBackend: 'codex-sdk',
          backupContextModel: 'gpt-6-luna',
          enablePersonalMemorySync: false,
          memoryRecallMinScore: 0.45,
          memoryScoringWeights: { similarity: 0.4, recency: 0.25, frequency: 0.15, project: 0.2 },
        },
        effective: {
          modelSelectionMode: 'manual',
          primaryContextBackend: 'claude-code-sdk',
          primaryContextModel: 'MiniMax-M2.7',
          primaryContextPreset: 'Claude Team',
          backupContextBackend: 'codex-sdk',
          backupContextModel: 'gpt-6-luna',
          enablePersonalMemorySync: false,
          memoryRecallMinScore: 0.45,
          memoryScoringWeights: { similarity: 0.4, recency: 0.25, frequency: 0.15, project: 0.2 },
        },
        envPrimaryOverrideActive: false,
        envBackupOverrideActive: false,
        defaultPrimaryContextBackend: 'codex-sdk',
        defaultPrimaryContextModel: 'gpt-6-luna',
      },
    };
    let resolvePending!: (value: unknown) => void;
    fetchSharedContextRuntimeConfigMock.mockImplementation(() => new Promise((resolve) => {
      resolvePending = resolve;
    }));

    const { rerender } = render(<SharedContextManagementPanel serverId="srv-1" />);

    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.tabs.memory'));
    });
    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.memoryAdvancedScoringShow'));
    });

    // 1. While initial GET is pending: both recall threshold and weights save buttons are disabled and emit no PUTs.
    const pendingSaveButtons = screen.getAllByText('sharedContext.management.processingSave') as HTMLButtonElement[];
    expect(pendingSaveButtons).toHaveLength(2);
    expect(pendingSaveButtons[0].disabled).toBe(true);
    expect(pendingSaveButtons[1].disabled).toBe(true);
    await act(async () => {
      fireEvent.click(pendingSaveButtons[0]);
      fireEvent.click(pendingSaveButtons[1]);
    });
    expect(patchSharedContextMemorySettingsMock).not.toHaveBeenCalled();
    expect(updateSharedContextRuntimeConfigMock).not.toHaveBeenCalled();

    // 2. Resolve srv-1 GET, then switch to srv-2 with a failing GET -> clears stale snapshot and keeps saves blocked.
    await act(async () => {
      resolvePending(manualSnapshot);
    });
    await flush();

    fetchSharedContextRuntimeConfigMock.mockRejectedValue(new Error('network_down'));
    await act(async () => {
      rerender(<SharedContextManagementPanel serverId="srv-2" />);
    });
    await flush();

    const failedSaveButtons = screen.getAllByText('sharedContext.management.processingSave') as HTMLButtonElement[];
    expect(failedSaveButtons).toHaveLength(2);
    expect(failedSaveButtons[0].disabled).toBe(true);
    expect(failedSaveButtons[1].disabled).toBe(true);
    await act(async () => {
      fireEvent.click(failedSaveButtons[0]);
      fireEvent.click(failedSaveButtons[1]);
    });
    expect(patchSharedContextMemorySettingsMock).not.toHaveBeenCalled();
    expect(updateSharedContextRuntimeConfigMock).not.toHaveBeenCalled();

    // 3. Recover on srv-2 -> saving recall and weights sends narrow single-field patches without model fields.
    fetchSharedContextRuntimeConfigMock.mockResolvedValue(manualSnapshot);
    patchSharedContextMemorySettingsMock.mockResolvedValue(manualSnapshot);
    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.tabs.processing'));
    });
    await flush();
    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.tabs.memory'));
    });
    await flush();

    const enabledSaveButtons = screen.getAllByText('sharedContext.management.processingSave') as HTMLButtonElement[];
    expect(enabledSaveButtons).toHaveLength(2);
    expect(enabledSaveButtons[0].disabled).toBe(false);
    expect(enabledSaveButtons[1].disabled).toBe(false);
    await act(async () => {
      fireEvent.click(enabledSaveButtons[0]);
    });
    await waitFor(() => expect(patchSharedContextMemorySettingsMock).toHaveBeenLastCalledWith(
      'srv-2',
      { memoryRecallMinScore: 0.45 },
      expect.objectContaining({
        modelSelectionMode: 'manual',
        primaryContextPreset: 'Claude Team',
      }),
    ));
    await act(async () => {
      fireEvent.click(enabledSaveButtons[1]);
    });
    await waitFor(() => expect(patchSharedContextMemorySettingsMock).toHaveBeenLastCalledWith(
      'srv-2',
      {
        memoryScoringWeights: { similarity: 0.4, recency: 0.25, frequency: 0.15, project: 0.2 },
      },
      expect.objectContaining({
        modelSelectionMode: 'manual',
        primaryContextPreset: 'Claude Team',
      }),
    ));
    expect(updateSharedContextRuntimeConfigMock).not.toHaveBeenCalled();
  });

  it('sends only the changed memory setting from a stale Manual snapshot so concurrent Auto + preset writes are preserved and synced back', async () => {
    // Client A loads Manual + Old Preset initially.
    const initialStaleManual = {
      snapshot: {
        persisted: {
          modelSelectionMode: 'manual' as const,
          primaryContextBackend: 'claude-code-sdk' as const,
          primaryContextModel: 'sonnet',
          primaryContextPreset: 'Old Preset',
          backupContextBackend: 'codex-sdk' as const,
          backupContextModel: 'gpt-6-luna',
          enablePersonalMemorySync: false,
          memoryRecallMinScore: 0.4,
          memoryScoringWeights: { similarity: 0.4, recency: 0.25, frequency: 0.15, project: 0.2 },
        },
        effective: {
          modelSelectionMode: 'manual' as const,
          primaryContextBackend: 'claude-code-sdk' as const,
          primaryContextModel: 'sonnet',
          primaryContextPreset: 'Old Preset',
          backupContextBackend: 'codex-sdk' as const,
          backupContextModel: 'gpt-6-luna',
          enablePersonalMemorySync: false,
          memoryRecallMinScore: 0.4,
          memoryScoringWeights: { similarity: 0.4, recency: 0.25, frequency: 0.15, project: 0.2 },
        },
        envPrimaryOverrideActive: false,
        envBackupOverrideActive: false,
        defaultPrimaryContextBackend: 'codex-sdk' as const,
        defaultPrimaryContextModel: 'gpt-6-luna',
      },
    };
    fetchSharedContextRuntimeConfigMock.mockResolvedValueOnce(initialStaleManual);

    // Client B has concurrently updated the server to Auto + Current Preset.
    let serverPersisted: Record<string, unknown> = {
      modelSelectionMode: 'auto',
      primaryContextBackend: 'claude-code-sdk',
      primaryContextModel: 'MiniMax-M2.7',
      primaryContextPreset: 'Current Preset',
      backupContextBackend: 'codex-sdk',
      backupContextModel: 'gpt-6-luna',
      enablePersonalMemorySync: false,
      memoryRecallMinScore: 0.4,
      memoryScoringWeights: { similarity: 0.4, recency: 0.25, frequency: 0.15, project: 0.2 },
    };
    patchSharedContextMemorySettingsMock.mockImplementation(async (_serverId: string, patch: Record<string, unknown>) => {
      serverPersisted = { ...serverPersisted, ...patch };
      return {
        snapshot: {
          persisted: serverPersisted,
          effective: serverPersisted,
          envPrimaryOverrideActive: false,
          envBackupOverrideActive: false,
          defaultPrimaryContextBackend: 'codex-sdk',
          defaultPrimaryContextModel: 'gpt-6-luna',
        },
      };
    });

    render(<SharedContextManagementPanel serverId="srv-1" />);
    await flush();
    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.tabs.memory'));
    });
    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.memoryTabLocalPending'));
    });
    const getsBeforeMemorySaves = fetchSharedContextRuntimeConfigMock.mock.calls.length;

    // Save 1: toggle enablePersonalMemorySync -> sends ONLY { enablePersonalMemorySync: true }.
    const toggle = await screen.findByRole('switch');
    await act(async () => {
      fireEvent.click(toggle);
    });
    await waitFor(() => expect(patchSharedContextMemorySettingsMock).toHaveBeenCalledTimes(1));
    expect(patchSharedContextMemorySettingsMock.mock.calls[0]?.[1]).toEqual({ enablePersonalMemorySync: true });
    expect(serverPersisted).toMatchObject({
      modelSelectionMode: 'auto',
      primaryContextPreset: 'Current Preset',
      enablePersonalMemorySync: true,
    });

    // Save 2: recall threshold -> sends ONLY { memoryRecallMinScore: 0.58 }.
    const thresholdInput = screen.getByLabelText('sharedContext.management.memoryRecallThresholdLabel') as HTMLInputElement;
    fireEvent.input(thresholdInput, { target: { value: '0.58', valueAsNumber: 0.58 } });
    await act(async () => {
      fireEvent.click(screen.getAllByText('sharedContext.management.processingSave')[0]);
    });
    await waitFor(() => expect(patchSharedContextMemorySettingsMock).toHaveBeenCalledTimes(2));
    expect(patchSharedContextMemorySettingsMock.mock.calls[1]?.[1]).toEqual({ memoryRecallMinScore: 0.58 });
    expect(serverPersisted).toMatchObject({
      modelSelectionMode: 'auto',
      primaryContextPreset: 'Current Preset',
      memoryRecallMinScore: 0.58,
    });

    // Save 3: scoring weights -> sends ONLY { memoryScoringWeights: ... }.
    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.memoryAdvancedScoringShow'));
    });
    const simInput = await screen.findByLabelText('sharedContext.management.memoryWeightSimilarity') as HTMLInputElement;
    fireEvent.input(simInput, { target: { value: '0.5', valueAsNumber: 0.5 } });
    await act(async () => {
      fireEvent.click(screen.getAllByText('sharedContext.management.processingSave')[1]);
    });
    await waitFor(() => expect(patchSharedContextMemorySettingsMock).toHaveBeenCalledTimes(3));
    expect(Object.keys(patchSharedContextMemorySettingsMock.mock.calls[2]?.[1] as Record<string, unknown>)).toEqual(['memoryScoringWeights']);
    expect(serverPersisted).toMatchObject({
      modelSelectionMode: 'auto',
      primaryContextPreset: 'Current Preset',
      memoryRecallMinScore: 0.58,
    });
    expect(updateSharedContextRuntimeConfigMock).not.toHaveBeenCalled();

    // Verify no spurious extra GET happened and switching back to Processing reflects the server's merged Auto + Current Preset.
    expect(fetchSharedContextRuntimeConfigMock).toHaveBeenCalledTimes(getsBeforeMemorySaves);
    fetchSharedContextRuntimeConfigMock.mockResolvedValueOnce({
      snapshot: {
        persisted: serverPersisted,
        effective: serverPersisted,
        envPrimaryOverrideActive: false,
        envBackupOverrideActive: false,
        defaultPrimaryContextBackend: 'codex-sdk',
        defaultPrimaryContextModel: 'gpt-6-luna',
      },
    });
    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.tabs.processing'));
    });
    await flush();
    expect((await screen.findByLabelText('sharedContext.management.processingModeAuto')).getAttribute('aria-pressed')).toBe('true');
  });

  it('enforces flex-shrink: 0 on hero, tabbar, and section cards to prevent vertical compression/clipping in constrained floating panels', async () => {
    fetchSharedContextRuntimeConfigMock.mockResolvedValue({
      snapshot: {
        persisted: { modelSelectionMode: 'auto', primaryContextPreset: 'Current Preset' },
        effective: { modelSelectionMode: 'auto', primaryContextPreset: 'Current Preset' },
        envPrimaryOverrideActive: false,
        envBackupOverrideActive: false,
        defaultPrimaryContextBackend: 'codex-sdk',
        defaultPrimaryContextModel: 'gpt-6-luna',
      },
    });

    render(<SharedContextManagementPanel serverId="srv_test" />);
    await flush();

    // 1. Verify CSS rule in styles.css
    const { existsSync } = await import('node:fs');
    const { readStylesheetWithImports } = await import('../helpers/read-css.js');
    const cssPath = existsSync('src/styles.css') ? 'src/styles.css' : 'web/src/styles.css';
    const css = readStylesheetWithImports(cssPath);
    const shellChildrenBlock = css.match(/\.shared-context-shell-tech\s*>\s*\*\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(shellChildrenBlock).toMatch(/flex-shrink:\s*0/);

    // 2. Verify inline style flex-shrink: 0 on hero and tabbar
    const hero = document.querySelector('.shared-context-hero-tech') as HTMLElement;
    expect(hero).toBeTruthy();
    expect(hero.style.flexShrink).toBe('0');

    const tabbar = document.querySelector('.shared-context-tabbar-tech') as HTMLElement;
    expect(tabbar).toBeTruthy();
    expect(tabbar.style.flexShrink).toBe('0');

    // 3. Verify all direct rendered children inside shell have flex-shrink: 0
    const shell = document.querySelector('.shared-context-shell-tech') as HTMLElement;
    expect(shell).toBeTruthy();
    const children = Array.from(shell.children) as HTMLElement[];
    expect(children.length).toBeGreaterThan(2);
    for (const child of children) {
      if (child.style.display !== 'none' && child.style.position !== 'absolute') {
        expect(child.style.flexShrink, `Child ${child.className || child.tagName} must enforce flexShrink 0`).toBe('0');
      }
    }
  });

  it('consolidates memory settings into a single compact card with inline hero scope badge and sticky tab bar order', async () => {
    const { container } = render(<SharedContextManagementPanel serverId="6f380811d06730a7d21cba1c" />);
    await flush();

    // 1. Verify server scope badge is a descendant of hero
    const hero = container.querySelector('.shared-context-hero-tech') as HTMLElement;
    expect(hero).toBeTruthy();
    expect(hero.textContent).toContain('6f380811…ba1c');

    // 2. Initial hero and tab bar ordering: hero comes before sticky tab bar
    const shell = container.querySelector('.shared-context-shell-tech') as HTMLElement;
    const tabbar = container.querySelector('.shared-context-tabbar-tech') as HTMLElement;
    expect(shell.firstElementChild).toBe(hero);
    expect(hero.nextElementSibling).toBe(tabbar);
    expect(shell.style.overflowX).toBe('hidden');
    expect(shell.style.overflowY).toBe('auto');

    // 3. Verify all 3 settings titles have the same parent settings card node
    const syncTitle = screen.getByText('sharedContext.management.personalSyncTitle');
    const thresholdTitle = screen.getByText('sharedContext.management.memoryRecallThresholdTitle');
    const advancedTitle = screen.getByText('sharedContext.management.memoryAdvancedScoringTitle');

    const findDirectCard = (el: HTMLElement) => {
      let curr: HTMLElement | null = el;
      while (curr && curr.parentElement && curr.parentElement !== shell) {
        curr = curr.parentElement;
      }
      return curr;
    };

    const syncParentCard = findDirectCard(syncTitle);
    const thresholdParentCard = findDirectCard(thresholdTitle);
    const advancedParentCard = findDirectCard(advancedTitle);

    expect(syncParentCard).toBeTruthy();
    expect(syncParentCard).toBe(thresholdParentCard);
    expect(syncParentCard).toBe(advancedParentCard);

    // 4. Verify expanding advanced scoring shows 4 weight inputs, and saving/resetting preserves logic
    expect(screen.queryByLabelText('sharedContext.management.memoryWeightSimilarity')).toBeNull();
    fireEvent.click(screen.getByText('sharedContext.management.memoryAdvancedScoringShow'));

    const simInput = await screen.findByLabelText('sharedContext.management.memoryWeightSimilarity') as HTMLInputElement;
    const recInput = screen.getByLabelText('sharedContext.management.memoryWeightRecency') as HTMLInputElement;
    const freqInput = screen.getByLabelText('sharedContext.management.memoryWeightFrequency') as HTMLInputElement;
    const projInput = screen.getByLabelText('sharedContext.management.memoryWeightProject') as HTMLInputElement;

    expect(simInput).toBeDefined();
    expect(recInput).toBeDefined();
    expect(freqInput).toBeDefined();
    expect(projInput).toBeDefined();

    // Reset button in advanced scoring restores defaults/persisted weights
    const resetButton = screen.getByText('sharedContext.management.memoryAdvancedScoringReset');
    expect(resetButton).toBeDefined();
    fireEvent.click(resetButton);

    // 5. Verify query toolbar input and classification select allow shrink without overflow
    const queryInput = screen.getByPlaceholderText('sharedContext.management.memoryQueryPlaceholder') as HTMLInputElement;
    expect(queryInput.style.minWidth).toBe('0px');
    const classSelect = queryInput.nextElementSibling as HTMLSelectElement;
    expect(classSelect).toBeTruthy();
    expect(classSelect.tagName.toLowerCase()).toBe('select');

    // 6. Switching tabs to Processing renders LabeledValue with wrap-safe code elements
    fireEvent.click(screen.getByText('sharedContext.management.tabs.processing'));
    const savedModeLabel = await screen.findByText('sharedContext.management.processingSavedMode');
    const labeledValueContainer = savedModeLabel.closest('div');
    expect(labeledValueContainer).toBeTruthy();
    const codeEl = labeledValueContainer?.querySelector('code') as HTMLElement;
    expect(codeEl).toBeTruthy();
    expect(codeEl.style.overflowWrap).toBe('anywhere');
    expect(codeEl.style.maxWidth).toBe('100%');

    // 7. Switching tabs to MCP and Skills renders content and allows scrolling through tab content
    fireEvent.click(screen.getByText('sharedContext.management.tabs.mcp'));
    expect(await screen.findByText('sharedContext.management.mcpTitle')).toBeDefined();

    fireEvent.click(screen.getByText('sharedContext.management.tabs.skills'));
    await flush();
  });

  it('cleans up one-shot archive/restore/delete ws.onMessage listeners on timeout, unmount, and offline without stranding deletingMemoryIds', async () => {
    vi.useFakeTimers();
    const sent: Array<Record<string, unknown>> = [];
    const messageHandlers = new Set<(msg: Record<string, unknown>) => void>();
    const ws = {
      connected: true,
      send: vi.fn((msg: Record<string, unknown>) => { sent.push(msg); }),
      onMessage: (handler: (msg: Record<string, unknown>) => void) => {
        messageHandlers.add(handler);
        return () => { messageHandlers.delete(handler); };
      },
    };

    const view = render(<SharedContextManagementPanel serverId="srv-1" ws={ws as never} />);
    await flush();

    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.tabs.memory'));
    });

    // Enable showArchived so both active (Archive) and archived (Restore) records render
    const showArchivedToggle = screen.getByText('sharedContext.management.memoryShowArchived');
    await act(async () => {
      fireEvent.click(showArchivedToggle);
    });

    const localQuery = [...sent].reverse().find((m) => m.type === MEMORY_WS.PERSONAL_QUERY);
    expect(localQuery).toBeDefined();

    await act(async () => {
      for (const h of [...messageHandlers]) {
        h({
          type: MEMORY_WS.PERSONAL_RESPONSE,
          requestId: localQuery?.requestId,
          stats: {
            totalRecords: 2, matchedRecords: 2, recentSummaryCount: 2,
            durableCandidateCount: 0, projectCount: 1, stagedEventCount: 0,
            dirtyTargetCount: 0, pendingJobCount: 0,
          },
          records: [
            {
              id: 'rec-active',
              scope: 'personal',
              status: 'active',
              projectId: 'github.com/acme/repo',
              summary: 'Active memory',
              projectionClass: 'recent_summary',
              sourceEventCount: 1,
              updatedAt: 1700000000000,
            },
            {
              id: 'rec-archived',
              scope: 'personal',
              status: 'archived',
              projectId: 'github.com/acme/repo',
              summary: 'Archived memory',
              projectionClass: 'recent_summary',
              sourceEventCount: 1,
              updatedAt: 1700000000001,
            },
          ],
          pendingRecords: [],
        });
      }
    });

    expect(screen.getByText('Active memory')).toBeTruthy();
    expect(screen.getByText('Archived memory')).toBeTruthy();

    const baseHandlerCount = messageHandlers.size;

    // 1. Timeout on Delete clears deletingMemoryIds and removes one-shot listener
    const deleteBtns = screen.getAllByText('sharedContext.management.memoryDelete') as HTMLButtonElement[];
    await act(async () => {
      fireEvent.click(deleteBtns[0]);
    });
    expect(deleteBtns[0].disabled).toBe(true);
    expect(messageHandlers.size).toBe(baseHandlerCount + 1);

    await act(async () => {
      vi.advanceTimersByTime(8000);
    });
    expect(messageHandlers.size).toBe(baseHandlerCount);
    expect(deleteBtns[0].disabled).toBe(false);

    // 2. Timeout on Archive and Restore cleans up listeners
    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.memoryArchive'));
      fireEvent.click(screen.getByText('sharedContext.management.memoryRestore'));
    });
    expect(messageHandlers.size).toBe(baseHandlerCount + 2);
    await act(async () => {
      vi.advanceTimersByTime(8000);
    });
    expect(messageHandlers.size).toBe(baseHandlerCount);

    // 3. Offline ws.connected === false refuses one-shot requests without registering listeners or locking delete button
    ws.connected = false;
    const sentBeforeOffline = sent.length;
    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.memoryArchive'));
      fireEvent.click(screen.getByText('sharedContext.management.memoryRestore'));
      fireEvent.click(deleteBtns[0]);
    });
    expect(sent.length).toBe(sentBeforeOffline);
    expect(messageHandlers.size).toBe(baseHandlerCount);
    expect(deleteBtns[0].disabled).toBe(false);

    // 4. Replacing ws prop while delete is pending cancels old listener/timer AND clears deletingMemoryIds so retry over ws2 succeeds
    ws.connected = true;
    await act(async () => {
      fireEvent.click(deleteBtns[0]);
    });
    expect(deleteBtns[0].disabled).toBe(true);
    expect(messageHandlers.size).toBe(baseHandlerCount + 1);

    const ws2Handlers = new Set<(msg: any) => void>();
    const ws2Sent: Array<Record<string, unknown>> = [];
    const ws2 = {
      ...ws,
      onMessage: vi.fn((handler: (msg: any) => void) => {
        ws2Handlers.add(handler);
        return () => ws2Handlers.delete(handler);
      }),
      send: vi.fn((msg: Record<string, unknown>) => {
        ws2Sent.push(msg);
      }),
    };
    view.rerender(<SharedContextManagementPanel serverId="srv-1" ws={ws2 as any} enterprise={false} />);
    await act(async () => {});

    // Old ws1 one-shot listener and all ws1 effect listeners are cleaned up, and delete button is re-enabled
    expect(messageHandlers.size).toBe(0);
    expect(deleteBtns[0].disabled).toBe(false);

    // Retry delete over ws2 -> succeeds cleanly
    await act(async () => {
      fireEvent.click(deleteBtns[0]);
    });
    const retryDeleteReq = ws2Sent.find((m) => m.type === 'memory.delete');
    expect(retryDeleteReq).toBeTruthy();
    expect(deleteBtns[0].disabled).toBe(true);
    await act(async () => {
      for (const h of [...ws2Handlers]) {
        h({ type: 'memory.delete_response', requestId: retryDeleteReq?.requestId, success: true });
      }
    });
    expect(deleteBtns[0].disabled).toBe(false);

    // 5. Unmounting while archive/restore/delete are pending removes ALL listeners (size -> 0)
    await act(async () => {
      fireEvent.click(screen.getByText('sharedContext.management.memoryArchive'));
      fireEvent.click(screen.getByText('sharedContext.management.memoryRestore'));
      fireEvent.click(deleteBtns[0]);
    });
    const ws2Base = ws2Handlers.size;
    expect(ws2Base).toBeGreaterThanOrEqual(3);
    view.unmount();
    expect(ws2Handlers.size).toBe(0);
    vi.useRealTimers();
  });
});
