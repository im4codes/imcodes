/**
 * @vitest-environment jsdom
 */
import { cleanup, render, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GLOBAL_TASK_MODE_MSG, GLOBAL_TASK_TICKET_PATH } from '../../shared/global-task-mode.js';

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

describe('CE-3 Web: GlobalTaskModeStore + OfficePreview per-docId access_changed isolation & downgrade', () => {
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

    (window as unknown as { DocsAPI?: unknown }).DocsAPI = {
      DocEditor: vi.fn(() => ({ destroyEditor: vi.fn() })),
    };

    globalTaskModeStore.clearSessionState();
  });

  afterEach(() => {
    cleanup();
    globalTaskModeStore.clearSessionState();
    (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket = origWs;
    delete (window as unknown as { DocsAPI?: unknown }).DocsAPI;
  });

  it('routes CLOUD_DOC_ACCESS_CHANGED strictly by docId and reloads downgraded editor smoothly to view mode without authDeniedError', async () => {
    let docBModeOnServer: 'edit' | 'view' = 'edit';
    mockFetchCloudDocOnlyOfficeConfig.mockImplementation(async (docId: string, opts?: { mode?: string }) => {
      const isEditor = docId === 'doc_a' || docBModeOnServer === 'edit';
      const effectiveMode = !isEditor ? 'view' : (opts?.mode ?? 'edit');
      return {
        enabled: true,
        engine: 'onlyoffice',
        mode: effectiveMode,
        role: isEditor ? 'editor' : 'viewer',
        allowDownload: true,
        canManageShare: false,
        documentServerUrl: 'https://oo.example.com',
        editorSessionKey: `${docId}-sess-${effectiveMode}`,
        editorSessionToken: 'tok-1',
        editorRoomId: effectiveMode === 'edit' ? `${docId}-room` : undefined,
        config: {
          documentType: 'cell',
          document: { title: `${docId}.xlsx`, url: `https://files.example.com/${docId}`, key: `${docId}-k`, fileType: 'xlsx' },
          editorConfig: { mode: effectiveMode },
          token: 'jwt-1',
        },
      };
    });
    mockFetchCloudDocState.mockImplementation(async (docId: string) => ({
      docId,
      docVersion: 1,
      saveSeq: 0,
      contentSha256: `sha-${docId}`,
    }));

    const view = render(
      <div>
        <div data-testid="wrap-a">
          <OfficePreview
            cloudDocId="doc_a"
            srcUrl=""
            path="DocA.xlsx"
            mimeType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            initialMode="edit"
          />
        </div>
        <div data-testid="wrap-b">
          <OfficePreview
            cloudDocId="doc_b"
            srcUrl=""
            path="DocB.xlsx"
            mimeType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            initialMode="edit"
          />
        </div>
      </div>,
    );

    await waitFor(() => {
      expect(FakeWebSocket.instances.length).toBe(1);
      const ws = FakeWebSocket.instances[0]!;
      const docSubs = ws.sent.filter((m) => m.type === GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE);
      expect(docSubs.some((m) => m.docId === 'doc_a')).toBe(true);
      expect(docSubs.some((m) => m.docId === 'doc_b')).toBe(true);
    });

    const ws = FakeWebSocket.instances[0]!;
    ws.dispatchServerFrame({ type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE_ACK, docId: 'doc_a', docVersion: 1, saveSeq: 0 });
    ws.dispatchServerFrame({ type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE_ACK, docId: 'doc_b', docVersion: 1, saveSeq: 0 });

    // 1. Role downgrade ONLY on doc_b -> doc_b reloads in 'view' mode cleanly (no authDeniedError!), doc_a stays unaffected
    docBModeOnServer = 'view';
    const docBCallsBefore = mockFetchCloudDocOnlyOfficeConfig.mock.calls.filter(([id]) => id === 'doc_b').length;
    ws.dispatchServerFrame({
      type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_ACCESS_CHANGED,
      docId: 'doc_b',
      allowed: true,
      role: 'viewer',
      reason: 'role_downgraded',
    });

    await waitFor(() => {
      const docBCallsAfter = mockFetchCloudDocOnlyOfficeConfig.mock.calls.filter(([id]) => id === 'doc_b');
      expect(docBCallsAfter.length).toBeGreaterThan(docBCallsBefore);
      expect(docBCallsAfter.at(-1)?.[1]).toEqual(expect.objectContaining({ mode: 'view' }));
      expect(ws.sent.some((m) => m.type === GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE && m.docId === 'doc_b' && m.mode === 'view')).toBe(true);
    });
    expect(view.container.querySelector('[data-testid="wrap-b"]')?.textContent).not.toContain('share_revoked');
    expect(view.container.querySelector('[data-testid="wrap-a"] [data-testid="onlyoffice-mode-edit"]')).not.toBeNull();
    expect(view.container.querySelector('[data-testid="wrap-b"] [data-testid="onlyoffice-mode-edit"]')).toBeNull();

    // 2. Revoke ONLY doc_b -> doc_b renders authDeniedError, doc_a stays completely healthy!
    ws.dispatchServerFrame({
      type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_ACCESS_CHANGED,
      docId: 'doc_b',
      allowed: false,
      reason: 'share_revoked',
    });

    await waitFor(() => {
      expect(view.container.querySelector('[data-testid="wrap-b"]')?.textContent).toContain('share_revoked');
    });
    expect(view.container.querySelector('[data-testid="wrap-a"]')?.textContent).not.toContain('share_revoked');
    expect(view.container.querySelector('[data-testid="wrap-a"] [data-testid="onlyoffice-mode-edit"]')).not.toBeNull();
  });
});
