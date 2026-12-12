/**
 * @vitest-environment jsdom
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MachineListItem } from '../src/api/machines.js';
import type { UseQuickDataResult } from '../src/components/QuickInputPanel.js';

const listControllableMachines = vi.fn<() => Promise<MachineListItem[]>>();
const execCommandMock = vi.fn(() => true);
Object.defineProperty(document, 'execCommand', { value: execCommandMock, configurable: true, writable: true });

vi.mock('../src/api/machines.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api/machines.js')>();
  return {
    ...actual,
    listControllableMachines: () => listControllableMachines(),
  };
});

import { __resetMachinesForTests, reloadMachines, useMachines } from '../src/hooks/useMachines.js';
import { SessionControls } from '../src/components/SessionControls.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));

function deferredMachines() {
  let resolve!: (machines: MachineListItem[]) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<MachineListItem[]>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const cachedMachine: MachineListItem = {
  serverId: 'srv-cache', nodeId: '1000000001', refName: 'cached', displayName: 'Cached Box',
  os: 'linux', online: false, execEnabled: true,
};
const refreshedMachine: MachineListItem = { ...cachedMachine, online: true };
const newMachine: MachineListItem = {
  serverId: 'srv-new', nodeId: '1000000002', refName: 'fresh', displayName: 'Fresh Box',
  os: 'linux', online: true, execEnabled: true,
};

function renderComposer() {
  const quickData: UseQuickDataResult = {
    data: { history: [], sessionHistory: {}, commands: [], phrases: [] },
    loaded: true,
    recordHistory: vi.fn(), addCommand: vi.fn(), addPhrase: vi.fn(),
    removeCommand: vi.fn(), removePhrase: vi.fn(), removeHistory: vi.fn(),
    removeSessionHistory: vi.fn(), clearHistory: vi.fn(), clearSessionHistory: vi.fn(),
  };
  const { container } = render(
    <SessionControls
      ws={{ connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any}
      connected
      activeSession={{ name: 'deck_test_brain', project: 'test', role: 'brain', agentType: 'claude-code', state: 'idle', projectDir: '/work/test' } as any}
      serverId="srv-agent"
      quickData={quickData}
      sessions={[]}
      subSessions={[]}
    />,
  );
  const editor = container.querySelector('[role="textbox"]') as HTMLElement;
  function type(text: string) {
    editor.textContent = text;
    fireEvent.input(editor);
  }
  return {
    editor, type,
    picker: () => container.querySelector('.controls-machine-picker'),
    cachedRow: () => container.querySelector('[data-machine-node-id="1000000001"]'),
    freshRow: () => container.querySelector('[data-machine-node-id="1000000002"]'),
  };
}

function Probe() {
  const { machines, loaded, refetch } = useMachines();
  const state = !loaded ? 'loading' : machines[0]?.online ? 'online' : 'offline';
  return (
    <div>
      <span>{state}</span>
      <button type="button" onClick={() => { void refetch().catch(() => undefined); }}>refresh</button>
    </div>
  );
}

afterEach(() => {
  cleanup();
  __resetMachinesForTests();
  listControllableMachines.mockReset();
  localStorage.clear();
  sessionStorage.clear();
  vi.clearAllMocks();
});

describe('useMachines refetch integration', () => {
  it('reloads the real shared resource and publishes offline-to-online presence', async () => {
    listControllableMachines
      .mockResolvedValueOnce([{
        serverId: 'node-1', refName: 'node-1', displayName: 'Node 1', online: false, execEnabled: true,
      }])
      .mockResolvedValueOnce([{
        serverId: 'node-1', refName: 'node-1', displayName: 'Node 1', online: true, execEnabled: true,
      }]);

    render(<Probe />);
    await screen.findByText('offline');
    fireEvent.click(screen.getByRole('button', { name: 'refresh' }));
    await screen.findByText('online');

    expect(listControllableMachines).toHaveBeenCalledTimes(2);
  });

  it('renders the cached inline machine picker immediately and refreshes exactly once per opening', async () => {
    const refresh = deferredMachines();
    const reopen = deferredMachines();
    listControllableMachines
      .mockResolvedValueOnce([cachedMachine])
      .mockReturnValueOnce(refresh.promise)
      .mockReturnValueOnce(reopen.promise);
    render(<Probe />);
    await screen.findByText('offline');
    const composer = renderComposer();

    composer.type('^');
    expect(composer.cachedRow()?.getAttribute('data-machine-online')).toBe('false');
    expect(composer.freshRow()).toBeNull();
    await waitFor(() => expect(listControllableMachines).toHaveBeenCalledTimes(2));

    composer.type('^cache');
    expect(composer.cachedRow()).not.toBeNull();
    composer.type('^');
    expect(listControllableMachines).toHaveBeenCalledTimes(2);

    await act(async () => refresh.resolve([refreshedMachine, newMachine]));
    await waitFor(() => expect(composer.freshRow()?.textContent).toContain('Fresh Box'));
    expect(composer.cachedRow()?.getAttribute('data-machine-online')).toBe('true');
    expect(listControllableMachines).toHaveBeenCalledTimes(2);

    fireEvent.keyDown(composer.editor, { key: 'Escape' });
    expect(composer.picker()).toBeNull();
    composer.type('^');
    expect(composer.freshRow()).not.toBeNull();
    await waitFor(() => expect(listControllableMachines).toHaveBeenCalledTimes(3));
    await act(async () => reopen.resolve([refreshedMachine]));
    await waitFor(() => expect(composer.freshRow()).toBeNull());
    expect(composer.cachedRow()).not.toBeNull();
    expect(listControllableMachines).toHaveBeenCalledTimes(3);
  });

  it('coalesces a cold opening, keeps cache on failure, and does not reopen after late refresh', async () => {
    const cold = deferredMachines();
    const failure = deferredMachines();
    const late = deferredMachines();
    listControllableMachines
      .mockReturnValueOnce(cold.promise)
      .mockReturnValueOnce(failure.promise)
      .mockReturnValueOnce(late.promise);
    const composer = renderComposer();
    await waitFor(() => expect(listControllableMachines).toHaveBeenCalledTimes(1));
    composer.type('^');
    expect(composer.picker()).not.toBeNull();
    expect(composer.cachedRow()).toBeNull();
    await act(async () => Promise.resolve());
    expect(listControllableMachines).toHaveBeenCalledTimes(1);
    await act(async () => cold.resolve([cachedMachine]));
    await waitFor(() => expect(composer.cachedRow()).not.toBeNull());

    fireEvent.keyDown(composer.editor, { key: 'Escape' });
    expect(composer.picker()).toBeNull();
    composer.type('^');
    await waitFor(() => expect(listControllableMachines).toHaveBeenCalledTimes(2));
    // Wait for the shared reload to settle (including its in-flight cleanup).
    const failedReload = reloadMachines();
    await act(async () => {
      failure.reject(new Error('refresh failed'));
      await expect(failedReload).rejects.toThrow('refresh failed');
    });
    expect(composer.cachedRow()?.getAttribute('data-machine-online')).toBe('false');

    fireEvent.keyDown(composer.editor, { key: 'Escape' });
    expect(composer.picker()).toBeNull();
    composer.type('^');
    await waitFor(() => expect(listControllableMachines).toHaveBeenCalledTimes(3));
    // The cached row remains selectable while a refresh is pending.
    fireEvent.mouseDown(composer.cachedRow()!);
    expect(execCommandMock).toHaveBeenCalledWith('insertText', false, expect.stringContaining('^^(1000000001)-(Cached Box)'));
    expect(composer.picker()).toBeNull();
    await act(async () => late.resolve([refreshedMachine, newMachine]));
    expect(composer.picker()).toBeNull();
    expect(listControllableMachines).toHaveBeenCalledTimes(3);
  });

  it('returns a referentially stable empty array while the machine resource snapshot is null', () => {
    listControllableMachines.mockReturnValue(new Promise<MachineListItem[]>(() => {}));
    const observedRefs: MachineListItem[][] = [];

    function RefProbe({ tick: _tick }: { tick: number }) {
      const { machines, loaded } = useMachines();
      observedRefs.push(machines);
      return <span>{loaded ? 'loaded' : 'pending'}</span>;
    }

    const { rerender } = render(<RefProbe tick={0} />);
    rerender(<RefProbe tick={1} />);
    rerender(<RefProbe tick={2} />);

    expect(observedRefs.length).toBeGreaterThanOrEqual(3);
    expect(observedRefs[0]).toEqual([]);
    for (const ref of observedRefs) {
      expect(ref).toBe(observedRefs[0]);
    }
  });
});
