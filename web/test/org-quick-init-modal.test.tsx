/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { ORG_UNIT_KINDS, type OrgUnitTreeSnapshot } from '@shared/org-units.js';
import { ORG_INIT_BLUEPRINT_IDS } from '@shared/org-init-blueprints.js';
import zhCN from '../src/i18n/locales/zh-CN.json';

const mockBatchInit = vi.fn();
const mockBind = vi.fn();
const mockUpdate = vi.fn();

vi.mock('../src/org-units-api.js', () => ({
  batchInitOrgUnitsApi: (...args: unknown[]) => mockBatchInit(...args),
  upsertOrgUnitBindingApi: (...args: unknown[]) => mockBind(...args),
  updateOrgUnitApi: (...args: unknown[]) => mockUpdate(...args),
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => (opts ? `${key}:${JSON.stringify(opts)}` : key),
    i18n: { language: 'en', changeLanguage: vi.fn() },
  }),
}));

import { OrgQuickInitModal, type OrgQuickInitWsLike } from '../src/components/OrgQuickInitModal.js';
import {
  allocateOrgUnitLaunchTargets,
  doesReportedDirMatchExpected,
  spawnOrgUnitMainSession,
} from '../src/components/org-unit-session-spawner.js';
import {
  ORG_UNIT_SPAWN_ERROR_CODES,
  OrgUnitSpawnError,
  resolveOrgUnitErrorMessage,
} from '../src/components/org-unit-errors.js';
import { __resetOrgUnitsStoreForTests } from '../src/stores/org-units-store.js';

function makeMockWs(serverId: string, connected = true) {
  const listeners = new Set<(msg: unknown) => void>();
  const sendSessionCommand = vi.fn();
  const requestSessionList = vi.fn();
  const ws: OrgQuickInitWsLike & { emit: (msg: unknown) => void } = {
    connected,
    targetsServer: (id: string) => id === serverId,
    onMessage: (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    sendSessionCommand,
    requestSessionList,
    emit: (msg: unknown) => {
      for (const cb of [...listeners]) cb(msg);
    },
  };
  return ws;
}

function makeSnapshot(version = 2): OrgUnitTreeSnapshot {
  return {
    version,
    updatedAt: 2000,
    units: [
      {
        id: 'u_root',
        userId: 'u1',
        parentId: null,
        kind: ORG_UNIT_KINDS.GROUP,
        name: 'Org',
        icon: null,
        sortOrder: 0,
        headServerId: null,
        headSessionKey: null,
        identityContent: '',
        identityHash: '',
        identityRevision: 0,
        createdAt: 1000,
        updatedAt: 1000,
      },
    ],
    bindings: [],
  };
}

describe('OrgQuickInitModal & org-unit-session-spawner', () => {
  beforeEach(() => {
    __resetOrgUnitsStoreForTests();
    mockBatchInit.mockReset();
    mockBind.mockReset();
    mockUpdate.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  it('aborts cleanly without spawning sessions when batch-init fails and hides raw English error text', async () => {
    mockBatchInit.mockRejectedValueOnce(new Error('DB rejected'));
    const spawnMock = vi.fn();

    const { getByTestId, getByText } = render(
      <OrgQuickInitModal
        accountUserId="u1"
        selectedServerId="srv_1"
        onlineServers={[{ id: 'srv_1', name: 'Primary', online: true }]}
        onSpawnMainSession={spawnMock}
        onClose={() => {}}
      />,
    );

    fireEvent.click(getByTestId(`org-blueprint-${ORG_INIT_BLUEPRINT_IDS.BLANK_CUSTOM}`));
    fireEvent.click(getByTestId('org-wizard-next-btn'));
    fireEvent.click(getByTestId('org-wizard-execute-btn'));

    await waitFor(() => {
      expect(getByText('orgUnits.errors.generic')).toBeTruthy();
    });
    expect(document.body.textContent).not.toContain('DB rejected');
    expect(mockBatchInit).toHaveBeenCalledTimes(1);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('executes atomic batch-init, spawns sessions sequentially, and retries only the failed node without re-running batch-init', async () => {
    const snap = makeSnapshot(2);
    mockBatchInit.mockResolvedValueOnce({
      snapshot: snap,
      createdByRefId: {
        root: 'u_root',
        engineering: 'u_eng',
        product: 'u_prod',
        operations: 'u_ops',
      },
      createdCount: 4,
    });
    mockBind.mockResolvedValue({ binding: null, snapshot: { ...snap, version: 3 } });
    mockUpdate.mockResolvedValue({ unit: snap.units[0]!, snapshot: { ...snap, version: 4 } });

    let callNum = 0;
    const spawnMock = vi.fn(async ({ project }: { project: string }) => {
      callNum += 1;
      if (callNum === 2) {
        throw new Error('spawn failed on node 2');
      }
      return `deck_unit_${callNum}_${project.length}_brain`;
    });

    const { getByTestId } = render(
      <OrgQuickInitModal
        accountUserId="u1"
        selectedServerId="srv_1"
        onlineServers={[{ id: 'srv_1', name: 'Primary', online: true }]}
        onSpawnMainSession={spawnMock}
        onClose={() => {}}
      />,
    );

    fireEvent.click(getByTestId(`org-blueprint-${ORG_INIT_BLUEPRINT_IDS.FLAT_DEPARTMENTS}`));
    fireEvent.click(getByTestId('org-wizard-next-btn'));
    fireEvent.click(getByTestId('org-wizard-execute-btn'));

    await waitFor(() => {
      expect(getByTestId('org-retry-engineering')).toBeTruthy();
      expect(spawnMock).toHaveBeenCalledTimes(4);
      expect(getByTestId('org-progress-operations').textContent).toContain('orgUnits.wizard.status.done');
    });
    expect(mockBatchInit).toHaveBeenCalledTimes(1);
    expect(getByTestId('org-progress-root').textContent).toContain('orgUnits.wizard.status.done');
    expect(getByTestId('org-progress-product').textContent).toContain('orgUnits.wizard.status.done');
    expect(getByTestId('org-progress-engineering').textContent).toContain('orgUnits.errors.generic');
    expect(getByTestId('org-progress-engineering').textContent).not.toContain('spawn failed on node 2');

    // Retrying engineering MUST reuse created u_eng and NEVER re-run batch-init.
    fireEvent.click(getByTestId('org-retry-engineering'));
    await waitFor(() => {
      expect(getByTestId('org-progress-engineering').textContent).toContain('orgUnits.wizard.status.done');
    });
    expect(mockBatchInit).toHaveBeenCalledTimes(1);
    expect(mockBind).toHaveBeenCalledWith(expect.objectContaining({ unitId: 'u_eng' }));
    expect(mockUpdate).toHaveBeenCalledWith('u_eng', expect.objectContaining({ headServerId: 'srv_1' }));
  });

  it('routes production spawning to the selected target server WS and blocks when target has no connection or is offline', async () => {
    const wsA = makeMockWs('srv_a', true);
    const wsB = makeMockWs('srv_b', true);
    const snap = makeSnapshot(2);
    mockBatchInit.mockResolvedValue({
      snapshot: snap,
      createdByRefId: { root: 'u_root' },
      createdCount: 1,
    });
    mockBind.mockResolvedValue({ binding: null, snapshot: { ...snap, version: 3 } });
    mockUpdate.mockResolvedValue({ unit: snap.units[0]!, snapshot: { ...snap, version: 4 } });

    const { getByTestId } = render(
      <OrgQuickInitModal
        accountUserId="u1"
        selectedServerId="srv_a"
        onlineServers={[
          { id: 'srv_a', name: 'Server A', online: true },
          { id: 'srv_b', name: 'Server B', online: true },
          { id: 'srv_c', name: 'Server C', online: false },
        ]}
        ws={wsA}
        resolveServerWs={(id) => (id === 'srv_b' ? wsB : id === 'srv_a' ? wsA : null)}
        onClose={() => {}}
      />,
    );

    fireEvent.click(getByTestId(`org-blueprint-${ORG_INIT_BLUEPRINT_IDS.BLANK_CUSTOM}`));
    fireEvent.click(getByTestId('org-wizard-next-btn'));
    const srvSelect = getByTestId('org-wizard-server-select') as HTMLSelectElement;
    srvSelect.value = 'srv_b';
    srvSelect.dispatchEvent(new Event('change', { bubbles: true }));
    await waitFor(() => {
      expect((getByTestId('org-wizard-server-select') as HTMLSelectElement).value).toBe('srv_b');
    });
    fireEvent.click(getByTestId('org-wizard-execute-btn'));

    await waitFor(() => {
      expect(wsB.sendSessionCommand).toHaveBeenCalledTimes(1);
    });
    expect(wsA.sendSessionCommand).not.toHaveBeenCalled();

    const startedCall = (wsB.sendSessionCommand as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(startedCall[0]).toBe('start');
    const startedProject = startedCall[1].project as string;
    wsB.emit({ type: 'session.event', session: `deck_${startedProject.toLowerCase().replace(/[^a-z0-9]+/g, '_')}_brain`, event: 'started' });

    await waitFor(() => {
      expect(mockBind).toHaveBeenCalledWith(expect.objectContaining({
        targetType: 'session',
        targetKey: expect.stringMatching(/^srv_b:/),
      }));
      expect(mockUpdate).toHaveBeenCalledWith('u_root', expect.objectContaining({
        headServerId: 'srv_b',
      }));
    });

    // Target server with no WS connection must block execution instead of falling back to server A.
    cleanup();
    const disconnected = render(
      <OrgQuickInitModal
        accountUserId="u1"
        selectedServerId="srv_a"
        onlineServers={[
          { id: 'srv_a', name: 'Server A', online: true },
          { id: 'srv_b', name: 'Server B', online: true },
        ]}
        ws={wsA}
        resolveServerWs={(id) => (id === 'srv_a' ? wsA : null)}
        onClose={() => {}}
      />,
    );
    fireEvent.click(disconnected.getByTestId(`org-blueprint-${ORG_INIT_BLUEPRINT_IDS.BLANK_CUSTOM}`));
    fireEvent.click(disconnected.getByTestId('org-wizard-next-btn'));
    const disSelect = disconnected.getByTestId('org-wizard-server-select') as HTMLSelectElement;
    disSelect.value = 'srv_b';
    disSelect.dispatchEvent(new Event('change', { bubbles: true }));
    await waitFor(() => {
      expect(disconnected.getByTestId('org-wizard-connection-error').textContent).toContain('orgUnits.errors.server_no_connection');
    });
    expect((disconnected.getByTestId('org-wizard-execute-btn') as HTMLButtonElement).disabled).toBe(true);
  });

  it('pre-allocates collision-free project keys and workspace dirs for duplicate & normalization-colliding names', () => {
    const plan = allocateOrgUnitLaunchTargets(
      [
        { refId: 'a', name: 'Engineering', spawnMainSession: true },
        { refId: 'b', name: 'Engineering', spawnMainSession: true },
        { refId: 'c', name: 'engineering!', spawnMainSession: true },
      ],
      '/work/org',
      ['Engineering'],
    );
    const sanitized = [plan.a!.sanitizedProject, plan.b!.sanitizedProject, plan.c!.sanitizedProject];
    const dirs = [plan.a!.dir, plan.b!.dir, plan.c!.dir];
    expect(new Set(sanitized).size).toBe(3);
    expect(new Set(dirs).size).toBe(3);
    expect(sanitized).not.toContain('engineering');
  });

  it('probes existing sessions on timeout retry, adopts exact-dir match, and rejects conflicting dirs with coded errors', async () => {
    // 1. Timeout produces coded TIMEOUT error that translates cleanly in zh-CN.
    const timeoutWs = makeMockWs('srv_1', true);
    await expect(
      spawnOrgUnitMainSession(timeoutWs, {
        project: 'Eng Alpha',
        dir: '/work/eng_alpha',
        agentType: 'codex-sdk',
        timeoutMs: 80,
      }),
    ).rejects.toMatchObject({ code: ORG_UNIT_SPAWN_ERROR_CODES.TIMEOUT });

    const zhT = (key: string) => {
      const parts = key.split('.');
      let cur: unknown = zhCN;
      for (const p of parts) cur = (cur as Record<string, unknown>)?.[p];
      return typeof cur === 'string' ? cur : key;
    };
    const localizedTimeout = resolveOrgUnitErrorMessage(zhT, new OrgUnitSpawnError(ORG_UNIT_SPAWN_ERROR_CODES.TIMEOUT));
    expect(localizedTimeout).toContain('超时');
    expect(localizedTimeout).not.toContain('Timed out');

    // 2. Retry with preflightExisting adopts already-started session matching expected dir without re-sending start.
    const adoptWs = makeMockWs('srv_1', true);
    (adoptWs.requestSessionList as ReturnType<typeof vi.fn>).mockImplementationOnce(() => {
      queueMicrotask(() => {
        adoptWs.emit({
          type: 'session_list',
          sessions: [{
            name: 'deck_eng_alpha_brain',
            role: 'brain',
            state: 'idle',
            project: 'Eng Alpha',
            projectDir: '/work/eng_alpha/',
          }],
        });
      });
    });
    const adopted = await spawnOrgUnitMainSession(adoptWs, {
      project: 'Eng Alpha',
      dir: '/work/eng_alpha',
      agentType: 'codex-sdk',
      preflightExisting: true,
    });
    expect(adopted).toBe('deck_eng_alpha_brain');
    expect(adoptWs.sendSessionCommand).not.toHaveBeenCalled();

    // 3. Retry refuses to claim an unrelated session sharing the same name in a different directory.
    const conflictWs = makeMockWs('srv_1', true);
    (conflictWs.requestSessionList as ReturnType<typeof vi.fn>).mockImplementationOnce(() => {
      queueMicrotask(() => {
        conflictWs.emit({
          type: 'session_list',
          sessions: [{
            name: 'deck_eng_alpha_brain',
            role: 'brain',
            state: 'idle',
            project: 'Eng Alpha',
            projectDir: '/different/unrelated',
          }],
        });
      });
    });
    await expect(
      spawnOrgUnitMainSession(conflictWs, {
        project: 'Eng Alpha',
        dir: '/work/eng_alpha',
        agentType: 'codex-sdk',
        preflightExisting: true,
      }),
    ).rejects.toMatchObject({ code: ORG_UNIT_SPAWN_ERROR_CODES.PROJECT_NAME_CONFLICT });
    expect(conflictWs.sendSessionCommand).not.toHaveBeenCalled();

    // 4. Default ~/ dir matches daemon expandTilde() home dirs, rejects spoofed prefix & missing projectDir.
    expect(doesReportedDirMatchExpected('/home/example/.imcodes/projects/engineering', '~/.imcodes/projects/engineering')).toBe(true);
    expect(doesReportedDirMatchExpected('/Users/alice/.imcodes/projects/engineering', '~/.imcodes/projects/engineering')).toBe(true);
    expect(doesReportedDirMatchExpected('/tmp/fake/.imcodes/projects/engineering', '~/.imcodes/projects/engineering')).toBe(false);

    const tildeAdoptWs = makeMockWs('srv_1', true);
    (tildeAdoptWs.requestSessionList as ReturnType<typeof vi.fn>).mockImplementationOnce(() => {
      queueMicrotask(() => {
        tildeAdoptWs.emit({
          type: 'session_list',
          sessions: [{
            name: 'deck_engineering_brain',
            role: 'brain',
            state: 'idle',
            project: 'engineering',
            projectDir: '/home/example/.imcodes/projects/engineering',
          }],
        });
      });
    });
    expect(await spawnOrgUnitMainSession(tildeAdoptWs, {
      project: 'engineering',
      dir: '~/.imcodes/projects/engineering',
      agentType: 'codex-sdk',
      preflightExisting: true,
    })).toBe('deck_engineering_brain');
    expect(tildeAdoptWs.sendSessionCommand).not.toHaveBeenCalled();

    // Missing projectDir must NEVER be claimed on retry.
    const missingDirWs = makeMockWs('srv_1', true);
    (missingDirWs.requestSessionList as ReturnType<typeof vi.fn>).mockImplementationOnce(() => {
      queueMicrotask(() => {
        missingDirWs.emit({
          type: 'session_list',
          sessions: [{
            name: 'deck_engineering_brain',
            role: 'brain',
            state: 'idle',
            project: 'engineering',
          }],
        });
      });
    });
    await expect(
      spawnOrgUnitMainSession(missingDirWs, {
        project: 'engineering',
        dir: '~/.imcodes/projects/engineering',
        agentType: 'codex-sdk',
        preflightExisting: true,
      }),
    ).rejects.toMatchObject({ code: ORG_UNIT_SPAWN_ERROR_CODES.PROJECT_NAME_CONFLICT });

    // 5. Initial (non-retry) DUPLICATE_ACTIVE_SESSION error must NOT probe/adopt existing session.
    const initialDupWs = makeMockWs('srv_1', true);
    (initialDupWs.sendSessionCommand as ReturnType<typeof vi.fn>).mockImplementationOnce(() => {
      queueMicrotask(() => {
        initialDupWs.emit({
          type: 'session.error',
          project: 'engineering',
          error: 'duplicate_active_session',
          message: 'Session already exists for project engineering.',
        });
      });
    });
    await expect(
      spawnOrgUnitMainSession(initialDupWs, {
        project: 'engineering',
        dir: '~/.imcodes/projects/engineering',
        agentType: 'codex-sdk',
      }),
    ).rejects.toMatchObject({ code: ORG_UNIT_SPAWN_ERROR_CODES.PROJECT_NAME_CONFLICT });
    expect(initialDupWs.requestSessionList).not.toHaveBeenCalled();

    // 6. Initial launch ignores out-of-order session_list arriving before duplicate session.error
    // so an existing session on a non-current server is NEVER bound or overwritten as unit head.
    const wsB = makeMockWs('srv_b', true);
    const snap = makeSnapshot(2);
    mockBatchInit.mockResolvedValueOnce({
      snapshot: snap,
      createdByRefId: { root: 'u_root' },
      createdCount: 1,
    });
    const outOfOrder = render(
      <OrgQuickInitModal
        accountUserId="u1"
        selectedServerId="srv_a"
        onlineServers={[
          { id: 'srv_a', name: 'Server A', online: true },
          { id: 'srv_b', name: 'Server B', online: true },
        ]}
        resolveServerWs={(id) => (id === 'srv_b' ? wsB : null)}
        onClose={() => {}}
      />,
    );
    fireEvent.click(outOfOrder.getByTestId(`org-blueprint-${ORG_INIT_BLUEPRINT_IDS.BLANK_CUSTOM}`));
    fireEvent.click(outOfOrder.getByTestId('org-wizard-next-btn'));
    const srvBSel = outOfOrder.getByTestId('org-wizard-server-select') as HTMLSelectElement;
    srvBSel.value = 'srv_b';
    srvBSel.dispatchEvent(new Event('change', { bubbles: true }));
    await waitFor(() => {
      expect((outOfOrder.getByTestId('org-wizard-server-select') as HTMLSelectElement).value).toBe('srv_b');
    });
    fireEvent.click(outOfOrder.getByTestId('org-wizard-execute-btn'));
    await waitFor(() => {
      expect(wsB.sendSessionCommand).toHaveBeenCalledTimes(1);
    });
    const launchedProject = (wsB.sendSessionCommand as ReturnType<typeof vi.fn>).mock.calls[0]![1].project as string;
    const launchedDir = (wsB.sendSessionCommand as ReturnType<typeof vi.fn>).mock.calls[0]![1].dir as string;
    const launchedSlug = launchedProject.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
    const expandedDir = launchedDir.replace(/^~\//u, '/home/example/');
    // Deliver matching session_list FIRST, followed by duplicate session.error.
    wsB.emit({
      type: 'session_list',
      sessions: [{
        name: `deck_${launchedSlug}_brain`,
        role: 'brain',
        state: 'idle',
        project: launchedProject,
        projectDir: expandedDir,
      }],
    });
    wsB.emit({
      type: 'session.error',
      project: launchedProject,
      error: 'duplicate_active_session',
      message: `Session already exists for project ${launchedProject}.`,
    });
    await waitFor(() => {
      expect(outOfOrder.getByTestId('org-progress-root').textContent).toContain('orgUnits.errors.project_name_conflict');
    });
    expect(mockBind).not.toHaveBeenCalled();
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('does not freeze launch plan when batch-init fails so returning to edit uses updated name and base dir', async () => {
    const snap = makeSnapshot(2);
    mockBatchInit
      .mockRejectedValueOnce(new Error('temporary error'))
      .mockResolvedValueOnce({
        snapshot: snap,
        createdByRefId: { root: 'u_root' },
        createdCount: 1,
      });
    mockBind.mockResolvedValue({ binding: null, snapshot: { ...snap, version: 3 } });
    mockUpdate.mockResolvedValue({ unit: snap.units[0]!, snapshot: { ...snap, version: 4 } });

    const spawnMock = vi.fn(async () => 'deck_renamed_brain');
    const { getByTestId, getByText } = render(
      <OrgQuickInitModal
        accountUserId="u1"
        selectedServerId="srv_1"
        onlineServers={[{ id: 'srv_1', name: 'Primary', online: true }]}
        onSpawnMainSession={spawnMock}
        onClose={() => {}}
      />,
    );

    // Attempt 1 fails with initial root name & /old/base.
    fireEvent.click(getByTestId(`org-blueprint-${ORG_INIT_BLUEPRINT_IDS.BLANK_CUSTOM}`));
    fireEvent.click(getByTestId('org-wizard-next-btn'));
    fireEvent.input(getByTestId('org-wizard-basedir-input'), { target: { value: '/old/base' } });
    fireEvent.click(getByTestId('org-wizard-execute-btn'));

    await waitFor(() => {
      expect(getByText('orgUnits.errors.generic')).toBeTruthy();
    });
    expect(spawnMock).not.toHaveBeenCalled();

    // Return to Step 2 -> edit base dir -> Back to Step 1 -> rename root -> Execute again.
    fireEvent.click(getByText('orgUnits.wizard.back'));
    fireEvent.input(getByTestId('org-wizard-basedir-input'), { target: { value: '/new/base' } });
    fireEvent.click(getByText('orgUnits.wizard.back'));
    const nameInput = document.querySelector('[data-testid^="org-draft-node-"] input') as HTMLInputElement;
    fireEvent.input(nameInput, { target: { value: 'Alpha Corp' } });
    fireEvent.click(getByTestId('org-wizard-next-btn'));
    fireEvent.click(getByTestId('org-wizard-execute-btn'));

    await waitFor(() => {
      expect(spawnMock).toHaveBeenCalledTimes(1);
    });
    expect(spawnMock).toHaveBeenCalledWith(expect.objectContaining({
      project: 'Alpha Corp',
      dir: '/new/base/alpha_corp',
    }));
  });

  it('prevents reparenting a subtree node into depth 7 while allowing depth 6', async () => {
    const { getByTestId } = render(
      <OrgQuickInitModal
        accountUserId="u1"
        selectedServerId="srv_1"
        onlineServers={[{ id: 'srv_1', name: 'Primary', online: true }]}
        onClose={() => {}}
      />,
    );

    // Build a chain up to depth 5 using the blank custom blueprint (starts with root at depth 1).
    fireEvent.click(getByTestId(`org-blueprint-${ORG_INIT_BLUEPRINT_IDS.BLANK_CUSTOM}`));
    for (let i = 0; i < 6; i += 1) {
      fireEvent.click(getByTestId('org-wizard-add-node-btn'));
    }

    await waitFor(() => {
      expect(document.querySelectorAll('[data-testid^="org-draft-node-"]').length).toBe(7);
    });
    const cards = [...document.querySelectorAll('[data-testid^="org-draft-node-"]')];
    const refIds = cards.map((el) => el.getAttribute('data-testid')!.replace('org-draft-node-', ''));
    // Chain: ref0(d1) -> ref1(d2) -> ref2(d3) -> ref3(d4) -> ref4(d5)
    for (let i = 1; i <= 4; i += 1) {
      const sel = getByTestId(`org-draft-parent-${refIds[i]!}`) as HTMLSelectElement;
      sel.value = refIds[i - 1]!;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      await waitFor(() => {
        expect((getByTestId(`org-draft-parent-${refIds[i]!}`) as HTMLSelectElement).value).toBe(refIds[i - 1]!);
      });
    }
    // Separate moving subtree: ref5 -> ref6 (height 2)
    const childSel = getByTestId(`org-draft-parent-${refIds[6]!}`) as HTMLSelectElement;
    childSel.value = refIds[5]!;
    childSel.dispatchEvent(new Event('change', { bubbles: true }));
    await waitFor(() => {
      expect((getByTestId(`org-draft-parent-${refIds[6]!}`) as HTMLSelectElement).value).toBe(refIds[5]!);
    });

    // Moving ref5 (height 2) allows depth 4 (ref3 => child at depth 6) and forbids depth 5 (ref4 => child at depth 7).
    await waitFor(() => {
      const moverParentSel = getByTestId(`org-draft-parent-${refIds[5]!}`) as HTMLSelectElement;
      const optionValues = [...moverParentSel.options].map((o) => o.value);
      expect(optionValues).toContain(refIds[3]!);
      expect(optionValues).not.toContain(refIds[4]!);
    });
  });
});
