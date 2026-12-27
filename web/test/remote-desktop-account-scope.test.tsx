/** @vitest-environment jsdom */
import { act, cleanup, render } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  REMOTE_DESKTOP_ACCESS_MODE,
  REMOTE_DESKTOP_CAPABILITY,
  REMOTE_DESKTOP_STATE,
} from '@shared/remote-desktop.js';
import {
  FILE_TRANSFER_DIRECTORY_CAPABILITY,
  FILE_TRANSFER_DIRECTORY_QUERY_CAPABILITY,
  FILE_TRANSFER_PATH_HANDLE_CAPABILITY,
} from '@shared/transport/file-transfer.js';

const {
  adapterInstances,
  createMachineFileHandleSpy,
  downloadAttachmentSpy,
  fetchRequests,
  selectPreviewDownloadDestinationSpy,
} = vi.hoisted(() => ({
  adapterInstances: [] as Array<{ serverId: string; options?: Record<string, unknown>; destroyCount: number }>,
  createMachineFileHandleSpy: vi.fn(),
  downloadAttachmentSpy: vi.fn(async () => undefined),
  fetchRequests: [] as Array<{ url: string; auth: string | null }>,
  selectPreviewDownloadDestinationSpy: vi.fn(async () => null),
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('../src/remote-desktop-client.js', () => ({
  REMOTE_DESKTOP_CLIENT_ERROR: { WEBRTC_UNAVAILABLE: 'webrtc_unavailable' },
  RemoteDesktopClient: class {
    constructor(readonly serverId: string, hooks: { onSnapshot(value: unknown): void }) {
      queueMicrotask(() => hooks.onSnapshot({
        state: REMOTE_DESKTOP_STATE.DIRECT,
        mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
        inputEpoch: 1,
        inputEnabled: true,
        route: 'direct',
        displays: [{ id: 'd1', label: 'Display 1', primary: true, available: true, width: 1920, height: 1080, dpiScale: 1, rotation: 0 }],
        selectedDisplayId: 'd1',
        layoutRevision: 1,
        stream: null,
      }));
    }
    current = () => ({
      state: REMOTE_DESKTOP_STATE.DIRECT,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      inputEnabled: true,
      displays: [],
      layoutRevision: 1,
      stream: null,
      durationMs: 0,
      reconnectCount: 0,
    });
    start = vi.fn(async () => undefined);
    stop = vi.fn();
    releaseAll = vi.fn();
    reconcileModifiers = vi.fn();
    noteMetaChordKey = vi.fn();
    releasePointerButtons = vi.fn();
    acknowledgePresentedFrame = vi.fn(() => true);
    setMode = vi.fn(() => true);
    selectDisplay = vi.fn(() => true);
    setDisplayMode = vi.fn(() => true);
    setDisplayScale = vi.fn(() => true);
    requestUnlock = vi.fn(() => true);
    setQualityPreference = vi.fn(() => true);
    setClipboardSync = vi.fn(() => true);
    setAudioEnabled = vi.fn(() => true);
    requestRemoteClipboard = vi.fn(async () => '');
  },
}));

vi.mock('../src/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api.js')>();
  return {
    ...actual,
    downloadAttachment: (...args: unknown[]) => downloadAttachmentSpy(...args),
  };
});

vi.mock('../src/api/machines.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api/machines.js')>();
  return {
    ...actual,
    createMachineFileHandle: (...args: Parameters<typeof actual.createMachineFileHandle>) => {
      createMachineFileHandleSpy(...args);
      return actual.createMachineFileHandle(...args);
    },
  };
});

vi.mock('../src/machine-directory-ws-adapter.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/machine-directory-ws-adapter.js')>();
  return {
    MachineDirectoryWsAdapter: class extends actual.MachineDirectoryWsAdapter {
      private readonly rec: { serverId: string; options?: Record<string, unknown>; destroyCount: number };
      constructor(serverId: string, options: { supportsQuery?: boolean; accountUserId?: string | null } = {}) {
        super(serverId, options);
        this.rec = { serverId, options: { ...options }, destroyCount: 0 };
        adapterInstances.push(this.rec);
      }
      override destroy(): void {
        this.rec.destroyCount += 1;
        super.destroy();
      }
    },
  };
});

vi.mock('../src/direct-file-transfer.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/direct-file-transfer.js')>();
  return {
    ...actual,
    selectPreviewDownloadDestination: (...args: unknown[]) => selectPreviewDownloadDestinationSpy(...args),
  };
});

vi.mock('../src/components/FileBrowser.js', () => ({
  FileBrowser: (props: {
    ws?: { fsListDir?: (path: string) => void } | null;
    onCurrentPathChange?(path: string): void;
    onSelectedPathChange?(path: string | null, isDirectory: boolean): void;
  }) => (
    <div>
      <button type="button" onClick={() => props.ws?.fsListDir?.('/remote/dir')}>trigger-ls</button>
      <button
        type="button"
        onClick={() => {
          props.onCurrentPathChange?.('/remote/dir');
          props.onSelectedPathChange?.('/remote/dir/file.txt', false);
        }}
      >select-file</button>
    </div>
  ),
}));

import * as api from '../src/api.js';
import { RemoteDesktopPanel } from '../src/components/RemoteDesktopPanel.js';

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('RemoteDesktopPanel multi-account target pinning and single-account arity', () => {
  afterEach(() => {
    cleanup();
    adapterInstances.length = 0;
    createMachineFileHandleSpy.mockClear();
    downloadAttachmentSpy.mockClear();
    selectPreviewDownloadDestinationSpy.mockReset().mockResolvedValue(null);
    fetchRequests.length = 0;
    api.clearCompanionAccountState();
    api.setSelectedServerAccountScope(null);
    vi.unstubAllGlobals();
  });

  it('preserves single-account arity when no multi-account context exists', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      fetchRequests.push({ url, auth: new Headers(init?.headers).get('Authorization') });
      return jsonResponse({ ok: true, attachment: { id: 'att-single' } });
    }));
    api.configure('https://app.example.com');
    api.configureExpectedUserId('user_home');

    const { getByRole } = render(
      <RemoteDesktopPanel
        machine={{
          serverId: 'srv-single',
          refName: 'single',
          displayName: 'Single Box',
          online: true,
          capabilities: [
            REMOTE_DESKTOP_CAPABILITY,
            FILE_TRANSFER_DIRECTORY_CAPABILITY,
            FILE_TRANSFER_DIRECTORY_QUERY_CAPABILITY,
            FILE_TRANSFER_PATH_HANDLE_CAPABILITY,
          ],
        }}
        onClose={vi.fn()}
      />,
    );

    expect(adapterInstances.at(-1)?.options).toEqual({ supportsQuery: true });
    act(() => { (getByRole('button', { name: 'remote_desktop.files' }) as HTMLButtonElement).click(); });
    act(() => { (getByRole('button', { name: 'select-file' }) as HTMLButtonElement).click(); });
    act(() => { (getByRole('button', { name: 'remote_desktop.fetch_to_local' }) as HTMLButtonElement).click(); });

    await vi.waitFor(() => expect(createMachineFileHandleSpy).toHaveBeenCalledTimes(1));
    expect(createMachineFileHandleSpy).toHaveBeenCalledWith(
      'srv-single',
      '/remote/dir/file.txt',
      expect.any(AbortSignal),
    );
    expect(fetchRequests[0]?.auth).toBeNull();
  });

  it('pins unannotated primary machine to primary null across companion scope switches without recreating adapter, and keeps companion pinned to user_b', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      fetchRequests.push({ url, auth: new Headers(init?.headers).get('Authorization') });
      if (url.includes('/machine-directories')) {
        return jsonResponse({ ok: true, resolvedPath: '/remote/dir', entries: [] });
      }
      return jsonResponse({ ok: true, attachment: { id: 'att-multi' } });
    }));
    api.configure('https://app.example.com');
    api.configureExpectedUserId('user_home');
    api.setCompanionTokenEntries([{ userId: 'user_b', token: 'tok_b', expiresAt: Date.now() + 60_000 }]);
    api.setCompanionControlledNodeOwners([['srv_overlap', 'user_b']]);
    api.setSelectedServerAccountScope({ serverId: 'srv_overlap', accountUserId: 'user_b' });

    const primaryMachine = {
      serverId: 'srv_overlap',
      refName: 'primary-box',
      displayName: 'Primary Box',
      online: true,
      capabilities: [
        REMOTE_DESKTOP_CAPABILITY,
        FILE_TRANSFER_DIRECTORY_CAPABILITY,
        FILE_TRANSFER_DIRECTORY_QUERY_CAPABILITY,
        FILE_TRANSFER_PATH_HANDLE_CAPABILITY,
      ],
    };

    const view = render(<RemoteDesktopPanel machine={primaryMachine} onClose={vi.fn()} />);
    expect(adapterInstances).toHaveLength(1);
    expect(adapterInstances[0]?.options).toEqual({ supportsQuery: true, accountUserId: null });

    act(() => { (view.getByRole('button', { name: 'remote_desktop.files' }) as HTMLButtonElement).click(); });
    act(() => { (view.getByRole('button', { name: 'trigger-ls' }) as HTMLButtonElement).click(); });
    act(() => { (view.getByRole('button', { name: 'select-file' }) as HTMLButtonElement).click(); });
    act(() => { (view.getByRole('button', { name: 'remote_desktop.fetch_to_local' }) as HTMLButtonElement).click(); });
    await vi.waitFor(() => expect(fetchRequests.length).toBeGreaterThanOrEqual(2));

    // Toggle global scope to primary null and back to invalidated companion user_b while rerendering primary panel.
    api.setSelectedServerAccountScope({ serverId: 'srv_overlap', accountUserId: null });
    view.rerender(<RemoteDesktopPanel machine={{ ...primaryMachine }} onClose={vi.fn()} />);
    api.setSelectedServerAccountScope({ serverId: 'srv_overlap', accountUserId: 'user_b' });
    api.clearCompanionAccountState('user_b');
    view.rerender(<RemoteDesktopPanel machine={{ ...primaryMachine }} onClose={vi.fn()} />);

    // Adapter lifecycle remained pinned (not destroyed/recreated on global scope changes).
    expect(adapterInstances).toHaveLength(1);
    expect(adapterInstances[0]?.destroyCount).toBe(0);

    act(() => { (view.getByRole('button', { name: 'remote_desktop.fetch_to_local' }) as HTMLButtonElement).click(); });
    await vi.waitFor(() => expect(createMachineFileHandleSpy).toHaveBeenCalledTimes(2));
    expect(createMachineFileHandleSpy).toHaveBeenNthCalledWith(
      1,
      'srv_overlap',
      '/remote/dir/file.txt',
      expect.any(AbortSignal),
      { accountUserId: null },
    );
    expect(createMachineFileHandleSpy).toHaveBeenNthCalledWith(
      2,
      'srv_overlap',
      '/remote/dir/file.txt',
      expect.any(AbortSignal),
      { accountUserId: null },
    );
    expect(fetchRequests.every((r) => r.auth === null)).toBe(true);

    // Companion machine stays pinned to user_b even when global _activeServerScope is primary null.
    fetchRequests.length = 0;
    createMachineFileHandleSpy.mockClear();
    api.setCompanionTokenEntries([{ userId: 'user_b', token: 'tok_b', expiresAt: Date.now() + 60_000 }]);
    api.setSelectedServerAccountScope({ serverId: 'srv_overlap', accountUserId: null });
    const companionWs = {
      targetsServer: (id: string) => id === 'srv_overlap',
      getExternalRelayOrigin: () => null,
      getAccountUserId: () => 'user_b',
      getExplicitAccountUserId: () => 'user_b',
    };
    view.rerender(
      <RemoteDesktopPanel
        machine={{ ...primaryMachine, accountUserId: 'user_b' }}
        ws={companionWs as never}
        onClose={vi.fn()}
      />,
    );
    expect(adapterInstances.at(-1)?.options).toEqual({ supportsQuery: true, accountUserId: 'user_b' });
    act(() => { (view.getByRole('button', { name: 'trigger-ls' }) as HTMLButtonElement).click(); });
    act(() => { (view.getByRole('button', { name: 'remote_desktop.fetch_to_local' }) as HTMLButtonElement).click(); });
    await vi.waitFor(() => expect(fetchRequests.length).toBeGreaterThanOrEqual(2));
    expect(createMachineFileHandleSpy).toHaveBeenCalledWith(
      'srv_overlap',
      '/remote/dir/file.txt',
      expect.any(AbortSignal),
      { accountUserId: 'user_b' },
    );
    expect(fetchRequests.every((r) => r.auth === 'Bearer tok_b')).toBe(true);
    // Without a matching companion ws, fetch fails closed and never falls back to primary downloadAttachment.
    downloadAttachmentSpy.mockClear();
    createMachineFileHandleSpy.mockClear();
    view.rerender(
      <RemoteDesktopPanel
        machine={{ ...primaryMachine, accountUserId: 'user_b' }}
        ws={null}
        onClose={vi.fn()}
      />,
    );
    act(() => { (view.getByRole('button', { name: 'remote_desktop.fetch_to_local' }) as HTMLButtonElement).click(); });
    await Promise.resolve();
    expect(createMachineFileHandleSpy).not.toHaveBeenCalled();
    expect(downloadAttachmentSpy).not.toHaveBeenCalled();
  });

  it('retains adapter instance across companion login/logout rerenders and keeps initiation-time account scope for deferred file-handle creation', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      fetchRequests.push({ url, auth: new Headers(init?.headers).get('Authorization') });
      if (url.includes('/machine-directories')) {
        return jsonResponse({ ok: true, resolvedPath: '/remote/dir', entries: [] });
      }
      return jsonResponse({ ok: true, attachment: { id: 'att-deferred' } });
    }));
    api.configure('https://app.example.com');
    api.configureExpectedUserId('user_home');

    const primaryMachine = {
      serverId: 'srv_overlap',
      refName: 'primary-box',
      displayName: 'Primary Box',
      online: true,
      capabilities: [
        REMOTE_DESKTOP_CAPABILITY,
        FILE_TRANSFER_DIRECTORY_CAPABILITY,
        FILE_TRANSFER_DIRECTORY_QUERY_CAPABILITY,
        FILE_TRANSFER_PATH_HANDLE_CAPABILITY,
      ],
    };

    // Start in single-account mode -> adapter created without accountUserId.
    const view = render(<RemoteDesktopPanel machine={primaryMachine} onClose={vi.fn()} />);
    expect(adapterInstances).toHaveLength(1);
    expect(adapterInstances[0]?.options).toEqual({ supportsQuery: true });

    // Companion joins and active UI scope switches to user_b -> rerendering primary keeps adapter alive without recreate churn,
    // and deferred fsListDir resolves via explicit primary null.
    api.setCompanionTokenEntries([{ userId: 'user_b', token: 'tok_b', expiresAt: Date.now() + 60_000 }]);
    api.setSelectedServerAccountScope({ serverId: 'srv_overlap', accountUserId: 'user_b' });
    view.rerender(<RemoteDesktopPanel machine={{ ...primaryMachine, accountBadge: 'Primary' }} onClose={vi.fn()} />);
    expect(adapterInstances).toHaveLength(1);
    expect(adapterInstances[0]?.destroyCount).toBe(0);

    act(() => { (view.getByRole('button', { name: 'remote_desktop.files' }) as HTMLButtonElement).click(); });
    act(() => { (view.getByRole('button', { name: 'trigger-ls' }) as HTMLButtonElement).click(); });
    await vi.waitFor(() => expect(fetchRequests.length).toBeGreaterThanOrEqual(1));
    expect(fetchRequests[0]?.auth).toBeNull();

    // Deferred file fetch after awaiting destination picker keeps initiation-time companion scope even if scope toggles while waiting.
    let resolveDest!: (val: null) => void;
    selectPreviewDownloadDestinationSpy.mockImplementationOnce(() => new Promise<null>((r) => { resolveDest = r; }));
    const ws = { targetsServer: () => true } as any;
    view.rerender(<RemoteDesktopPanel machine={{ ...primaryMachine, accountUserId: 'user_b' }} ws={ws} onClose={vi.fn()} />);
    act(() => { (view.getByRole('button', { name: 'select-file' }) as HTMLButtonElement).click(); });
    act(() => { (view.getByRole('button', { name: 'remote_desktop.fetch_to_local' }) as HTMLButtonElement).click(); });
    await vi.waitFor(() => expect(selectPreviewDownloadDestinationSpy).toHaveBeenCalledTimes(1));

    api.setSelectedServerAccountScope({ serverId: 'srv_overlap', accountUserId: null });
    resolveDest(null);
    await vi.waitFor(() => expect(createMachineFileHandleSpy).toHaveBeenCalledTimes(1));
    expect(createMachineFileHandleSpy).toHaveBeenCalledWith(
      'srv_overlap',
      '/remote/dir/file.txt',
      expect.any(AbortSignal),
      { accountUserId: 'user_b' },
    );
  });

  it('pins single-account primary fetch to explicit primary null if multi-account routing activates before destination picker resolves', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      fetchRequests.push({ url, auth: new Headers(init?.headers).get('Authorization') });
      return jsonResponse({ ok: true, attachment: { id: 'att-midflight-multi' } });
    }));
    api.configure('https://app.example.com');
    api.configureExpectedUserId('user_home');

    const primaryMachine = {
      serverId: 'srv_overlap',
      refName: 'primary-box',
      displayName: 'Primary Box',
      online: true,
      capabilities: [
        REMOTE_DESKTOP_CAPABILITY,
        FILE_TRANSFER_DIRECTORY_CAPABILITY,
        FILE_TRANSFER_DIRECTORY_QUERY_CAPABILITY,
        FILE_TRANSFER_PATH_HANDLE_CAPABILITY,
      ],
    };

    let resolveDest!: (val: null) => void;
    selectPreviewDownloadDestinationSpy.mockImplementationOnce(() => new Promise<null>((r) => { resolveDest = r; }));
    const ws = { targetsServer: () => true } as any;
    const view = render(<RemoteDesktopPanel machine={primaryMachine} ws={ws} onClose={vi.fn()} />);

    // Start in unambiguous single-account context (resolved scope at start is undefined).
    expect(api.hasMultiAccountRoutingContext()).toBe(false);
    act(() => { (view.getByRole('button', { name: 'remote_desktop.files' }) as HTMLButtonElement).click(); });
    act(() => { (view.getByRole('button', { name: 'select-file' }) as HTMLButtonElement).click(); });
    act(() => { (view.getByRole('button', { name: 'remote_desktop.fetch_to_local' }) as HTMLButtonElement).click(); });
    await vi.waitFor(() => expect(selectPreviewDownloadDestinationSpy).toHaveBeenCalledTimes(1));

    // Before the picker resolves, companion routing activates for the overlapping serverId and the panel rerenders as companion.
    api.setCompanionTokenEntries([{ userId: 'user_b', token: 'tok_b', expiresAt: Date.now() + 60_000 }]);
    api.setCompanionControlledNodeOwners([['srv_overlap', 'user_b']]);
    api.setSelectedServerAccountScope({ serverId: 'srv_overlap', accountUserId: 'user_b' });
    view.rerender(<RemoteDesktopPanel machine={{ ...primaryMachine, accountUserId: 'user_b' }} ws={ws} onClose={vi.fn()} />);

    resolveDest(null);
    await vi.waitFor(() => expect(createMachineFileHandleSpy).toHaveBeenCalledTimes(1));
    expect(createMachineFileHandleSpy).toHaveBeenCalledWith(
      'srv_overlap',
      '/remote/dir/file.txt',
      expect.any(AbortSignal),
      { accountUserId: null },
    );
    const handleReqs = fetchRequests.filter((r) => r.url.includes('/machine-file-handle'));
    expect(handleReqs).toHaveLength(1);
    expect(handleReqs[0]?.auth).toBeNull();
    expect(fetchRequests.every((r) => r.auth === null)).toBe(true);
  });
});
