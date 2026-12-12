/**
 * @vitest-environment jsdom
 */
import { cleanup, render, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GLOBAL_TASK_MODE_MSG } from '../../shared/global-task-mode.js';

const mockCloudDocSubHandlers = new Map<string, (ev: unknown) => void>();
const mockUpdateCloudDocMeta = vi.fn();
const mockSendCloudDocLiveAck = vi.fn();
const mockFetchCloudDocOnlyOfficeConfig = vi.fn();
const mockFetchCloudDocState = vi.fn();
const mockFetchOnlyOfficeConfig = vi.fn();
const mockFetchServerDocState = vi.fn();
const mockRequestOnlyOfficeDocWsTicket = vi.fn();

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => fallback ?? key,
    i18n: { language: 'en' },
  }),
}));

vi.mock('../src/onlyoffice-preload.js', () => ({
  loadOnlyOfficeScript: vi.fn(async () => {}),
}));

vi.mock('../src/global-task-mode-store.js', () => ({
  globalTaskModeStore: {
    subscribeCloudDoc: vi.fn((docId: string, _meta: unknown, listener: (ev: unknown) => void) => {
      mockCloudDocSubHandlers.set(docId, listener);
      return () => {
        if (mockCloudDocSubHandlers.get(docId) === listener) {
          mockCloudDocSubHandlers.delete(docId);
        }
      };
    }),
    updateCloudDocSubscriptionMeta: (...args: unknown[]) => mockUpdateCloudDocMeta(...args),
    sendCloudDocLiveAck: (...args: unknown[]) => mockSendCloudDocLiveAck(...args),
  },
}));

vi.mock('../src/api.js', async () => {
  const actual = await vi.importActual<typeof import('../src/api.js')>('../src/api.js');
  return {
    ...actual,
    fetchCloudDocOnlyOfficeConfig: (...args: unknown[]) => mockFetchCloudDocOnlyOfficeConfig(...args),
    fetchCloudDocState: (...args: unknown[]) => mockFetchCloudDocState(...args),
    fetchOnlyOfficeConfig: (...args: unknown[]) => mockFetchOnlyOfficeConfig(...args),
    fetchServerDocState: (...args: unknown[]) => mockFetchServerDocState(...args),
    requestOnlyOfficeDocWsTicket: (...args: unknown[]) => mockRequestOnlyOfficeDocWsTicket(...args),
  };
});

import OfficePreview, { formatCollaboraGoToCellTarget } from '../src/components/OfficePreview.js';

describe('OfficePreview Phase 2 L2 live cell bridge', () => {
  beforeEach(() => {
    mockCloudDocSubHandlers.clear();
    mockUpdateCloudDocMeta.mockReset();
    mockSendCloudDocLiveAck.mockReset();
    mockFetchCloudDocOnlyOfficeConfig.mockReset();
    mockFetchCloudDocState.mockReset();
    mockFetchOnlyOfficeConfig.mockReset();
    mockFetchServerDocState.mockReset();
    mockRequestOnlyOfficeDocWsTicket.mockReset();
    (window as unknown as { DocsAPI?: unknown }).DocsAPI = {
      DocEditor: vi.fn((holderId: string) => {
        const holder = document.getElementById(holderId);
        if (holder) {
          const iframe = document.createElement('iframe');
          holder.appendChild(iframe);
        }
        return { destroyEditor: vi.fn() };
      }),
    };
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    delete (window as unknown as { DocsAPI?: unknown }).DocsAPI;
  });

  it('completes 3-step ONLYOFFICE plugin handshake only for active host descendant iframe, rejects spoofed sources, and forwards live cell acks', async () => {
    mockFetchCloudDocOnlyOfficeConfig.mockResolvedValue({
      enabled: true,
      engine: 'onlyoffice',
      role: 'editor',
      allowDownload: true,
      mode: 'edit',
      fileType: 'xlsx',
      documentType: 'cell',
      scriptUrl: `${window.location.origin}/onlyoffice/web-apps/apps/api/documents/api.js`,
      fileUrl: `${window.location.origin}/api/cloud-docs/onlyoffice/file/tok`,
      editorSessionKey: 'doc-key-v1',
      editorRoomId: 'room-oo-l2',
      config: {
        documentType: 'cell',
        document: { fileType: 'xlsx', key: 'doc-key-v1', title: 'Live.xlsx', url: `${window.location.origin}/file` },
        editorConfig: { mode: 'edit', callbackUrl: `${window.location.origin}/cb`, lang: 'en', user: { id: 'u1', name: 'Alice' } },
        token: 'tok',
      },
    });
    mockFetchCloudDocState.mockResolvedValue({ docVersion: 1, saveSeq: 0, contentSha256: 'sha1' });

    const { container } = render(
      <OfficePreview
        cloudDocId="cdoc_l2_oo"
        mimeType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        path="Live.xlsx"
      />,
    );

    await waitFor(() => expect(container.querySelector('[data-testid="onlyoffice-editor-host"] iframe')).toBeTruthy());
    await waitFor(() => expect(mockCloudDocSubHandlers.has('cdoc_l2_oo')).toBe(true));

    const hostIframe = container.querySelector('[data-testid="onlyoffice-editor-host"] iframe') as HTMLIFrameElement;
    const postedToPlugin: Array<Record<string, unknown>> = [];
    const pluginWin = {
      postMessage: vi.fn((data: Record<string, unknown>) => {
        postedToPlugin.push(data);
      }),
    } as unknown as Window;
    Object.defineProperty(hostIframe, 'contentWindow', { value: pluginWin, configurable: true });

    // Spoofed top-level / non-editor source must NOT receive oo_live_bind
    const spoofedSource = { postMessage: vi.fn() } as unknown as Window;
    window.dispatchEvent(new MessageEvent('message', {
      origin: window.location.origin,
      source: spoofedSource,
      data: { type: 'oo_live_hello', documentKey: 'doc-key-v1' },
    }));
    expect((spoofedSource.postMessage as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();

    // Legitimate descendant plugin frame -> oo_live_bind
    window.dispatchEvent(new MessageEvent('message', {
      origin: window.location.origin,
      source: pluginWin,
      data: { type: 'oo_live_hello', documentKey: 'doc-key-v1' },
    }));
    expect(postedToPlugin).toHaveLength(1);
    const bindMsg = postedToPlugin[0]!;
    expect(bindMsg.type).toBe('oo_live_bind');
    expect(bindMsg.documentKey).toBe('doc-key-v1');
    const channelToken = String(bindMsg.channelToken);
    const editorGen = Number(bindMsg.editorGeneration);

    // Complete handshake with oo_live_ready
    window.dispatchEvent(new MessageEvent('message', {
      origin: window.location.origin,
      source: pluginWin,
      data: {
        type: 'oo_live_ready',
        channelToken,
        editorGeneration: editorGen,
        documentKey: 'doc-key-v1',
      },
    }));

    // Frame with missing or wrong editorRoomId must reject fail-closed BEFORE calling plugin!
    const listener = mockCloudDocSubHandlers.get('cdoc_l2_oo')!;
    listener({
      type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_OP,
      docId: 'cdoc_l2_oo',
      opId: 'op_oo_missing_room',
      editorGeneration: editorGen,
      editorSessionKey: 'doc-key-v1',
      sheetName: 'Sheet1',
      cellRef: 'C3',
      value: 'NoRoom',
      ts: Date.now(),
    });
    listener({
      type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_OP,
      docId: 'cdoc_l2_oo',
      opId: 'op_oo_wrong_room',
      editorGeneration: editorGen,
      editorSessionKey: 'doc-key-v1',
      editorRoomId: 'room-oo-stale',
      sheetName: 'Sheet1',
      cellRef: 'C3',
      value: 'WrongRoom',
      ts: Date.now(),
    });
    expect(postedToPlugin.some((m) => m.type === 'oo_live_apply')).toBe(false);
    expect(mockSendCloudDocLiveAck).toHaveBeenCalledWith({
      docId: 'cdoc_l2_oo',
      opId: 'op_oo_missing_room',
      editorGeneration: editorGen,
      applied: false,
      reason: 'rejected_before_apply',
    });
    expect(mockSendCloudDocLiveAck).toHaveBeenCalledWith({
      docId: 'cdoc_l2_oo',
      opId: 'op_oo_wrong_room',
      editorGeneration: editorGen,
      applied: false,
      reason: 'rejected_before_apply',
    });
    mockSendCloudDocLiveAck.mockClear();

    // Push CLOUD_DOC_LIVE_OP via store subscription with matching editorRoomId
    listener({
      type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_OP,
      docId: 'cdoc_l2_oo',
      opId: 'op_oo_1',
      editorGeneration: editorGen,
      editorSessionKey: 'doc-key-v1',
      editorRoomId: 'room-oo-l2',
      sheetName: 'Sheet1',
      cellRef: 'C3',
      value: 'Hello L2',
      ts: Date.now(),
    });

    await waitFor(() => expect(postedToPlugin.some((m) => m.type === 'oo_live_apply')).toBe(true));
    const applyMsg = postedToPlugin.find((m) => m.type === 'oo_live_apply')!;
    expect(applyMsg).toMatchObject({
      channelToken,
      editorGeneration: editorGen,
      opId: 'op_oo_1',
      sheetName: 'Sheet1',
      cellRef: 'C3',
      value: 'Hello L2',
    });

    // Wrong channelToken oo_live_ack is ignored
    window.dispatchEvent(new MessageEvent('message', {
      origin: window.location.origin,
      source: pluginWin,
      data: { type: 'oo_live_ack', channelToken: 'wrong-token', editorGeneration: editorGen, opId: 'op_oo_1', applied: false },
    }));
    expect(mockSendCloudDocLiveAck).not.toHaveBeenCalled();

    // Valid oo_live_ack relays cleanly to globalTaskModeStore.sendCloudDocLiveAck
    window.dispatchEvent(new MessageEvent('message', {
      origin: window.location.origin,
      source: pluginWin,
      data: { type: 'oo_live_ack', channelToken, editorGeneration: editorGen, opId: 'op_oo_1', applied: true },
    }));
    expect(mockSendCloudDocLiveAck).toHaveBeenCalledWith({
      docId: 'cdoc_l2_oo',
      opId: 'op_oo_1',
      editorGeneration: editorGen,
      applied: true,
    });
  });

  it('dispatches Collabora atomic UNO Ipc command + correlated Action_Save_Resp ExtendedData when l2Supported=true', async () => {
    expect(formatCollaboraGoToCellTarget("Bob's Sheet", 'D5')).toBe("$'Bob''s Sheet'.D5");

    mockFetchCloudDocOnlyOfficeConfig.mockResolvedValue({
      enabled: true,
      engine: 'collabora',
      role: 'editor',
      allowDownload: true,
      mode: 'edit',
      fileType: 'xlsx',
      documentType: 'cell',
      collaboraUrl: `${window.location.origin}/cool/wopi`,
      wopiAccessToken: 'wopi-tok',
      editorSessionKey: 'cdoc:cdoc_l2_cool',
      editorRoomId: 'room-cool-l2',
      l2Supported: true,
    });
    mockFetchCloudDocState.mockResolvedValue({ docVersion: 1, saveSeq: 0, contentSha256: 'sha1' });

    const { container } = render(
      <OfficePreview
        cloudDocId="cdoc_l2_cool"
        mimeType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        path="Calc.xlsx"
      />,
    );

    await waitFor(() => expect(container.querySelector('[data-testid="collabora-wopi-iframe"]')).toBeTruthy());
    await waitFor(() => expect(mockCloudDocSubHandlers.has('cdoc_l2_cool')).toBe(true));

    const iframe = container.querySelector('[data-testid="collabora-wopi-iframe"]') as HTMLIFrameElement;
    const sentMessages: Array<{ MessageId: string; Values?: Record<string, unknown> }> = [];
    const fakeFrameWin = {
      postMessage: vi.fn((raw: string) => {
        const parsed = JSON.parse(raw) as { MessageId: string; Values?: Record<string, unknown> };
        sentMessages.push(parsed);
        queueMicrotask(() => {
          if (parsed.MessageId === 'Send_UNO_Command') {
            window.dispatchEvent(new MessageEvent('message', {
              origin: window.location.origin,
              source: fakeFrameWin,
              data: JSON.stringify({
                MessageId: 'Send_UNO_Command_Resp',
                Values: {
                  CommandName: parsed.Values?.Command,
                  OpId: parsed.Values?.OpId,
                  success: true,
                  sheetName: 'Sheet1',
                  cellRef: 'F6',
                },
              }),
            }));
          } else if (parsed.MessageId === 'Action_Save') {
            // Unrelated human Action_Save_Resp without matching imcodesOpId MUST NOT wake the waiter!
            window.dispatchEvent(new MessageEvent('message', {
              origin: window.location.origin,
              source: fakeFrameWin,
              data: JSON.stringify({ MessageId: 'Action_Save_Resp', Values: { success: true } }),
            }));
            window.dispatchEvent(new MessageEvent('message', {
              origin: window.location.origin,
              source: fakeFrameWin,
              data: JSON.stringify({
                MessageId: 'Action_Save_Resp',
                Values: { success: true, ExtendedData: 'imcodesOpId=unrelated_op' },
              }),
            }));
            // Real correlated Action_Save_Resp carrying op_cool_1 completes it!
            window.dispatchEvent(new MessageEvent('message', {
              origin: window.location.origin,
              source: fakeFrameWin,
              data: JSON.stringify({
                MessageId: 'Action_Save_Resp',
                Values: { success: true, ExtendedData: String(parsed.Values?.ExtendedData ?? '') },
              }),
            }));
          }
        });
      }),
    } as unknown as Window;
    Object.defineProperty(iframe, 'contentWindow', { value: fakeFrameWin, configurable: true });

    window.dispatchEvent(new MessageEvent('message', {
      origin: window.location.origin,
      source: fakeFrameWin,
      data: JSON.stringify({ MessageId: 'App_LoadingStatus', Values: { Status: 'Document_Loaded' } }),
    }));

    const genCall = mockUpdateCloudDocMeta.mock.calls.at(-1)?.[1] as { editorGeneration?: number } | undefined;
    const editorGen = genCall?.editorGeneration ?? 1;

    const listener = mockCloudDocSubHandlers.get('cdoc_l2_cool')!;
    // Missing or wrong roomId on Collabora frame must reject BEFORE Send_UNO_Command
    listener({
      type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_OP,
      docId: 'cdoc_l2_cool',
      opId: 'op_cool_wrong_room',
      editorGeneration: editorGen,
      editorSessionKey: 'cdoc:cdoc_l2_cool',
      editorRoomId: 'room-cool-stale',
      sheetName: 'Sheet1',
      cellRef: 'F6',
      value: 123,
      ts: Date.now(),
    });
    expect(sentMessages).toHaveLength(0);
    expect(mockSendCloudDocLiveAck).toHaveBeenCalledWith({
      docId: 'cdoc_l2_cool',
      opId: 'op_cool_wrong_room',
      editorGeneration: editorGen,
      applied: false,
      reason: 'rejected_before_apply',
    });
    mockSendCloudDocLiveAck.mockClear();

    listener({
      type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_OP,
      docId: 'cdoc_l2_cool',
      opId: 'op_cool_1',
      editorGeneration: editorGen,
      editorSessionKey: 'cdoc:cdoc_l2_cool',
      editorRoomId: 'room-cool-l2',
      sheetName: 'Sheet1',
      cellRef: 'F6',
      value: 777,
      ts: Date.now(),
    });

    await waitFor(() => expect(mockSendCloudDocLiveAck).toHaveBeenCalledTimes(1));
    expect(mockSendCloudDocLiveAck).toHaveBeenCalledWith({
      docId: 'cdoc_l2_cool',
      opId: 'op_cool_1',
      editorGeneration: editorGen,
      applied: true,
    });
    expect(sentMessages.map((m) => m.MessageId)).toEqual([
      'Send_UNO_Command',
      'Action_Save',
    ]);
    expect(sentMessages[0]?.Values?.Command).toBe('.uno:ImcodesLiveSetCell');
    expect(sentMessages[0]?.Values?.OpId).toBe('op_cool_1');
    expect(sentMessages[1]?.Values?.ExtendedData).toBe('imcodesOpId=op_cool_1');
  });

  it('ignores uncorrelated Action_Save_Resp, rejects explicit pre-apply target failure, and keeps ambiguous UNO failure in collabora_apply_uncertain', async () => {
    mockFetchCloudDocOnlyOfficeConfig.mockResolvedValue({
      enabled: true,
      engine: 'collabora',
      role: 'editor',
      allowDownload: true,
      mode: 'edit',
      fileType: 'xlsx',
      documentType: 'cell',
      collaboraUrl: `${window.location.origin}/cool/wopi`,
      wopiAccessToken: 'wopi-tok-2',
      editorSessionKey: 'cdoc:cdoc_cool_verify',
      editorRoomId: 'room-cool-verify',
      l2Supported: true,
    });
    mockFetchCloudDocState.mockResolvedValue({ docVersion: 1, saveSeq: 0, contentSha256: 'sha1' });

    const { container } = render(
      <OfficePreview
        cloudDocId="cdoc_cool_verify"
        mimeType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        path="Calc.xlsx"
      />,
    );

    await waitFor(() => expect(container.querySelector('[data-testid="collabora-wopi-iframe"]')).toBeTruthy());
    await waitFor(() => expect(mockCloudDocSubHandlers.has('cdoc_cool_verify')).toBe(true));

    const iframe = container.querySelector('[data-testid="collabora-wopi-iframe"]') as HTMLIFrameElement;
    let simulateMode: 'pre_apply_target' | 'ambiguous_mismatch' | 'ambiguous_fail' | 'save_fail' = 'pre_apply_target';
    const sentMessages: Array<{ MessageId: string; Values?: Record<string, unknown> }> = [];
    const fakeFrameWin = {
      postMessage: vi.fn((raw: string) => {
        const parsed = JSON.parse(raw) as { MessageId: string; Values?: { Command?: string; OpId?: string; ExtendedData?: string } };
        sentMessages.push(parsed);
        queueMicrotask(() => {
          if (parsed.MessageId === 'Send_UNO_Command') {
            if (simulateMode === 'pre_apply_target') {
              window.dispatchEvent(new MessageEvent('message', {
                origin: window.location.origin,
                source: fakeFrameWin,
                data: JSON.stringify({
                  MessageId: 'Send_UNO_Command_Resp',
                  Values: { CommandName: '.uno:ImcodesLiveSetCell', OpId: parsed.Values?.OpId, success: false, reason: 'target_verification_failed' },
                }),
              }));
            } else if (simulateMode === 'ambiguous_mismatch') {
              window.dispatchEvent(new MessageEvent('message', {
                origin: window.location.origin,
                source: fakeFrameWin,
                data: JSON.stringify({
                  MessageId: 'Send_UNO_Command_Resp',
                  Values: { CommandName: '.uno:ImcodesLiveSetCell', OpId: parsed.Values?.OpId, success: true, sheetName: 'WrongSheet', cellRef: 'Z99' },
                }),
              }));
            } else if (simulateMode === 'ambiguous_fail') {
              window.dispatchEvent(new MessageEvent('message', {
                origin: window.location.origin,
                source: fakeFrameWin,
                data: JSON.stringify({
                  MessageId: 'Send_UNO_Command_Resp',
                  Values: { CommandName: '.uno:ImcodesLiveSetCell', OpId: parsed.Values?.OpId, success: false },
                }),
              }));
            } else {
              window.dispatchEvent(new MessageEvent('message', {
                origin: window.location.origin,
                source: fakeFrameWin,
                data: JSON.stringify({
                  MessageId: 'Send_UNO_Command_Resp',
                  Values: { CommandName: '.uno:ImcodesLiveSetCell', OpId: parsed.Values?.OpId, success: true, sheetName: 'Sheet1', cellRef: 'B2' },
                }),
              }));
            }
          } else if (parsed.MessageId === 'Action_Save') {
            window.dispatchEvent(new MessageEvent('message', {
              origin: window.location.origin,
              source: fakeFrameWin,
              data: JSON.stringify({ MessageId: 'Action_Save_Resp', Values: { success: true } }), // no imcodesOpId -> ignored!
            }));
            window.dispatchEvent(new MessageEvent('message', {
              origin: window.location.origin,
              source: fakeFrameWin,
              data: JSON.stringify({
                MessageId: 'Action_Save_Resp',
                Values: { success: false, ExtendedData: String(parsed.Values?.ExtendedData ?? '') },
              }),
            }));
          }
        });
      }),
    } as unknown as Window;
    Object.defineProperty(iframe, 'contentWindow', { value: fakeFrameWin, configurable: true });

    window.dispatchEvent(new MessageEvent('message', {
      origin: window.location.origin,
      source: fakeFrameWin,
      data: JSON.stringify({ MessageId: 'App_LoadingStatus', Values: { Status: 'Document_Loaded' } }),
    }));

    const genCall = mockUpdateCloudDocMeta.mock.calls.at(-1)?.[1] as { editorGeneration?: number } | undefined;
    const editorGen = genCall?.editorGeneration ?? 1;
    const listener = mockCloudDocSubHandlers.get('cdoc_cool_verify')!;

    // 1. Explicit pre-apply target failure -> target_verification_failed (no Action_Save)
    listener({
      type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_OP,
      docId: 'cdoc_cool_verify',
      opId: 'op_cool_target_fail',
      editorGeneration: editorGen,
      editorSessionKey: 'cdoc:cdoc_cool_verify',
      editorRoomId: 'room-cool-verify',
      sheetName: 'Sheet1',
      cellRef: 'B2',
      value: 111,
      ts: Date.now(),
    });
    await waitFor(() => expect(mockSendCloudDocLiveAck).toHaveBeenCalledTimes(1));
    expect(sentMessages.map((m) => m.MessageId)).toEqual(['Send_UNO_Command']);
    expect(mockSendCloudDocLiveAck).toHaveBeenLastCalledWith({
      docId: 'cdoc_cool_verify',
      opId: 'op_cool_target_fail',
      editorGeneration: editorGen,
      applied: false,
      reason: 'target_verification_failed',
    });

    // 2. Mismatched VerifiedSheet/Cell after success=true -> collabora_apply_uncertain (hub keeps outcome_unknown)
    simulateMode = 'ambiguous_mismatch';
    sentMessages.length = 0;
    listener({
      type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_OP,
      docId: 'cdoc_cool_verify',
      opId: 'op_cool_mismatch_sheet',
      editorGeneration: editorGen,
      editorSessionKey: 'cdoc:cdoc_cool_verify',
      editorRoomId: 'room-cool-verify',
      sheetName: 'Sheet1',
      cellRef: 'B2',
      value: 112,
      ts: Date.now(),
    });
    await waitFor(() => expect(mockSendCloudDocLiveAck).toHaveBeenCalledTimes(2));
    expect(sentMessages.map((m) => m.MessageId)).toEqual(['Send_UNO_Command']);
    expect(mockSendCloudDocLiveAck).toHaveBeenLastCalledWith({
      docId: 'cdoc_cool_verify',
      opId: 'op_cool_mismatch_sheet',
      editorGeneration: editorGen,
      applied: false,
      reason: 'collabora_apply_uncertain',
    });

    // 3. Ambiguous failure without pre-apply reason -> collabora_apply_uncertain (NEVER rejected_before_apply)
    simulateMode = 'ambiguous_fail';
    sentMessages.length = 0;
    listener({
      type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_OP,
      docId: 'cdoc_cool_verify',
      opId: 'op_cool_ambig_fail',
      editorGeneration: editorGen,
      editorSessionKey: 'cdoc:cdoc_cool_verify',
      editorRoomId: 'room-cool-verify',
      sheetName: 'Sheet1',
      cellRef: 'B2',
      value: 113,
      ts: Date.now(),
    });
    await waitFor(() => expect(mockSendCloudDocLiveAck).toHaveBeenCalledTimes(3));
    expect(mockSendCloudDocLiveAck).toHaveBeenLastCalledWith({
      docId: 'cdoc_cool_verify',
      opId: 'op_cool_ambig_fail',
      editorGeneration: editorGen,
      applied: false,
      reason: 'collabora_apply_uncertain',
    });

    // 4. Correlated Action_Save failure -> collabora_save_failed (ignores preceding uncorrelated success=true)
    simulateMode = 'save_fail';
    sentMessages.length = 0;
    listener({
      type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_OP,
      docId: 'cdoc_cool_verify',
      opId: 'op_cool_save_fail',
      editorGeneration: editorGen,
      editorSessionKey: 'cdoc:cdoc_cool_verify',
      editorRoomId: 'room-cool-verify',
      sheetName: 'Sheet1',
      cellRef: 'B2',
      value: 222,
      ts: Date.now(),
    });
    await waitFor(() => expect(mockSendCloudDocLiveAck).toHaveBeenCalledTimes(4));
    expect(sentMessages.map((m) => m.MessageId)).toEqual(['Send_UNO_Command', 'Action_Save']);
    expect(mockSendCloudDocLiveAck).toHaveBeenLastCalledWith({
      docId: 'cdoc_cool_verify',
      opId: 'op_cool_save_fail',
      editorGeneration: editorGen,
      applied: false,
      reason: 'collabora_save_failed',
    });
  });
});
