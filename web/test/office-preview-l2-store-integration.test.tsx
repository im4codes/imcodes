/**
 * @vitest-environment jsdom
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { cleanup, render, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GLOBAL_TASK_MODE_MSG, GLOBAL_TASK_TICKET_PATH } from '../../shared/global-task-mode.js';

function loadPluginScriptFromServerRoute(): string {
  const src = fs.readFileSync(path.resolve(__dirname, '../../server/src/routes/onlyoffice.ts'), 'utf8');
  const match = src.match(/const ONLYOFFICE_LIVE_PLUGIN_SCRIPT = (`[\s\S]*?\n`);/);
  if (!match) {
    throw new Error('Could not locate ONLYOFFICE_LIVE_PLUGIN_SCRIPT in onlyoffice.ts');
  }
  return String(vm.runInNewContext(match[1]));
}

const ONLYOFFICE_LIVE_PLUGIN_SCRIPT = loadPluginScriptFromServerRoute();

const mockFetchCloudDocOnlyOfficeConfig = vi.fn();
const mockFetchCloudDocState = vi.fn();
const mockApiFetch = vi.fn();

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => fallback ?? key,
    i18n: { language: 'en' },
  }),
}));

vi.mock('../src/onlyoffice-preload.js', () => ({
  loadOnlyOfficeScript: vi.fn(async () => {}),
}));

vi.mock('../src/api.js', async () => {
  const actual = await vi.importActual<typeof import('../src/api.js')>('../src/api.js');
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => mockApiFetch(...args),
    fetchCloudDocOnlyOfficeConfig: (...args: unknown[]) => mockFetchCloudDocOnlyOfficeConfig(...args),
    fetchCloudDocState: (...args: unknown[]) => mockFetchCloudDocState(...args),
  };
});

import OfficePreview from '../src/components/OfficePreview.js';
import { globalTaskModeStore } from '../src/global-task-mode-store.js';

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readyState = FakeWebSocket.CONNECTING;
  sent: Array<Record<string, unknown>> = [];
  private listeners = new Map<string, Set<(ev: unknown) => void>>();

  constructor(public readonly url: string) {
    FakeWebSocket.instances.push(this);
    queueMicrotask(() => {
      if (this.readyState === FakeWebSocket.CLOSED) return;
      this.readyState = FakeWebSocket.OPEN;
      this.dispatch('open', {});
    });
  }

  addEventListener(type: string, fn: (ev: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, fn: (ev: unknown) => void): void {
    this.listeners.get(type)?.delete(fn);
  }

  send(raw: string): void {
    this.sent.push(JSON.parse(raw) as Record<string, unknown>);
  }

  close(): void {
    this.readyState = FakeWebSocket.CLOSED;
  }

  dispatchServerFrame(frame: Record<string, unknown>): void {
    this.dispatch('message', { data: JSON.stringify(frame) });
  }

  private dispatch(type: string, ev: unknown): void {
    for (const fn of this.listeners.get(type) ?? []) {
      fn(ev);
    }
  }
}

describe('OfficePreview + real GlobalTaskModeStore + real plugin.js integration', () => {
  let origWs: typeof globalThis.WebSocket;

  beforeEach(() => {
    origWs = globalThis.WebSocket;
    FakeWebSocket.instances = [];
    (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket = FakeWebSocket as unknown as typeof WebSocket;

    mockFetchCloudDocOnlyOfficeConfig.mockReset();
    mockFetchCloudDocState.mockReset();
    mockApiFetch.mockReset();
    mockApiFetch.mockImplementation(async (url: string) => {
      if (url === GLOBAL_TASK_TICKET_PATH) {
        return { ticket: 'fake-ws-ticket' };
      }
      return {};
    });

    globalTaskModeStore.clearSessionState();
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
    globalTaskModeStore.clearSessionState();
    (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket = origWs;
    vi.restoreAllMocks();
    delete (window as unknown as { DocsAPI?: unknown }).DocsAPI;
  });

  it('delivers editorGeneration on very first DOC_SUBSCRIBE even when child effect runs before parent subscribeCloudDoc, handles duplicate oo_live_hello idempotently, and executes plugin.js zero-reload apply', async () => {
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
      editorSessionKey: 'doc_key_real_1',
      editorRoomId: 'room-real-1',
      config: {
        documentType: 'cell',
        document: { key: 'doc_key_real_1', fileType: 'xlsx', title: 'Sheet.xlsx' },
        editorConfig: { mode: 'edit' },
      },
    });
    mockFetchCloudDocState.mockResolvedValue({ docVersion: 1, saveSeq: 0, contentSha256: 'sha-init' });

    const { container } = render(
      <OfficePreview
        cloudDocId="cdoc_real_1"
        mimeType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        path="Sheet.xlsx"
      />,
    );

    await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThanOrEqual(1));
    const ws = FakeWebSocket.instances[0]!;
    await waitFor(() => {
      const subFrames = ws.sent.filter((f) => f.type === GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE);
      expect(subFrames.length).toBeGreaterThanOrEqual(1);
    });

    const docSubFrames = ws.sent.filter((f) => f.type === GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE);
    expect(docSubFrames[0]).toMatchObject({
      type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE,
      docId: 'cdoc_real_1',
      editorGeneration: 1,
      editorSessionKey: 'doc_key_real_1',
      engine: 'onlyoffice',
      mode: 'edit',
    });

    // Execute the REAL served plugin JS inside an isolated VM context backed by the actual editor host iframe
    const editorIframe = container.querySelector('iframe')!;
    const pluginMessages: Array<(ev: MessageEvent) => void> = [];
    const setValueCalls: Array<{ sheet: string; cell: string; value: unknown }> = [];
    const fakeTopWin = {
      postMessage: (payload: unknown) => {
        window.dispatchEvent(
          new MessageEvent('message', {
            origin: window.location.origin,
            source: fakePluginSource,
            data: payload,
          }),
        );
      },
    };
    const fakePluginSource = {
      postMessage: (msg: unknown) => {
        for (const fn of pluginMessages) {
          fn(new MessageEvent('message', { origin: window.location.origin, source: fakeTopWin as unknown as Window, data: msg }));
        }
      },
    } as unknown as Window;
    Object.defineProperty(editorIframe, 'contentWindow', { value: fakePluginSource, configurable: true });

    const fakeAsc = {
      scope: {} as Record<string, unknown>,
      plugin: {
        init: null as null | (() => void),
        button: null as null | (() => void),
        callCommand: (fn: () => unknown, _r: boolean, _nc: boolean, cb: (res: unknown) => void) => {
          const sandbox = {
            Asc: fakeAsc,
            Api: {
              GetSheet: (name: string) => ({
                GetRange: (cell: string) => ({
                  SetValue: (value: unknown) => {
                    setValueCalls.push({ sheet: name, cell, value });
                  },
                }),
              }),
            },
          };
          const out = vm.runInNewContext(`(${fn.toString()})()`, sandbox);
          cb(out);
        },
      },
    };
    vm.runInNewContext(ONLYOFFICE_LIVE_PLUGIN_SCRIPT, {
      window: {
        top: fakeTopWin,
        location: { search: '?docKey=doc_key_real_1' },
        addEventListener: (_type: string, fn: (ev: MessageEvent) => void) => {
          pluginMessages.push(fn);
        },
        Asc: fakeAsc,
      },
      document: {
        querySelector: () => ({ getAttribute: () => window.location.origin }),
      },
      URLSearchParams,
    });

    // Trigger plugin init -> single oo_live_hello -> oo_live_bind -> oo_live_ready
    fakeAsc.plugin.init?.();
    // Duplicate oo_live_hello with SAME source & generation must keep the SAME channelToken cleanly
    window.dispatchEvent(new MessageEvent('message', {
      origin: window.location.origin,
      source: fakePluginSource,
      data: { type: 'oo_live_hello', documentKey: 'doc_key_real_1' },
    }));

    // Push real CLOUD_DOC_LIVE_OP frame across fake WebSocket -> real store -> real OfficePreview -> real plugin script
    ws.dispatchServerFrame({
      type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_OP,
      docId: 'cdoc_real_1',
      opId: 'op_real_1',
      editorGeneration: 1,
      editorSessionKey: 'doc_key_real_1',
      editorRoomId: 'room-real-1',
      sheetName: 'Sheet1',
      cellRef: 'C3',
      value: 456,
      ts: Date.now(),
    });

    await waitFor(() => {
      const acks = ws.sent.filter((f) => f.type === GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_ACK);
      expect(acks).toHaveLength(1);
    });
    expect(setValueCalls).toEqual([{ sheet: 'Sheet1', cell: 'C3', value: 456 }]);
    expect(ws.sent.find((f) => f.type === GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_ACK)).toMatchObject({
      type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_ACK,
      docId: 'cdoc_real_1',
      opId: 'op_real_1',
      editorGeneration: 1,
      applied: true,
    });
    // Zero editor reloads occurred during live cell update
    expect((window as unknown as { DocsAPI: { DocEditor: ReturnType<typeof vi.fn> } }).DocsAPI.DocEditor).toHaveBeenCalledTimes(1);

    // Remount same editorSessionKey via Local Preview -> Retry ONLYOFFICE (same document version/key):
    // MUST allocate monotonic editorGeneration: 2 (NEVER reuse 1!), reject old gen 1 ops, apply gen 2 ops,
    // and remain zero-reload after the matching CLOUD_DOC_UPDATED forcesave event!
    (container.querySelector('[data-testid="onlyoffice-fallback-btn"]') as HTMLButtonElement).click();
    const retryBtn = await waitFor(() => {
      const btn = container.querySelector('[data-testid="office-preview-retry-onlyoffice"]') as HTMLButtonElement | null;
      expect(btn).toBeTruthy();
      return btn!;
    });
    retryBtn.click();

    await waitFor(() => {
      const gen2Frames = FakeWebSocket.instances.flatMap((sock) => sock.sent).filter(
        (f) =>
          f.type === GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE
          && f.editorSessionKey === 'doc_key_real_1'
          && f.editorGeneration === 2,
      );
      expect(gen2Frames.length).toBeGreaterThanOrEqual(1);
    });
    expect((window as unknown as { DocsAPI: { DocEditor: ReturnType<typeof vi.fn> } }).DocsAPI.DocEditor).toHaveBeenCalledTimes(2);

    // Mount real plugin JS on the second iframe instance once loadOnlyOfficeScript resolves and mounts it
    const secondIframe = await waitFor(() => {
      const el = container.querySelector('iframe');
      expect(el).toBeTruthy();
      return el!;
    });
    const pluginMessages2: Array<(ev: MessageEvent) => void> = [];
    const setValueCalls2: Array<{ sheet: string; cell: string; value: unknown }> = [];
    const fakeTopWin2 = {
      postMessage: (payload: unknown) => {
        window.dispatchEvent(new MessageEvent('message', { origin: window.location.origin, source: fakePluginSource2, data: payload }));
      },
    };
    const fakePluginSource2 = {
      postMessage: (msg: unknown) => {
        for (const fn of pluginMessages2) {
          fn(new MessageEvent('message', { origin: window.location.origin, source: fakeTopWin2 as unknown as Window, data: msg }));
        }
      },
    } as unknown as Window;
    Object.defineProperty(secondIframe, 'contentWindow', { value: fakePluginSource2, configurable: true });
    const fakeAsc2 = {
      scope: {} as Record<string, unknown>,
      plugin: {
        init: null as null | (() => void),
        button: null as null | (() => void),
        callCommand: (fn: () => unknown, _r: boolean, _nc: boolean, cb: (res: unknown) => void) => {
          const out = vm.runInNewContext(`(${fn.toString()})()`, {
            Asc: fakeAsc2,
            Api: {
              GetSheet: (name: string) => ({
                GetRange: (cell: string) => ({
                  SetValue: (value: unknown) => {
                    setValueCalls2.push({ sheet: name, cell, value });
                  },
                }),
              }),
            },
          });
          cb(out);
        },
      },
    };
    vm.runInNewContext(ONLYOFFICE_LIVE_PLUGIN_SCRIPT, {
      window: {
        top: fakeTopWin2,
        location: { search: '?docKey=doc_key_real_1' },
        addEventListener: (_type: string, fn: (ev: MessageEvent) => void) => {
          pluginMessages2.push(fn);
        },
        Asc: fakeAsc2,
      },
      document: { querySelector: () => ({ getAttribute: () => window.location.origin }) },
      URLSearchParams,
    });
    fakeAsc2.plugin.init?.();

    const activeWs = FakeWebSocket.instances.at(-1)!;
    // Dispatch stale op targeting OLD editorGeneration: 1 on same key -> MUST be rejected with ZERO mutation!
    activeWs.dispatchServerFrame({
      type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_OP,
      docId: 'cdoc_real_1',
      opId: 'op_stale_gen1_same_key',
      editorGeneration: 1,
      editorSessionKey: 'doc_key_real_1',
      editorRoomId: 'room-real-1',
      sheetName: 'Sheet1',
      cellRef: 'C3',
      value: 999,
      ts: Date.now(),
    });
    await waitFor(() => {
      const acks = activeWs.sent.filter((f) => f.opId === 'op_stale_gen1_same_key');
      expect(acks).toHaveLength(1);
    });
    expect(activeWs.sent.find((f) => f.opId === 'op_stale_gen1_same_key')).toMatchObject({
      applied: false,
      reason: 'rejected_before_apply',
    });
    expect(setValueCalls2).toHaveLength(0);

    // Dispatch valid op targeting NEW editorGeneration: 2 -> executes plugin SetValue & sends ACK -> matching forcesave echo triggers ZERO reload!
    activeWs.dispatchServerFrame({
      type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_OP,
      docId: 'cdoc_real_1',
      opId: 'op_valid_gen2',
      editorGeneration: 2,
      editorSessionKey: 'doc_key_real_1',
      editorRoomId: 'room-real-1',
      sheetName: 'Sheet1',
      cellRef: 'D4',
      value: 'Gen2Applied',
      ts: Date.now(),
    });
    await waitFor(() => {
      expect(activeWs.sent.filter((f) => f.opId === 'op_valid_gen2')).toHaveLength(1);
    });
    expect(setValueCalls2).toEqual([{ sheet: 'Sheet1', cell: 'D4', value: 'Gen2Applied' }]);
    expect(activeWs.sent.find((f) => f.opId === 'op_valid_gen2')).toMatchObject({
      editorGeneration: 2,
      applied: true,
    });

    // Server emits matching CLOUD_DOC_UPDATED from ONLYOFFICE forcesave (same editorSessionKey) -> zero reload!
    mockFetchCloudDocState.mockResolvedValue({ docVersion: 1, saveSeq: 1, contentSha256: 'sha-after-gen2' });
    activeWs.dispatchServerFrame({
      type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_UPDATED,
      docId: 'cdoc_real_1',
      docVersion: 1,
      saveSeq: 1,
      contentSha256: 'sha-after-gen2',
      originEditorSessionKey: 'doc_key_real_1',
      updatedAt: Date.now(),
    });
    await new Promise((r) => setTimeout(r, 80));
    expect((window as unknown as { DocsAPI: { DocEditor: ReturnType<typeof vi.fn> } }).DocsAPI.DocEditor).toHaveBeenCalledTimes(2);
  });

  function mountPluginOnIframe(
    iframe: HTMLIFrameElement,
    docKey: string,
    writesOut: Array<{ sheet: string; cell: string; value: unknown }>,
  ) {
    const pluginMsgs: Array<(ev: MessageEvent) => void> = [];
    const fakeTopWin = {
      postMessage: (payload: unknown) => {
        window.dispatchEvent(new MessageEvent('message', { origin: window.location.origin, source: pluginWin, data: payload }));
      },
    };
    const pluginWin = {
      postMessage: (msg: unknown) => {
        for (const fn of pluginMsgs) {
          fn(new MessageEvent('message', { origin: window.location.origin, source: fakeTopWin as unknown as Window, data: msg }));
        }
      },
    } as unknown as Window;
    Object.defineProperty(iframe, 'contentWindow', { value: pluginWin, configurable: true });
    const asc = {
      scope: {} as Record<string, unknown>,
      plugin: {
        init: null as null | (() => void),
        button: null as null | (() => void),
        callCommand: (fn: () => unknown, _r: boolean, _nc: boolean, cb: (res: unknown) => void) => {
          const out = vm.runInNewContext(`(${fn.toString()})()`, {
            Asc: asc,
            Api: {
              GetSheet: (name: string) => ({
                GetRange: (cell: string) => ({
                  SetValue: (value: unknown) => {
                    writesOut.push({ sheet: name, cell, value });
                  },
                }),
              }),
            },
          });
          cb(out);
        },
      },
    };
    vm.runInNewContext(ONLYOFFICE_LIVE_PLUGIN_SCRIPT, {
      window: {
        top: fakeTopWin,
        location: { search: `?docKey=${encodeURIComponent(docKey)}` },
        addEventListener: (_type: string, fn: (ev: MessageEvent) => void) => {
          pluginMsgs.push(fn);
        },
        Asc: asc,
      },
      document: { querySelector: () => ({ getAttribute: () => window.location.origin }) },
      URLSearchParams,
    });
    asc.plugin.init?.();
  }

  it('rejects delayed Room A L2 frame after full unmount + remount of Room B on shared WS, and routes concurrent listeners by roomId', async () => {

    const docId = 'cdoc_reopen_shared_ws';
    const docKey = 'shared_reopen_key_1';
    const makeCfg = (roomId: string, token: string) => ({
      enabled: true,
      engine: 'onlyoffice',
      role: 'editor',
      allowDownload: true,
      mode: 'edit',
      fileType: 'xlsx',
      documentType: 'cell',
      scriptUrl: `${window.location.origin}/onlyoffice/web-apps/apps/api/documents/api.js`,
      fileUrl: `${window.location.origin}/api/cloud-docs/onlyoffice/file/tok`,
      editorSessionKey: docKey,
      editorSessionToken: token,
      editorRoomId: roomId,
      config: {
        documentType: 'cell',
        document: { key: docKey, fileType: 'xlsx', title: 'Reopen.xlsx' },
        editorConfig: { mode: 'edit' },
      },
    });
    mockFetchCloudDocState.mockResolvedValue({ docVersion: 1, saveSeq: 0, contentSha256: 'sha-init' });

    // Keep shared WS open across preview unmount/remount just like the main app shell
    const releaseKeepalive = globalTaskModeStore.acquire();
    try {
      // 1) Mount Room A (counter -> generation=1)
      mockFetchCloudDocOnlyOfficeConfig.mockResolvedValueOnce(makeCfg('room-reopen-A', 'tok-room-A'));
      const writesA: Array<{ sheet: string; cell: string; value: unknown }> = [];
      const viewA = render(
        <OfficePreview
          cloudDocId={docId}
          mimeType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          path="Reopen.xlsx"
        />,
      );
      await waitFor(() => expect(viewA.container.querySelector('iframe')).toBeTruthy());
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      const sharedWs = FakeWebSocket.instances[0]!;
      mountPluginOnIframe(viewA.container.querySelector('iframe')!, docKey, writesA);

      // Completely unmount Room A while sharedWs stays OPEN
      viewA.unmount();

      // 2) Mount Room B on the EXACT SAME docId + docKey -> store allocates monotonic generation=2 (never colliding at 1)!
      mockFetchCloudDocOnlyOfficeConfig.mockResolvedValueOnce(makeCfg('room-reopen-B', 'tok-room-B'));
      const writesB: Array<{ sheet: string; cell: string; value: unknown }> = [];
      const viewB = render(
        <OfficePreview
          cloudDocId={docId}
          mimeType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          path="Reopen.xlsx"
        />,
      );
      await waitFor(() => expect(viewB.container.querySelector('iframe')).toBeTruthy());
      await waitFor(() => {
        const subB = sharedWs.sent.filter(
          (f) => f.type === GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE && f.editorSessionToken === 'tok-room-B' && f.editorGeneration === 2,
        );
        expect(subB.length).toBeGreaterThanOrEqual(1);
      });
      mountPluginOnIframe(viewB.container.querySelector('iframe')!, docKey, writesB);
      expect(FakeWebSocket.instances).toHaveLength(1);

      // Deliver delayed Room A frame (same docId, same key, old generation=1 AND spoofed generation=2 for room-reopen-A) over sharedWs -> MUST be rejected with ZERO writes!
      sharedWs.dispatchServerFrame({
        type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_OP,
        docId,
        opId: 'op_delayed_room_A',
        editorGeneration: 1,
        editorSessionKey: docKey,
        editorRoomId: 'room-reopen-A',
        sheetName: 'Sheet1',
        cellRef: 'A1',
        value: 'StaleFromA',
        ts: Date.now(),
      });
      sharedWs.dispatchServerFrame({
        type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_OP,
        docId,
        opId: 'op_spoof_gen2_room_A',
        editorGeneration: 2,
        editorSessionKey: docKey,
        editorRoomId: 'room-reopen-A',
        sheetName: 'Sheet1',
        cellRef: 'A2',
        value: 'WrongRoomAtGen2',
        ts: Date.now(),
      });
      // Deliver frame missing editorRoomId -> MUST ALSO fail closed with ZERO writes!
      sharedWs.dispatchServerFrame({
        type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_OP,
        docId,
        opId: 'op_missing_room_id',
        editorGeneration: 2,
        editorSessionKey: docKey,
        sheetName: 'Sheet1',
        cellRef: 'A1',
        value: 'MissingRoom',
        ts: Date.now(),
      });
      await waitFor(() => {
        expect(sharedWs.sent.filter((f) => f.opId === 'op_delayed_room_A')).toHaveLength(1);
        expect(sharedWs.sent.filter((f) => f.opId === 'op_spoof_gen2_room_A')).toHaveLength(1);
        expect(sharedWs.sent.filter((f) => f.opId === 'op_missing_room_id')).toHaveLength(1);
      });
      expect(writesA).toHaveLength(0);
      expect(writesB).toHaveLength(0);
      expect(sharedWs.sent.find((f) => f.opId === 'op_delayed_room_A')).toMatchObject({
        applied: false,
        reason: 'rejected_before_apply',
      });
      expect(sharedWs.sent.find((f) => f.opId === 'op_spoof_gen2_room_A')).toMatchObject({
        applied: false,
        reason: 'rejected_before_apply',
      });
      expect(sharedWs.sent.find((f) => f.opId === 'op_missing_room_id')).toMatchObject({
        applied: false,
        reason: 'rejected_before_apply',
      });

      // 3) Mount a second simultaneous preview listener Room C alongside Room B on the same store & sharedWs (gets generation=3)
      mockFetchCloudDocOnlyOfficeConfig.mockResolvedValueOnce(makeCfg('room-reopen-C', 'tok-room-C'));
      const writesC: Array<{ sheet: string; cell: string; value: unknown }> = [];
      const viewC = render(
        <OfficePreview
          cloudDocId={docId}
          mimeType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          path="Reopen.xlsx"
        />,
      );
      await waitFor(() => expect(viewC.container.querySelector('iframe')).toBeTruthy());
      await waitFor(() => {
        const subC = sharedWs.sent.filter(
          (f) => f.type === GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE && f.editorSessionToken === 'tok-room-C' && f.editorGeneration === 3,
        );
        expect(subC.length).toBeGreaterThanOrEqual(1);
      });
      mountPluginOnIframe(viewC.container.querySelector('iframe')!, docKey, writesC);

      // Op targeting Room B (gen=2) reaches ONLY Room B (writesC stays 0)
      sharedWs.dispatchServerFrame({
        type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_OP,
        docId,
        opId: 'op_target_room_B',
        editorGeneration: 2,
        editorSessionKey: docKey,
        editorRoomId: 'room-reopen-B',
        sheetName: 'Sheet1',
        cellRef: 'E5',
        value: 'OnlyRoomB',
        ts: Date.now(),
      });
      await waitFor(() => {
        expect(sharedWs.sent.filter((f) => f.opId === 'op_target_room_B')).toHaveLength(1);
      });
      expect(writesB).toEqual([{ sheet: 'Sheet1', cell: 'E5', value: 'OnlyRoomB' }]);
      expect(writesC).toHaveLength(0);
      expect(sharedWs.sent.find((f) => f.opId === 'op_target_room_B')).toMatchObject({
        editorGeneration: 2,
        applied: true,
      });

      // Op targeting Room C (gen=3) reaches ONLY Room C (writesB stays 1)
      sharedWs.dispatchServerFrame({
        type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_OP,
        docId,
        opId: 'op_target_room_C',
        editorGeneration: 3,
        editorSessionKey: docKey,
        editorRoomId: 'room-reopen-C',
        sheetName: 'Sheet1',
        cellRef: 'F6',
        value: 'OnlyRoomC',
        ts: Date.now(),
      });
      await waitFor(() => {
        expect(sharedWs.sent.filter((f) => f.opId === 'op_target_room_C')).toHaveLength(1);
      });
      expect(writesC).toEqual([{ sheet: 'Sheet1', cell: 'F6', value: 'OnlyRoomC' }]);
      expect(writesB).toHaveLength(1);
      viewC.unmount();
      viewB.unmount();
    } finally {
      releaseKeepalive();
    }
  });

  it('distinguishes multiple mounts within the SAME roomId + documentKey, re-binds remaining mount on close, and rejects delayed closed-mount ops on shared WS', async () => {
    const docId = 'cdoc_same_room_multimount';
    const docKey = 'same_room_key_1';
    const sameRoomId = 'room-collaborative-1';
    const makeCfg = (token: string) => ({
      enabled: true,
      engine: 'onlyoffice',
      role: 'editor',
      allowDownload: true,
      mode: 'edit',
      fileType: 'xlsx',
      documentType: 'cell',
      scriptUrl: `${window.location.origin}/onlyoffice/web-apps/apps/api/documents/api.js`,
      fileUrl: `${window.location.origin}/api/cloud-docs/onlyoffice/file/tok`,
      editorSessionKey: docKey,
      editorSessionToken: token,
      editorRoomId: sameRoomId,
      config: {
        documentType: 'cell',
        document: { key: docKey, fileType: 'xlsx', title: 'SameRoom.xlsx' },
        editorConfig: { mode: 'edit' },
      },
    });
    mockFetchCloudDocState.mockResolvedValue({ docVersion: 1, saveSeq: 0, contentSha256: 'sha-init' });

    const releaseKeepalive = globalTaskModeStore.acquire();
    try {
      // 1) Mount A inside sameRoomId -> generation=1
      mockFetchCloudDocOnlyOfficeConfig.mockResolvedValueOnce(makeCfg('tok-same-room-A'));
      const writesA: Array<{ sheet: string; cell: string; value: unknown }> = [];
      const viewA = render(
        <OfficePreview
          cloudDocId={docId}
          mimeType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          path="SameRoom.xlsx"
        />,
      );
      await waitFor(() => expect(viewA.container.querySelector('iframe')).toBeTruthy());
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      const sharedWs = FakeWebSocket.instances[0]!;
      await waitFor(() => {
        const subA = sharedWs.sent.filter(
          (f) => f.type === GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE && f.editorSessionToken === 'tok-same-room-A' && f.editorGeneration === 1,
        );
        expect(subA.length).toBeGreaterThanOrEqual(1);
      });
      mountPluginOnIframe(viewA.container.querySelector('iframe')!, docKey, writesA);

      // 2) Mount B inside the EXACT SAME roomId + docKey -> store allocates generation=2
      mockFetchCloudDocOnlyOfficeConfig.mockResolvedValueOnce(makeCfg('tok-same-room-B'));
      const writesB: Array<{ sheet: string; cell: string; value: unknown }> = [];
      const viewB = render(
        <OfficePreview
          cloudDocId={docId}
          mimeType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          path="SameRoom.xlsx"
        />,
      );
      await waitFor(() => expect(viewB.container.querySelector('iframe')).toBeTruthy());
      await waitFor(() => {
        const subB = sharedWs.sent.filter(
          (f) => f.type === GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE && f.editorSessionToken === 'tok-same-room-B' && f.editorGeneration === 2,
        );
        expect(subB.length).toBeGreaterThanOrEqual(1);
      });
      mountPluginOnIframe(viewB.container.querySelector('iframe')!, docKey, writesB);

      // Op targeting B (sameRoomId, gen=2) executes ONLY on B (writesA stays 0!)
      sharedWs.dispatchServerFrame({
        type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_OP,
        docId,
        opId: 'op_same_room_target_B',
        editorGeneration: 2,
        editorSessionKey: docKey,
        editorRoomId: sameRoomId,
        sheetName: 'Sheet1',
        cellRef: 'G7',
        value: 'OnlyMountB',
        ts: Date.now(),
      });
      await waitFor(() => {
        expect(sharedWs.sent.filter((f) => f.opId === 'op_same_room_target_B')).toHaveLength(1);
      });
      expect(writesB).toEqual([{ sheet: 'Sheet1', cell: 'G7', value: 'OnlyMountB' }]);
      expect(writesA).toHaveLength(0);

      // 3) Unmount B while A stays mounted -> store MUST immediately re-send DOC_SUBSCRIBE for surviving A (gen=1, tok-same-room-A)!
      const subCountBeforeUnmountB = sharedWs.sent.length;
      viewB.unmount();
      await waitFor(() => {
        const rebindA = sharedWs.sent.slice(subCountBeforeUnmountB).filter(
          (f) =>
            f.type === GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE
            && f.docId === docId
            && f.editorGeneration === 1
            && f.editorSessionToken === 'tok-same-room-A',
        );
        expect(rebindA.length).toBeGreaterThanOrEqual(1);
      });

      // Delayed frame targeting closed B (sameRoomId, gen=2) MUST NOT execute on remaining A!
      sharedWs.dispatchServerFrame({
        type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_OP,
        docId,
        opId: 'op_same_room_stale_B',
        editorGeneration: 2,
        editorSessionKey: docKey,
        editorRoomId: sameRoomId,
        sheetName: 'Sheet1',
        cellRef: 'G8',
        value: 'StaleB',
        ts: Date.now(),
      });
      await waitFor(() => {
        expect(sharedWs.sent.filter((f) => f.opId === 'op_same_room_stale_B')).toHaveLength(1);
      });
      expect(writesA).toHaveLength(0);
      expect(sharedWs.sent.find((f) => f.opId === 'op_same_room_stale_B')).toMatchObject({
        applied: false,
        reason: 'rejected_before_apply',
      });

      // Live op targeting remaining A (sameRoomId, gen=1) STILL executes cleanly on A!
      sharedWs.dispatchServerFrame({
        type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_OP,
        docId,
        opId: 'op_same_room_surviving_A',
        editorGeneration: 1,
        editorSessionKey: docKey,
        editorRoomId: sameRoomId,
        sheetName: 'Sheet1',
        cellRef: 'H8',
        value: 'SurvivingA',
        ts: Date.now(),
      });
      await waitFor(() => {
        expect(sharedWs.sent.filter((f) => f.opId === 'op_same_room_surviving_A')).toHaveLength(1);
      });
      expect(writesA).toEqual([{ sheet: 'Sheet1', cell: 'H8', value: 'SurvivingA' }]);
      expect(sharedWs.sent.find((f) => f.opId === 'op_same_room_surviving_A')).toMatchObject({
        editorGeneration: 1,
        applied: true,
      });

      // 4) Unmount A and remount fresh C in the SAME roomId & docKey -> C gets generation=3; delayed gen=1 op for A writes 0 times on C!
      viewA.unmount();
      mockFetchCloudDocOnlyOfficeConfig.mockResolvedValueOnce(makeCfg('tok-same-room-C'));
      const writesC: Array<{ sheet: string; cell: string; value: unknown }> = [];
      const viewC = render(
        <OfficePreview
          cloudDocId={docId}
          mimeType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          path="SameRoom.xlsx"
        />,
      );
      await waitFor(() => expect(viewC.container.querySelector('iframe')).toBeTruthy());
      await waitFor(() => {
        const subC = sharedWs.sent.filter(
          (f) => f.type === GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE && f.editorSessionToken === 'tok-same-room-C' && f.editorGeneration === 3,
        );
        expect(subC.length).toBeGreaterThanOrEqual(1);
      });
      mountPluginOnIframe(viewC.container.querySelector('iframe')!, docKey, writesC);

      sharedWs.dispatchServerFrame({
        type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_OP,
        docId,
        opId: 'op_same_room_delayed_A',
        editorGeneration: 1,
        editorSessionKey: docKey,
        editorRoomId: sameRoomId,
        sheetName: 'Sheet1',
        cellRef: 'H9',
        value: 'DelayedAOnC',
        ts: Date.now(),
      });
      await waitFor(() => {
        expect(sharedWs.sent.filter((f) => f.opId === 'op_same_room_delayed_A')).toHaveLength(1);
      });
      expect(writesC).toHaveLength(0);
      expect(sharedWs.sent.find((f) => f.opId === 'op_same_room_delayed_A')).toMatchObject({
        applied: false,
        reason: 'rejected_before_apply',
      });

      expect(FakeWebSocket.instances).toHaveLength(1);
      viewC.unmount();
    } finally {
      releaseKeepalive();
    }
  });
});
