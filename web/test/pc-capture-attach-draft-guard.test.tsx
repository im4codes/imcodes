/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, waitFor } from '@testing-library/preact';
import type { SessionInfo } from '../src/types.js';
import type { WsClient } from '../src/ws-client.js';
import type { PendingSharedSessionUpload } from '../src/services/share-receiver.js';

const uploadFileWithDirectFallbackMock = vi.fn();

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => (typeof fallback === 'string' ? fallback : key),
    i18n: { language: 'en', resolvedLanguage: 'en' },
  }),
}));

vi.mock('../src/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api.js')>();
  return {
    ...actual,
    getUserPref: vi.fn(async () => null),
    saveUserPref: vi.fn(async () => undefined),
  };
});

vi.mock('../src/direct-file-transfer.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/direct-file-transfer.js')>();
  return {
    ...actual,
    uploadFileWithDirectFallback: (...args: unknown[]) => uploadFileWithDirectFallbackMock(...args),
  };
});

import { SessionControls } from '../src/components/SessionControls.js';

function makeSession(name = 'deck_sub_cap_1'): SessionInfo {
  return {
    name,
    project: 'cap',
    role: 'w1',
    label: 'Cap Sub',
    agentType: 'claude-code-sdk',
    runtimeType: 'transport',
    state: 'idle',
    projectDir: '/work/cap',
  };
}

function makeQuickData() {
  return {
    data: { history: [], commands: [], phrases: [] },
    loaded: true,
    loading: false,
    history: [],
    commands: [],
    phrases: [],
    reload: vi.fn(),
    recordHistory: vi.fn(),
    addCommand: vi.fn(),
    updateCommand: vi.fn(),
    removeCommand: vi.fn(),
    addPhrase: vi.fn(),
    removePhrase: vi.fn(),
    clearHistory: vi.fn(),
    removeHistoryEntry: vi.fn(),
  } as never;
}

function makeWs(serverId: string) {
  return {
    connected: true,
    targetsServer: vi.fn((sid: string) => sid === serverId),
    getServerId: vi.fn(() => serverId),
    getExternalRelayOrigin: vi.fn(() => null),
    getExplicitAccountUserId: vi.fn(() => null),
    onDaemonCapabilitySnapshot: vi.fn(() => () => undefined),
    onMessage: vi.fn(() => () => undefined),
    send: vi.fn(),
    sendSessionCommand: vi.fn(),
    sendSessionCommandUrgent: vi.fn(),
  } as unknown as WsClient;
}

describe('PC capture attach strict draft guard (SessionControls)', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    uploadFileWithDirectFallbackMock.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  it('aborts attach upload on unmount and prevents late completion from writing composer draft', async () => {
    let capturedSignal: AbortSignal | undefined;
    let resolveUpload!: (val: { attachment: { daemonPath: string; id: string; serverId: string } }) => void;
    uploadFileWithDirectFallbackMock.mockImplementation((args: { signal?: AbortSignal }) => {
      capturedSignal = args.signal;
      return new Promise((resolve) => {
        resolveUpload = resolve;
      });
    });

    const onDeliveryResult = vi.fn();
    const session = makeSession('deck_sub_cap_1');
    const draftKey = 'rcc_draft_attachments_srv-1:session:deck_sub_cap_1';
    const parentController = new AbortController();
    const upload: PendingSharedSessionUpload = {
      id: 'pc-capture:late-attach',
      requestId: 'late-attach',
      serverId: 'srv-1',
      sessionName: session.name,
      isSub: true,
      files: [new File(['png'], 'capture.png', { type: 'image/png' })],
      autoSend: false,
      signal: parentController.signal,
      isTerminal: () => parentController.signal.aborted,
      onDeliveryResult,
    };

    const view = render(
      <SessionControls
        ws={makeWs('srv-1')}
        connected={true}
        activeSession={session}
        quickData={makeQuickData()}
        sessions={[session]}
        subSessions={[]}
        serverId="srv-1"
        pendingSharedUpload={upload}
        onPendingSharedUploadConsumed={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(uploadFileWithDirectFallbackMock).toHaveBeenCalledTimes(1);
    });
    expect(capturedSignal?.aborted).toBe(false);

    // Unmount (e.g., switching parent session unmounts SubSessionWindow while bridge stays mounted).
    view.unmount();
    expect(capturedSignal?.aborted).toBe(true);
    expect(onDeliveryResult).toHaveBeenCalledTimes(1);
    expect(onDeliveryResult).toHaveBeenCalledWith({ ok: false, error: 'unmounted' });

    // Simulate a late upload promise that resolves despite AbortSignal.
    await act(async () => {
      resolveUpload({
        attachment: {
          daemonPath: '/uploads/late-capture.png',
          id: 'att-late',
          serverId: 'srv-1',
        },
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onDeliveryResult).toHaveBeenCalledTimes(1);
    expect(sessionStorage.getItem(draftKey)).toBeNull();
    for (let i = 0; i < sessionStorage.length; i += 1) {
      const k = sessionStorage.key(i)!;
      expect(sessionStorage.getItem(k) ?? '').not.toContain('late-capture.png');
    }
  });
});
