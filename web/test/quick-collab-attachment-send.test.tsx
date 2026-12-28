/**
 * @vitest-environment jsdom
 */
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  QUICK_COLLAB_API_PATH,
  QUICK_COLLAB_SEND_STATUS,
  buildQuickCollabAllComposerReference,
  type QuickCollabAgentDto,
} from '@shared/quick-collab-agents.js';

const {
  relayApiFetchMock,
  uploadMock,
  mockPrimaryBaseUrl,
  persistPendingUploadFileMock,
  listPendingUploadsForKeyMock,
  deletePendingUploadMock,
} = vi.hoisted(() => ({
  relayApiFetchMock: vi.fn(),
  uploadMock: vi.fn(),
  mockPrimaryBaseUrl: { value: 'https://primary-a.example' },
  persistPendingUploadFileMock: vi.fn(),
  listPendingUploadsForKeyMock: vi.fn(),
  deletePendingUploadMock: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'en', resolvedLanguage: 'en' },
    t: (key: string, opts?: string | Record<string, unknown>) => {
      if (typeof opts === 'string') return opts;
      if (opts?.count !== undefined) return `${key}:${String(opts.count)}`;
      return key;
    },
  }),
}));

vi.mock('../src/api.js', () => ({
  apiFetch: vi.fn().mockResolvedValue({}),
  getApiBaseUrl: () => mockPrimaryBaseUrl.value,
  deleteAttachment: vi.fn().mockResolvedValue(undefined),
  fetchSessionSupervisorDefaults: vi.fn().mockResolvedValue(null),
  fetchSupervisorDefaults: vi.fn().mockResolvedValue(null),
  getUserPref: vi.fn().mockResolvedValue(null),
  onUserPrefChanged: vi.fn(() => () => {}),
  patchSession: vi.fn().mockResolvedValue(undefined),
  patchSessionSupervision: vi.fn().mockResolvedValue(null),
  patchSubSession: vi.fn().mockResolvedValue(undefined),
  saveSessionSupervisorDefaults: vi.fn(async (_s: string, _n: string, v: unknown) => v),
  saveUserPref: vi.fn().mockResolvedValue(undefined),
  sendSessionViaHttp: vi.fn().mockResolvedValue(undefined),
  streamAttachmentDownloadToWritable: vi.fn(),
  uploadFile: vi.fn(),
}));

vi.mock('../src/direct-file-transfer.js', async () => {
  const actual = await vi.importActual<typeof import('../src/direct-file-transfer.js')>('../src/direct-file-transfer.js');
  return {
    ...actual,
    uploadFileWithDirectFallback: (...args: unknown[]) => uploadMock(...args),
    prewarmDirectFileLease: vi.fn(() => () => {}),
  };
});

vi.mock('../src/multi-relay.js', async () => {
  const actual = await vi.importActual<typeof import('../src/multi-relay.js')>('../src/multi-relay.js');
  return {
    ...actual,
    relayApiFetch: (...args: unknown[]) => relayApiFetchMock(...args),
  };
});

vi.mock('../src/pending-upload-store.js', () => ({
  PENDING_UPLOAD_MAX_FILE_BYTES: 100 * 1024 * 1024,
  deletePendingUpload: (...args: unknown[]) => deletePendingUploadMock(...args),
  listPendingUploadsForKey: (...args: unknown[]) => listPendingUploadsForKeyMock(...args),
  persistPendingUploadFile: (...args: unknown[]) => persistPendingUploadFileMock(...args),
}));

vi.mock('../src/components/AtPicker.js', () => ({ AtPicker: () => null }));
vi.mock('../src/components/CommandPicker.js', () => ({ CommandPicker: () => null }));
vi.mock('../src/components/VoiceInput.js', () => ({ isAvailable: () => false, VoiceInput: () => null }));
vi.mock('../src/components/SessionIdentityTabs.js', () => ({ SessionIdentityTabs: () => null }));

import { SessionControls } from '../src/components/SessionControls.js';
import { __resetQuickCollabAgentsCacheForTests } from '../src/hooks/useQuickCollabAgents.js';
import { setFileRelayUser } from '../src/r2-relay-preference.js';

function makeAgent(overrides: Partial<QuickCollabAgentDto> = {}): QuickCollabAgentDto {
  return {
    id: 'ag-1',
    hostServerId: 'srv-host',
    hostSessionKey: 'deck_app_brain',
    targetServerId: 'srv-r1',
    targetSessionKey: 'deck_r1_brain',
    targetSessionId: 'r1-1',
    targetKind: 'main',
    customAlias: 'r1',
    defaultName: 'R1:Brain',
    effectiveAlias: 'r1',
    serverName: 'R1',
    online: true,
    sessionLabel: 'Brain',
    projectName: 'r1',
    subLabel: null,
    parentSession: null,
    state: 'idle',
    agentType: 'claude-code',
    missing: false,
    sortOrder: 0,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

function makeWs(serverId: string, accountUserId: string | null = null) {
  return {
    connected: true,
    targetsServer: (sid: string) => sid === serverId,
    getExternalRelayOrigin: () => null,
    getAccountUserId: () => accountUserId,
    getExplicitAccountUserId: () => accountUserId,
    onMessage: () => () => {},
    onDaemonCapabilitySnapshot: () => () => {},
    sendSessionCommand: vi.fn(),
    sendSessionMessage: vi.fn(),
    sendInput: vi.fn(),
    subSessionSetModel: vi.fn(),
  };
}

function makeQuickData() {
  return {
    data: { commands: [], phrases: [], aliases: [], servers: [] },
    loaded: true,
    error: null,
    refresh: vi.fn(),
  };
}

describe('SessionControls Quick-Collab single-upload originAttachments sends', () => {
  beforeEach(() => {
    __resetQuickCollabAgentsCacheForTests();
    relayApiFetchMock.mockReset();
    uploadMock.mockReset();
    persistPendingUploadFileMock.mockReset().mockResolvedValue({ persisted: false, snapshotFile: null });
    listPendingUploadsForKeyMock.mockReset().mockResolvedValue([]);
    deletePendingUploadMock.mockReset().mockResolvedValue(undefined);
    sessionStorage.clear();
    setFileRelayUser('user-a');
  });

  afterEach(() => {
    cleanup();
  });

  it('uploads ONCE to host for pure-image @all across 3 remote servers, skips missing members, sends lightweight originAttachments, and clears attachments on success', async () => {
    const sentPayloads: Array<Record<string, unknown>> = [];
    relayApiFetchMock.mockImplementation(async (_origin: unknown, path: string, init?: RequestInit) => {
      if (path.startsWith(`${QUICK_COLLAB_API_PATH}/agents`)) {
        return {
          agents: [
            makeAgent({ id: 'ag-r1', targetServerId: 'srv-r1', targetSessionKey: 'deck_r1_brain', effectiveAlias: 'r1' }),
            makeAgent({ id: 'ag-r2', targetServerId: 'srv-r2', targetSessionKey: 'deck_r2_brain', effectiveAlias: 'r2' }),
            makeAgent({ id: 'ag-r3', targetServerId: 'srv-r3', targetSessionKey: 'deck_r3_brain', effectiveAlias: 'r3' }),
            makeAgent({ id: 'ag-missing', targetServerId: 'srv-dead', targetSessionKey: 'deck_dead_brain', effectiveAlias: 'dead', missing: true }),
          ],
        };
      }
      if (path.startsWith(`${QUICK_COLLAB_API_PATH}/send`)) {
        sentPayloads.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return {
          correlationId: 'qcc_1',
          results: [{ serverId: 'srv-r1', sessionKey: 'deck_r1_brain', kind: 'main', alias: 'r1', messageId: 'm1', status: QUICK_COLLAB_SEND_STATUS.DELIVERED }],
        };
      }
      return {};
    });

    uploadMock.mockImplementation(async (opts: { serverId: string }) => ({
      ok: true,
      attachment: {
        id: `att-${opts.serverId}`,
        serverId: opts.serverId,
        daemonPath: `/${opts.serverId}/shot.png`,
        name: 'shot.png',
        size: 8,
      },
    }));

    const onSend = vi.fn();
    const hostWs = makeWs('srv-host', null);
    const view = render(
      <SessionControls
        ws={hostWs as any}
        activeSession={{ name: 'deck_app_brain', project: 'app', role: 'brain', agentType: 'claude-code', state: 'idle' } as any}
        connected
        serverId="srv-host"
        quickData={makeQuickData() as any}
        onSend={onSend}
      />,
    );

    await waitFor(() => {
      expect(relayApiFetchMock.mock.calls.some((call) => String(call[1]).startsWith(`${QUICK_COLLAB_API_PATH}/agents`))).toBe(true);
    });

    const fileInput = view.container.querySelector('input[type="file"]') as HTMLInputElement;
    const shotFile = new File(['pngbytes'], 'shot.png', { type: 'image/png' });
    Object.defineProperty(fileInput, 'files', { value: [shotFile], configurable: true });
    fileInput.dispatchEvent(new Event('change', { bubbles: true }));
    await waitFor(() => {
      expect(uploadMock).toHaveBeenCalledTimes(1);
    });

    await waitFor(() => {
      expect(view.container.querySelectorAll('.attachment-badge').length).toBe(1);
    });

    const input = view.container.querySelector('.controls-input[contenteditable="true"]') as HTMLDivElement;
    input.textContent = buildQuickCollabAllComposerReference('all');
    fireEvent.input(input);
    const sendBtn = view.container.querySelector('button.btn-primary') as HTMLButtonElement;
    fireEvent.click(sendBtn);

    await waitFor(() => {
      expect(sentPayloads).toHaveLength(1);
    });
    expect(onSend).not.toHaveBeenCalled();

    // STRICT: browser uploaded ONCE to host only — zero remote server uploads!
    expect(uploadMock).toHaveBeenCalledTimes(1);
    expect((uploadMock.mock.calls[0]![0] as { serverId: string }).serverId).toBe('srv-host');

    const sent = sentPayloads[0]!;
    expect(sent.all).toBe(true);
    expect(sent.body).toBe('#1:(/srv-host/shot.png)');
    expect(sent.displayText).toBe(`${buildQuickCollabAllComposerReference('all')} #1:(/srv-host/shot.png)`);
    expect(sent.bodyByServer).toBeUndefined();
    expect(sent.originAttachments).toEqual([
      { seq: 1, path: '/srv-host/shot.png', name: 'shot.png', attachmentId: 'att-srv-host' },
    ]);
    expect((sent.targets as Array<{ serverId: string }>).map((t) => t.serverId)).toEqual(['srv-r1', 'srv-r2', 'srv-r3']);

    await waitFor(() => {
      expect(view.container.querySelectorAll('.attachment-badge').length).toBe(0);
    });
  });

  it('retains attachments and text when /api/quick-collab/send fails, then succeeds on retry without re-uploading', async () => {
    let failSend = true;
    const sentPayloads: Array<Record<string, unknown>> = [];
    relayApiFetchMock.mockImplementation(async (_origin: unknown, path: string, init?: RequestInit) => {
      if (path.startsWith(`${QUICK_COLLAB_API_PATH}/agents`)) {
        return {
          agents: [makeAgent({ id: 'ag-r1', targetServerId: 'srv-r1', targetSessionKey: 'deck_r1_brain', effectiveAlias: 'r1' })],
        };
      }
      if (path.startsWith(`${QUICK_COLLAB_API_PATH}/send`)) {
        if (failSend) throw new Error('send_failed_boom');
        sentPayloads.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return {
          correlationId: 'qcc_2',
          results: [{ serverId: 'srv-r1', sessionKey: 'deck_r1_brain', kind: 'main', alias: 'r1', messageId: 'm2', status: QUICK_COLLAB_SEND_STATUS.DELIVERED }],
        };
      }
      return {};
    });

    uploadMock.mockResolvedValue({
      ok: true,
      attachment: {
        id: 'att-host-2',
        serverId: 'srv-host',
        daemonPath: '/srv-host/pic.png',
        name: 'pic.png',
        size: 8,
      },
    });

    const hostWs = makeWs('srv-host', null);
    const view = render(
      <SessionControls
        ws={hostWs as any}
        activeSession={{ name: 'deck_app_brain', project: 'app', role: 'brain', agentType: 'claude-code', state: 'idle' } as any}
        connected
        serverId="srv-host"
        quickData={makeQuickData() as any}
        onSend={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(relayApiFetchMock.mock.calls.some((call) => String(call[1]).startsWith(`${QUICK_COLLAB_API_PATH}/agents`))).toBe(true);
    });

    const fileInput = view.container.querySelector('input[type="file"]') as HTMLInputElement;
    const picFile = new File(['png'], 'pic.png', { type: 'image/png' });
    Object.defineProperty(fileInput, 'files', { value: [picFile], configurable: true });
    fileInput.dispatchEvent(new Event('change', { bubbles: true }));
    await waitFor(() => {
      expect(uploadMock).toHaveBeenCalledTimes(1);
    });

    await waitFor(() => {
      expect(view.container.querySelectorAll('.attachment-badge').length).toBe(1);
    });

    const input = view.container.querySelector('.controls-input[contenteditable="true"]') as HTMLDivElement;
    input.textContent = '@r1 check this';
    fireEvent.input(input);
    const sendBtn = view.container.querySelector('button.btn-primary') as HTMLButtonElement;
    fireEvent.click(sendBtn);

    await waitFor(() => {
      expect(view.container.textContent).toContain('send_failed_boom');
    });
    expect(input.textContent).toContain('check this');
    expect(view.container.querySelectorAll('.attachment-badge').length).toBe(1);

    failSend = false;
    fireEvent.click(sendBtn);
    await waitFor(() => {
      expect(sentPayloads).toHaveLength(1);
    });
    expect(uploadMock).toHaveBeenCalledTimes(1);
    expect(sentPayloads[0]?.body).toBe('#1:(/srv-host/pic.png) check this');
    expect(sentPayloads[0]?.originAttachments).toEqual([
      { seq: 1, path: '/srv-host/pic.png', name: 'pic.png', attachmentId: 'att-host-2' },
    ]);
    await waitFor(() => {
      expect(view.container.querySelectorAll('.attachment-badge').length).toBe(0);
    });
  });
});
