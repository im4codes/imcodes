/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { h } from 'preact';
import { useState } from 'preact/hooks';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { usePref, parseString, parseOptionalString, parseBooleanish, parseJsonValue, __resetPrefCacheForTests } from '../../src/hooks/usePref.js';
import { __resetSharedResourcesForTests } from '../../src/stores/shared-resource.js';
import { __triggerAuthScopedCleanupsForTests } from '../../src/stores/auth-scope.js';
import type { UserPrefChangedMeta } from '../../src/api.js';

const getUserPrefMock = vi.fn();
const saveUserPrefMock = vi.fn();
let prefListeners: Array<(key: string, value: unknown, meta: UserPrefChangedMeta) => void> = [];
const onUserPrefChangedMock = vi.fn((cb: (key: string, value: unknown, meta: UserPrefChangedMeta) => void) => {
  prefListeners.push(cb);
  return () => { prefListeners = prefListeners.filter((entry) => entry !== cb); };
});

vi.mock('../../src/api.js', () => ({
  getUserPref: (...args: unknown[]) => getUserPrefMock(...args),
  saveUserPref: (...args: unknown[]) => saveUserPrefMock(...args),
  onUserPrefChanged: (...args: unknown[]) => onUserPrefChangedMock(...args as [(key: string, value: unknown, meta: UserPrefChangedMeta) => void]),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function Probe({ prefKey, label = 'value', legacyKey }: { prefKey: string | null; label?: string; legacyKey?: string | readonly string[] }) {
  const pref = usePref<string>(prefKey, { parse: parseString, legacyKey });
  return (
    <div>
      <div data-testid={label}>{String(pref.value ?? '')}:{String(pref.loaded)}</div>
      <button data-testid={`${label}-save`} onClick={() => { void pref.save('saved').catch(() => undefined); }}>save</button>
      <button data-testid={`${label}-set`} onClick={() => pref.set('set-local')}>set</button>
      <button data-testid={`${label}-reload`} onClick={() => { void pref.reload().catch(() => undefined); }}>reload</button>
    </div>
  );
}

function NullableProbe({ prefKey, legacyKey }: { prefKey: string; legacyKey?: string }) {
  const pref = usePref<string | null>(prefKey, { parse: parseOptionalString, legacyKey });
  return (
    <div>
      <div data-testid="nullable">{pref.rawValue == null ? 'null' : String(pref.rawValue)}:{String(pref.loaded)}</div>
      <button data-testid="nullable-save-null" onClick={() => { void pref.save(null).catch(() => undefined); }}>save-null</button>
      <button data-testid="nullable-set-null" onClick={() => pref.set(null)}>set-null</button>
    </div>
  );
}

function JsonProbe({ prefKey, label = 'json' }: { prefKey: string; label?: string }) {
  const pref = usePref<{ enabled: boolean }>(prefKey, {
    parse: (raw) => parseJsonValue(raw, (value) => (
      value && typeof value === 'object' && typeof (value as { enabled?: unknown }).enabled === 'boolean'
        ? value as { enabled: boolean }
        : null
    )),
    serialize: (value) => JSON.stringify(value),
  });
  return (
    <div>
      <div data-testid={label}>{pref.value ? String(pref.value.enabled) : 'null'}:{String(pref.loaded)}</div>
      <button data-testid={`${label}-save`} onClick={() => { void pref.save({ enabled: false }).catch(() => undefined); }}>save-json</button>
    </div>
  );
}

function SwitchingProbe() {
  const [prefKey, setPrefKey] = useState<'a' | 'b'>('a');
  const pref = usePref<string>(prefKey, { parse: parseString });
  return (
    <div>
      <div data-testid="switching">{prefKey}:{String(pref.value ?? '')}</div>
      <button data-testid="switch-key" onClick={() => setPrefKey('b')}>switch</button>
    </div>
  );
}

function emitPrefChanged(key: string, value: unknown, source: UserPrefChangedMeta['source'] = 'local'): void {
  act(() => prefListeners[0]?.(key, value, { source }));
}

beforeEach(() => {
  getUserPrefMock.mockResolvedValue(null);
  saveUserPrefMock.mockResolvedValue(undefined);
  prefListeners = [];
});

afterEach(() => {
  cleanup();
  __resetPrefCacheForTests();
  __resetSharedResourcesForTests();
  vi.clearAllMocks();
});

describe('usePref', () => {
  it('shares one GET across consumers and supports event mutation without refetch', async () => {
    getUserPrefMock.mockResolvedValue('initial');
    render(<><Probe prefKey="k" label="a" /><Probe prefKey="k" label="b" /></>);
    await screen.findAllByText('initial:true');
    expect(getUserPrefMock).toHaveBeenCalledTimes(1);
    emitPrefChanged('k', 'event', 'broadcast');
    expect(screen.getByTestId('a').textContent).toBe('event:true');
    expect(getUserPrefMock).toHaveBeenCalledTimes(1);
    expect(onUserPrefChangedMock).toHaveBeenCalledTimes(1);
  });

  it('handles nullable keys without network IO', () => {
    render(<Probe prefKey={null} />);
    expect(screen.getByTestId('value').textContent).toBe(':false');
    expect(getUserPrefMock).not.toHaveBeenCalled();
  });

  it('saves optimistically and propagates failure without rollback', async () => {
    saveUserPrefMock.mockRejectedValueOnce(new Error('down'));
    render(<Probe prefKey="k" />);
    await screen.findByText(':true');
    await act(async () => { screen.getByTestId('value-save').click(); await Promise.resolve(); });
    expect(screen.getByTestId('value').textContent).toBe('saved:true');
    expect(saveUserPrefMock).toHaveBeenCalledWith('k', 'saved');
  });

  it('parses raw JSON per consumer and serializes typed saves', async () => {
    getUserPrefMock.mockResolvedValue(JSON.stringify({ enabled: true }));
    render(<JsonProbe prefKey="json-key" />);
    await screen.findByText('true:true');
    await act(async () => { screen.getByTestId('json-save').click(); await Promise.resolve(); });
    expect(screen.getByTestId('json').textContent).toBe('false:true');
    expect(saveUserPrefMock).toHaveBeenCalledWith('json-key', JSON.stringify({ enabled: false }));
  });

  it('isolates parser rejection to the rejecting consumer without clearing raw cache', async () => {
    getUserPrefMock.mockResolvedValue('not-json');
    render(<><Probe prefKey="shared" label="string" /><JsonProbe prefKey="shared" /></>);
    await screen.findByText('not-json:true');
    expect(screen.getByTestId('json').textContent).toBe('null:true');
    expect(getUserPrefMock).toHaveBeenCalledTimes(1);
  });

  it('resubscribes when a nullable/session-derived key changes later', async () => {
    getUserPrefMock.mockImplementation(async (key: string) => key === 'a' ? 'value-a' : 'value-b');
    render(<SwitchingProbe />);
    await screen.findByText('a:value-a');
    await act(async () => { screen.getByTestId('switch-key').click(); await Promise.resolve(); });
    await screen.findByText('b:value-b');
    expect(getUserPrefMock).toHaveBeenCalledWith('a', { strict: true });
    expect(getUserPrefMock).toHaveBeenCalledWith('b', { strict: true });
  });

  it('detaches the single dispatcher on reset so a later cache installs a fresh one', async () => {
    getUserPrefMock.mockResolvedValue('initial');
    const first = render(<Probe prefKey="k" />);
    await screen.findByText('initial:true');
    expect(onUserPrefChangedMock).toHaveBeenCalledTimes(1);
    first.unmount();
    __resetPrefCacheForTests();
    render(<Probe prefKey="k" />);
    await screen.findByText('initial:true');
    expect(onUserPrefChangedMock).toHaveBeenCalledTimes(2);
  });

  it('runs legacy fallback when a legacy key is attached after a null primary load', async () => {
    getUserPrefMock.mockImplementation(async (key: string) => {
      if (key === 'primary') return null;
      if (key === 'legacy') return 'legacy-late';
      return null;
    });
    const view = render(<Probe prefKey="primary" />);
    await screen.findByText(':true');
    expect(getUserPrefMock).toHaveBeenCalledWith('primary', { strict: true });
    expect(getUserPrefMock).not.toHaveBeenCalledWith('legacy', { strict: true });

    view.rerender(<Probe prefKey="primary" legacyKey="legacy" />);
    await screen.findByText('legacy-late:true');
    expect(getUserPrefMock).toHaveBeenCalledWith('legacy', { strict: true });
    expect(saveUserPrefMock).toHaveBeenCalledWith('primary', 'legacy-late');
  });

  it('checks legacy fallback keys in order and migrates the first non-null value', async () => {
    getUserPrefMock.mockImplementation(async (key: string) => {
      if (key === 'primary') return null;
      if (key === 'legacy-empty') return null;
      if (key === 'legacy-hit') return 'legacy-value';
      return null;
    });

    render(<Probe prefKey="primary" legacyKey={['legacy-empty', 'legacy-hit']} />);

    await screen.findByText('legacy-value:true');
    expect(getUserPrefMock.mock.calls.map(([key]) => key)).toEqual([
      'primary',
      'legacy-empty',
      'legacy-hit',
    ]);
    expect(saveUserPrefMock).toHaveBeenCalledWith('primary', 'legacy-value');
  });

  it('does not run late legacy fallback after the primary is already authoritative', async () => {
    getUserPrefMock.mockImplementation(async (key: string) => {
      if (key === 'primary') return 'primary-value';
      if (key === 'legacy') return 'legacy-value';
      return null;
    });
    const view = render(<Probe prefKey="primary" />);
    await screen.findByText('primary-value:true');

    view.rerender(<Probe prefKey="primary" legacyKey="legacy" />);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(getUserPrefMock).not.toHaveBeenCalledWith('legacy', { strict: true });
    expect(saveUserPrefMock).not.toHaveBeenCalledWith('primary', 'legacy-value');
    expect(screen.getByTestId('value').textContent).toBe('primary-value:true');
  });

  it('migrates legacy key once and ignores legacy event after primary save', async () => {
    getUserPrefMock.mockImplementation(async (key: string) => key === 'primary' ? null : 'legacy');
    render(<Probe prefKey="primary" legacyKey="legacy" />);
    await screen.findByText('legacy:true');
    expect(saveUserPrefMock).toHaveBeenCalledWith('primary', 'legacy');
    await act(async () => { screen.getByTestId('value-save').click(); await Promise.resolve(); });
    emitPrefChanged('legacy', 'old-legacy');
    expect(screen.getByTestId('value').textContent).toBe('saved:true');
  });

  it('ignores legacy events after a non-null primary value has loaded', async () => {
    getUserPrefMock.mockImplementation(async (key: string) => key === 'primary' ? 'primary-value' : 'legacy-value');
    render(<Probe prefKey="primary" legacyKey="legacy" />);
    await screen.findByText('primary-value:true');
    emitPrefChanged('legacy', 'legacy-event');
    expect(screen.getByTestId('value').textContent).toBe('primary-value:true');
    expect(saveUserPrefMock).not.toHaveBeenCalledWith('primary', 'legacy-event');
  });

  it('ignores older save echoes after a newer save', async () => {
    render(<Probe prefKey="k" />);
    await screen.findByText(':true');
    await act(async () => { screen.getByTestId('value-save').click(); await Promise.resolve(); });
    function Saver() {
      const pref = usePref<string>('k', { parse: parseString });
      return <button data-testid="save-newer" onClick={() => { void pref.save('newer').catch(() => undefined); }}>{pref.value}</button>;
    }
    render(<Saver />);
    await act(async () => { screen.getByTestId('save-newer').click(); await Promise.resolve(); });
    emitPrefChanged('k', 'saved');
    expect(screen.getByTestId('value').textContent).toBe('newer:true');
  });

  it('ignores older save echoes after a newer local set', async () => {
    render(<Probe prefKey="k" />);
    await screen.findByText(':true');
    await act(async () => { screen.getByTestId('value-save').click(); await Promise.resolve(); });
    act(() => { screen.getByTestId('value-set').click(); });
    emitPrefChanged('k', 'saved');
    expect(screen.getByTestId('value').textContent).toBe('set-local:true');
  });

  it('lets a primary save win over in-flight legacy migration and delayed migration echo', async () => {
    getUserPrefMock.mockImplementation((key: string) => {
      if (key === 'primary') return Promise.resolve(null);
      if (key === 'legacy') return Promise.resolve('legacy-value');
      return Promise.resolve(null);
    });
    const migrationSave = deferred<void>();
    saveUserPrefMock.mockReturnValueOnce(migrationSave.promise).mockResolvedValue(undefined);
    render(<Probe prefKey="primary" legacyKey="legacy" />);
    await screen.findByText('legacy-value:true');
    expect(saveUserPrefMock).toHaveBeenCalledWith('primary', 'legacy-value');
    await act(async () => { screen.getByTestId('value-save').click(); await Promise.resolve(); });
    emitPrefChanged('primary', 'legacy-value');
    expect(screen.getByTestId('value').textContent).toBe('saved:true');
  });

  it('applies unknown cross-tab primary events without refetching', async () => {
    render(<Probe prefKey="k" />);
    await screen.findByText(':true');
    getUserPrefMock.mockClear();
    emitPrefChanged('k', 'external', 'broadcast');
    expect(screen.getByTestId('value').textContent).toBe('external:true');
    expect(getUserPrefMock).not.toHaveBeenCalled();
  });

  it('applies repeated-value cross-tab events even when they match older local writes', async () => {
    render(<Probe prefKey="k" />);
    await screen.findByText(':true');
    await act(async () => { screen.getByTestId('value-save').click(); await Promise.resolve(); });
    function Saver() {
      const pref = usePref<string>('k', { parse: parseString });
      return <button data-testid="save-newer" onClick={() => { void pref.save('newer').catch(() => undefined); }}>{pref.value}</button>;
    }
    render(<Saver />);
    await act(async () => { screen.getByTestId('save-newer').click(); await Promise.resolve(); });
    emitPrefChanged('k', 'saved', 'broadcast');
    expect(screen.getByTestId('value').textContent).toBe('saved:true');
  });

  it('ignores evicted old local echoes after a burst of newer writes', async () => {
    function Burst() {
      const pref = usePref<string>('k', { parse: parseString });
      return (
        <div>
          <div data-testid="burst-value">{String(pref.value ?? '')}</div>
          <button
            data-testid="burst"
            onClick={() => {
              void pref.save('old').catch(() => undefined);
              for (let index = 0; index < 25; index += 1) {
                void pref.save(`new-${index}`).catch(() => undefined);
              }
            }}
          >
            burst
          </button>
        </div>
      );
    }
    render(<Burst />);
    await waitFor(() => expect(getUserPrefMock).toHaveBeenCalledWith('k', { strict: true }));
    await act(async () => { screen.getByTestId('burst').click(); await Promise.resolve(); });
    expect(screen.getByTestId('burst-value').textContent).toBe('new-24');
    emitPrefChanged('k', 'old');
    expect(screen.getByTestId('burst-value').textContent).toBe('new-24');
  });

  it('treats legacy null events as migration attempted without saving primary', async () => {
    const primary = deferred<unknown | null>();
    getUserPrefMock.mockReturnValue(primary.promise);
    render(<Probe prefKey="primary" legacyKey="legacy" />);
    await waitFor(() => expect(onUserPrefChangedMock).toHaveBeenCalledTimes(1));
    saveUserPrefMock.mockClear();
    emitPrefChanged('legacy', null);
    expect(saveUserPrefMock).not.toHaveBeenCalled();
    primary.resolve(null);
    await screen.findByText(':true');
    expect(getUserPrefMock).not.toHaveBeenCalledWith('legacy', { strict: true });
    expect(screen.getByTestId('value').textContent).toBe(':true');
  });

  it('treats a persisted primary null as authoritative against later legacy events', async () => {
    render(<NullableProbe prefKey="primary" legacyKey="legacy" />);
    await screen.findByText('null:true');
    await act(async () => { screen.getByTestId('nullable-save-null').click(); await Promise.resolve(); });
    expect(saveUserPrefMock).toHaveBeenCalledWith('primary', null);
    emitPrefChanged('legacy', 'legacy-value');
    expect(screen.getByTestId('nullable').textContent).toBe('null:true');
  });

  it('keeps local set(null) ephemeral so a later legacy event can repopulate', async () => {
    render(<NullableProbe prefKey="primary" legacyKey="legacy" />);
    await screen.findByText('null:true');
    act(() => { screen.getByTestId('nullable-set-null').click(); });
    emitPrefChanged('legacy', 'legacy-value');
    expect(screen.getByTestId('nullable').textContent).toBe('legacy-value:true');
  });

  it('does not let a failed primary save permanently block later eligible legacy events', async () => {
    saveUserPrefMock.mockRejectedValueOnce(new Error('down')).mockResolvedValue(undefined);
    render(<Probe prefKey="primary" legacyKey="legacy" />);
    await screen.findByText(':true');
    await act(async () => { screen.getByTestId('value-save').click(); await Promise.resolve(); });
    expect(screen.getByTestId('value').textContent).toBe('saved:true');
    emitPrefChanged('legacy', 'legacy-after-failure');
    expect(screen.getByTestId('value').textContent).toBe('legacy-after-failure:true');
    expect(saveUserPrefMock).toHaveBeenCalledWith('primary', 'legacy-after-failure');
  });

  it('keeps prior primary authority when a later primary save fails', async () => {
    saveUserPrefMock.mockRejectedValueOnce(new Error('down'));
    getUserPrefMock.mockImplementation(async (key: string) => key === 'primary' ? 'persisted-primary' : null);
    render(<Probe prefKey="primary" legacyKey="legacy" />);
    await screen.findByText('persisted-primary:true');
    await act(async () => { screen.getByTestId('value-save').click(); await Promise.resolve(); });
    expect(screen.getByTestId('value').textContent).toBe('saved:true');
    emitPrefChanged('legacy', 'legacy-after-failure');
    expect(screen.getByTestId('value').textContent).toBe('saved:true');
    expect(saveUserPrefMock).not.toHaveBeenCalledWith('primary', 'legacy-after-failure');
  });

  it('protects a newer local set from legacy migration events', async () => {
    render(<Probe prefKey="primary" legacyKey="legacy" />);
    await screen.findByText(':true');
    act(() => { screen.getByTestId('value-set').click(); });
    emitPrefChanged('legacy', 'legacy-after-set');
    expect(screen.getByTestId('value').textContent).toBe('set-local:true');
    expect(saveUserPrefMock).not.toHaveBeenCalledWith('primary', 'legacy-after-set');
  });

  it('parses booleanish values', () => {
    expect(parseBooleanish(true)).toBe(true);
    expect(parseBooleanish('true')).toBe(true);
    expect(parseBooleanish(false)).toBe(false);
  });

  it('keeps loaded:false and sets error when initial load fails with 502 or network error', async () => {
    function ErrorProbe({ prefKey }: { prefKey: string }) {
      const pref = usePref<boolean>(prefKey, { parse: parseBooleanish });
      return <div data-testid="err-probe">{String(pref.value)}:{String(pref.loaded)}:{pref.error ? 'err' : 'ok'}</div>;
    }

    const err502 = Object.assign(new Error('API 502'), { status: 502 });
    getUserPrefMock.mockRejectedValueOnce(err502);
    const v1 = render(<ErrorProbe prefKey="show_tool_calls" />);
    await waitFor(() => {
      expect(screen.getByTestId('err-probe').textContent).toBe('null:false:err');
    });
    expect(getUserPrefMock).toHaveBeenCalledWith('show_tool_calls', { strict: true });
    v1.unmount();

    __resetPrefCacheForTests();
    getUserPrefMock.mockReset();
    getUserPrefMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    render(<ErrorProbe prefKey="show_tool_calls" />);
    await waitFor(() => {
      expect(screen.getByTestId('err-probe').textContent).toBe('null:false:err');
    });
  });

  it('preserves previously loaded preference value when a subsequent reload hits 502', async () => {
    getUserPrefMock.mockResolvedValueOnce('persisted');
    render(<Probe prefKey="k" />);
    await screen.findByText('persisted:true');

    getUserPrefMock.mockRejectedValueOnce(Object.assign(new Error('API 502'), { status: 502 }));
    await act(async () => {
      screen.getByTestId('value-reload').click();
      await Promise.resolve();
    });
    await waitFor(() => expect(getUserPrefMock).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId('value').textContent).toBe('persisted:true');
  });

  it('does not latch migrationAttempted when a legacy key fetch fails transiently with 502', async () => {
    let legacyCalls = 0;
    getUserPrefMock.mockImplementation(async (key: string) => {
      if (key === 'primary') return null;
      if (key === 'legacy') {
        legacyCalls += 1;
        if (legacyCalls === 1) throw Object.assign(new Error('API 502'), { status: 502 });
        return 'migrated-after-502';
      }
      return null;
    });
    render(<Probe prefKey="primary" legacyKey="legacy" />);
    await waitFor(() => expect(legacyCalls).toBe(1));
    expect(screen.getByTestId('value').textContent).toBe(':false');

    await act(async () => {
      screen.getByTestId('value-reload').click();
      await Promise.resolve();
    });
    await screen.findByText('migrated-after-502:true');
    expect(legacyCalls).toBe(2);
    expect(saveUserPrefMock).toHaveBeenCalledWith('primary', 'migrated-after-502');
  });

  it('retries transient 5xx failures with bounded backoff, recovers on 200, and cleans up on unmount', async () => {
    vi.useFakeTimers();
    try {
      const err502 = Object.assign(new Error('API 502'), { status: 502 });
      getUserPrefMock
        .mockRejectedValueOnce(err502)
        .mockResolvedValueOnce('recovered');

      render(<Probe prefKey="retry-k" />);
      await act(async () => { await Promise.resolve(); });
      expect(getUserPrefMock).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('value').textContent).toBe(':false');

      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      expect(getUserPrefMock).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId('value').textContent).toBe('recovered:true');

      // Ensure no further retries fire after success.
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(getUserPrefMock).toHaveBeenCalledTimes(2);

      // Bounded cap: permanent 502 stops after 1 initial + 5 retries (6 total calls).
      __resetPrefCacheForTests();
      getUserPrefMock.mockReset();
      getUserPrefMock.mockRejectedValue(err502);
      const view = render(<Probe prefKey="cap-k" />);
      await act(async () => { await Promise.resolve(); });
      expect(getUserPrefMock).toHaveBeenCalledTimes(1);
      for (const delay of [1_000, 2_000, 4_000, 8_000, 15_000]) {
        await act(async () => { await vi.advanceTimersByTimeAsync(delay); });
      }
      expect(getUserPrefMock).toHaveBeenCalledTimes(6);
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(getUserPrefMock).toHaveBeenCalledTimes(6);

      // Unmount cleans up pending retry timer and online listener.
      view.unmount();
      __resetPrefCacheForTests();
      getUserPrefMock.mockReset();
      getUserPrefMock.mockRejectedValue(err502);
      const unmountedView = render(<Probe prefKey="unmount-k" />);
      await act(async () => { await Promise.resolve(); });
      expect(getUserPrefMock).toHaveBeenCalledTimes(1);
      unmountedView.unmount();
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      window.dispatchEvent(new Event('online'));
      await act(async () => { await Promise.resolve(); });
      expect(getUserPrefMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('recovers on browser online event after transient 5xx and never retries 401/403/400', async () => {
    vi.useFakeTimers();
    try {
      const flushMicrotasks = async () => {
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
      };
      const err503 = Object.assign(new Error('API 503'), { status: 503 });
      getUserPrefMock.mockRejectedValueOnce(err503).mockResolvedValueOnce('online-recovered');
      render(<Probe prefKey="online-k" />);
      await act(flushMicrotasks);
      expect(getUserPrefMock).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('value').textContent).toBe(':false');

      await act(async () => {
        window.dispatchEvent(new Event('online'));
        await flushMicrotasks();
      });
      expect(getUserPrefMock).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId('value').textContent).toBe('online-recovered:true');

      for (const status of [400, 401, 403]) {
        __resetPrefCacheForTests();
        getUserPrefMock.mockReset();
        getUserPrefMock.mockRejectedValue(Object.assign(new Error(`API ${status}`), { status }));
        const v = render(<Probe prefKey={`err-${status}`} />);
        await act(flushMicrotasks);
        expect(getUserPrefMock).toHaveBeenCalledTimes(1);
        await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
        await act(async () => {
          window.dispatchEvent(new Event('online'));
          await flushMicrotasks();
        });
        expect(getUserPrefMock).toHaveBeenCalledTimes(1);
        v.unmount();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries ApiError(0, request_timeout) via backoff and excludes AbortError and other status=0 errors', async () => {
    vi.useFakeTimers();
    try {
      const flushMicrotasks = async () => {
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
      };
      const timeoutErr = Object.assign(new Error('API 0: request_timeout'), { status: 0, body: 'request_timeout' });
      getUserPrefMock.mockRejectedValueOnce(timeoutErr).mockResolvedValueOnce(false);

      function BoolProbe({ prefKey }: { prefKey: string }) {
        const pref = usePref<boolean>(prefKey, { parse: parseBooleanish });
        return <div data-testid="bool-probe">{String(pref.value)}:{String(pref.loaded)}</div>;
      }

      const v1 = render(<BoolProbe prefKey="timeout-k" />);
      await act(flushMicrotasks);
      expect(getUserPrefMock).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('bool-probe').textContent).toBe('null:false');

      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      await act(flushMicrotasks);
      expect(getUserPrefMock).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId('bool-probe').textContent).toBe('false:true');
      v1.unmount();

      for (const nonRetryable of [
        Object.assign(new Error('Aborted'), { name: 'AbortError' }),
        Object.assign(new Error('API 0: other'), { status: 0, body: 'other' }),
      ]) {
        __resetPrefCacheForTests();
        getUserPrefMock.mockReset();
        getUserPrefMock.mockRejectedValue(nonRetryable);
        const v = render(<Probe prefKey="no-retry-k" />);
        await act(flushMicrotasks);
        expect(getUserPrefMock).toHaveBeenCalledTimes(1);
        await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
        await act(async () => {
          window.dispatchEvent(new Event('online'));
          await flushMicrotasks();
        });
        expect(getUserPrefMock).toHaveBeenCalledTimes(1);
        v.unmount();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores stale GET 502 failures after local set, pending save, or primary event without retrying or overwriting', async () => {
    vi.useFakeTimers();
    try {
      const flushMicrotasks = async () => {
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
      };
      const err502 = Object.assign(new Error('API 502'), { status: 502 });

      // 1) pending GET -> set('set-local') -> stale GET rejects 502
      const dSet = deferred<unknown>();
      getUserPrefMock.mockReturnValueOnce(dSet.promise).mockResolvedValue('old');
      const vSet = render(<Probe prefKey="stale-set" />);
      await act(flushMicrotasks);
      act(() => { screen.getByTestId('value-set').click(); });
      expect(screen.getByTestId('value').textContent).toBe('set-local:true');
      await act(async () => {
        dSet.reject(err502);
        await flushMicrotasks();
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      await act(async () => {
        window.dispatchEvent(new Event('online'));
        await flushMicrotasks();
      });
      expect(getUserPrefMock).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('value').textContent).toBe('set-local:true');
      vSet.unmount();
      render(<Probe prefKey="stale-set" />);
      await act(flushMicrotasks);
      expect(getUserPrefMock).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('value').textContent).toBe('set-local:true');

      // 2) pending GET -> save('saved') (PUT pending) -> stale GET rejects 502
      cleanup();
      __resetPrefCacheForTests();
      getUserPrefMock.mockReset();
      const dSave = deferred<unknown>();
      const dPut = deferred<void>();
      getUserPrefMock.mockReturnValueOnce(dSave.promise).mockResolvedValue(null);
      saveUserPrefMock.mockReturnValueOnce(dPut.promise);
      const vSave = render(<Probe prefKey="stale-save" />);
      await act(flushMicrotasks);
      await act(async () => {
        screen.getByTestId('value-save').click();
        await flushMicrotasks();
      });
      expect(screen.getByTestId('value').textContent).toBe('saved:true');
      await act(async () => {
        dSave.reject(err502);
        await flushMicrotasks();
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      await act(async () => {
        window.dispatchEvent(new Event('online'));
        await flushMicrotasks();
      });
      expect(getUserPrefMock).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('value').textContent).toBe('saved:true');
      dPut.resolve();
      vSave.unmount();

      // 3) pending GET -> primary broadcast event -> stale GET rejects 502
      __resetPrefCacheForTests();
      getUserPrefMock.mockReset();
      const dEvt = deferred<unknown>();
      getUserPrefMock.mockReturnValueOnce(dEvt.promise).mockResolvedValue(null);
      render(<Probe prefKey="stale-evt" />);
      await act(flushMicrotasks);
      emitPrefChanged('stale-evt', 'from-event', 'broadcast');
      expect(screen.getByTestId('value').textContent).toBe('from-event:true');
      await act(async () => {
        dEvt.reject(err502);
        await flushMicrotasks();
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(getUserPrefMock).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('value').textContent).toBe('from-event:true');
    } finally {
      vi.useRealTimers();
    }
  });

  it('recovers after >30s backoff exhaustion on remount or visibilitychange while staying bounded on persistent 502', async () => {
    vi.useFakeTimers();
    try {
      const flushMicrotasks = async () => {
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
      };
      const err502 = Object.assign(new Error('API 502'), { status: 502 });
      getUserPrefMock.mockRejectedValue(err502);

      // Exhaust initial 1 + 5 retries (6 calls)
      const v1 = render(<Probe prefKey="exhaust-remount" />);
      await act(flushMicrotasks);
      for (const delay of [1_000, 2_000, 4_000, 8_000, 15_000]) {
        await act(async () => { await vi.advanceTimersByTimeAsync(delay); });
      }
      expect(getUserPrefMock).toHaveBeenCalledTimes(6);
      v1.unmount();

      // Server recovers; remount fetches once and recovers immediately
      getUserPrefMock.mockResolvedValueOnce('recovered-remount');
      const v2 = render(<Probe prefKey="exhaust-remount" />);
      await act(flushMicrotasks);
      expect(getUserPrefMock).toHaveBeenCalledTimes(7);
      expect(screen.getByTestId('value').textContent).toBe('recovered-remount:true');
      v2.unmount();

      // Exhausted while mounted -> visibilitychange to visible recovers
      __resetPrefCacheForTests();
      getUserPrefMock.mockReset();
      getUserPrefMock.mockRejectedValue(err502);
      const v3 = render(<Probe prefKey="exhaust-vis" />);
      await act(flushMicrotasks);
      for (const delay of [1_000, 2_000, 4_000, 8_000, 15_000]) {
        await act(async () => { await vi.advanceTimersByTimeAsync(delay); });
      }
      expect(getUserPrefMock).toHaveBeenCalledTimes(6);
      getUserPrefMock.mockResolvedValueOnce('recovered-visible');
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
        await flushMicrotasks();
      });
      expect(getUserPrefMock).toHaveBeenCalledTimes(7);
      expect(screen.getByTestId('value').textContent).toBe('recovered-visible:true');
      v3.unmount();

      // Persistent 502 after remount still stops after 1 bounded cycle (6 more calls, total 12)
      __resetPrefCacheForTests();
      getUserPrefMock.mockReset();
      getUserPrefMock.mockRejectedValue(err502);
      const v4 = render(<Probe prefKey="exhaust-cap" />);
      await act(flushMicrotasks);
      for (const delay of [1_000, 2_000, 4_000, 8_000, 15_000]) {
        await act(async () => { await vi.advanceTimersByTimeAsync(delay); });
      }
      expect(getUserPrefMock).toHaveBeenCalledTimes(6);
      v4.unmount();
      const v5 = render(<Probe prefKey="exhaust-cap" />);
      await act(flushMicrotasks);
      for (const delay of [1_000, 2_000, 4_000, 8_000, 15_000]) {
        await act(async () => { await vi.advanceTimersByTimeAsync(delay); });
      }
      expect(getUserPrefMock).toHaveBeenCalledTimes(12);
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(getUserPrefMock).toHaveBeenCalledTimes(12);
      v5.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('cleans up retry timers, online/visibility listeners, and late failures when __resetSharedResourcesForTests is called directly', async () => {
    vi.useFakeTimers();
    try {
      const flushMicrotasks = async () => {
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
      };
      const err502 = Object.assign(new Error('API 502'), { status: 502 });
      const winAdd = vi.spyOn(window, 'addEventListener');
      const winRemove = vi.spyOn(window, 'removeEventListener');
      const docAdd = vi.spyOn(document, 'addEventListener');
      const docRemove = vi.spyOn(document, 'removeEventListener');

      getUserPrefMock.mockRejectedValue(err502);
      const v = render(<Probe prefKey="dispose-k" />);
      await act(flushMicrotasks);
      expect(getUserPrefMock).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(1);
      expect(winAdd.mock.calls.filter(([t]) => t === 'online').length).toBe(1);
      expect(docAdd.mock.calls.filter(([t]) => t === 'visibilitychange').length).toBe(1);

      // Call __resetSharedResourcesForTests directly while consumer is still mounted
      __resetSharedResourcesForTests();
      expect(vi.getTimerCount()).toBe(0);
      expect(winRemove.mock.calls.filter(([t]) => t === 'online').length).toBe(1);
      expect(docRemove.mock.calls.filter(([t]) => t === 'visibilitychange').length).toBe(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      await act(async () => {
        window.dispatchEvent(new Event('online'));
        document.dispatchEvent(new Event('visibilitychange'));
        await flushMicrotasks();
      });
      expect(getUserPrefMock).toHaveBeenCalledTimes(1);
      v.unmount();

      // Late in-flight rejection after __resetSharedResourcesForTests must not re-arm timers/listeners
      winAdd.mockClear();
      winRemove.mockClear();
      docAdd.mockClear();
      docRemove.mockClear();
      const pending = deferred<unknown>();
      getUserPrefMock.mockReset();
      getUserPrefMock.mockReturnValueOnce(pending.promise);
      const vLate = render(<Probe prefKey="dispose-late-k" />);
      await act(flushMicrotasks);
      __resetSharedResourcesForTests();
      await act(async () => {
        pending.reject(err502);
        await flushMicrotasks();
      });
      expect(vi.getTimerCount()).toBe(0);
      expect(winAdd.mock.calls.filter(([t]) => t === 'online').length).toBe(0);
      expect(docAdd.mock.calls.filter(([t]) => t === 'visibilitychange').length).toBe(0);
      vLate.unmount();

      winAdd.mockRestore();
      winRemove.mockRestore();
      docAdd.mockRestore();
      docRemove.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not retry invalid-URL TypeErrors while continuing to retry real network TypeErrors', async () => {
    vi.useFakeTimers();
    try {
      const flushMicrotasks = async () => {
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
      };

      const invalidUrlError = new TypeError('Failed to parse URL from /api/preferences/test-key');
      Object.assign(invalidUrlError, {
        cause: Object.assign(new TypeError('Invalid URL'), { code: 'ERR_INVALID_URL' }),
      });
      getUserPrefMock.mockRejectedValue(invalidUrlError);
      const v1 = render(<Probe prefKey="invalid-url-key" />);
      await act(flushMicrotasks);
      expect(getUserPrefMock).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(getUserPrefMock).toHaveBeenCalledTimes(1);
      v1.unmount();

      // Bare ERR_INVALID_URL TypeError without "Failed to parse URL" message
      __resetPrefCacheForTests();
      getUserPrefMock.mockReset();
      const bareInvalidUrl = Object.assign(new TypeError('bad endpoint'), { code: 'ERR_INVALID_URL' });
      getUserPrefMock.mockRejectedValue(bareInvalidUrl);
      const v2 = render(<Probe prefKey="bare-invalid-url-key" />);
      await act(flushMicrotasks);
      expect(getUserPrefMock).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
      v2.unmount();

      // Real browser network TypeErrors must still retry on the 1s backoff
      for (const message of [
        'Failed to fetch',
        'Load failed',
        'NetworkError when attempting to fetch resource.',
      ]) {
        __resetPrefCacheForTests();
        getUserPrefMock.mockReset();
        getUserPrefMock.mockRejectedValue(new TypeError(message));
        const vNet = render(<Probe prefKey={`net-${message}`} />);
        await act(flushMicrotasks);
        expect(getUserPrefMock).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(1);
        await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
        expect(getUserPrefMock).toHaveBeenCalledTimes(2);
        vNet.unmount();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('rolls back optimistic save on same-account error with rollbackOnError without clobbering a switched account', async () => {
    const drain = async () => {
      await Promise.resolve();
      await Promise.resolve();
    };
    function RollbackProbe({ prefKey }: { prefKey: string }) {
      const pref = usePref<string>(prefKey, { parse: parseString });
      return (
        <div>
          <div data-testid="rb-val">{String(pref.value ?? '')}:{String(pref.loaded)}</div>
          <button
            data-testid="rb-save"
            onClick={() => { void pref.save('saved', { rollbackOnError: true }).catch(() => undefined); }}
          >save</button>
        </div>
      );
    }

    // 1. Same-account save failure immediately rolls back to previous value
    getUserPrefMock.mockResolvedValue('account-a-initial');
    const saveA1 = deferred<void>();
    saveUserPrefMock.mockReturnValueOnce(saveA1.promise);

    const view = render(<RollbackProbe prefKey="rollback-key" />);
    await waitFor(() => expect(screen.getByTestId('rb-val').textContent).toBe('account-a-initial:true'));

    fireEvent.click(screen.getByTestId('rb-save'));
    await waitFor(() => expect(screen.getByTestId('rb-val').textContent).toBe('saved:true'));

    await act(async () => {
      saveA1.reject(new Error('save_failed'));
      await drain();
    });
    await waitFor(() => expect(screen.getByTestId('rb-val').textContent).toBe('account-a-initial:true'));

    // 2. Account switch during in-flight save prevents old failure from restoring Account A value into Account B
    const saveA2 = deferred<void>();
    saveUserPrefMock.mockReturnValueOnce(saveA2.promise);
    fireEvent.click(screen.getByTestId('rb-save'));
    await waitFor(() => expect(screen.getByTestId('rb-val').textContent).toBe('saved:true'));

    getUserPrefMock.mockResolvedValue('account-b-value');
    await act(async () => {
      __triggerAuthScopedCleanupsForTests();
      await drain();
    });
    await waitFor(() => expect(screen.getByTestId('rb-val').textContent).toBe('account-b-value:true'));

    await act(async () => {
      saveA2.reject(new Error('stale_account_a_save_failed'));
      await drain();
    });
    expect(screen.getByTestId('rb-val').textContent).toBe('account-b-value:true');

    view.unmount();
  });

  it('rolls back overlapping same-account rollbackOnError saves to the last server-confirmed value', async () => {
    const drain = async () => {
      await Promise.resolve();
      await Promise.resolve();
    };
    function DualRollbackProbe({ prefKey }: { prefKey: string }) {
      const a = usePref<string>(prefKey, { parse: parseString });
      const b = usePref<string>(prefKey, { parse: parseString });
      return (
        <div>
          <div data-testid="dual-a">{String(a.value ?? '')}</div>
          <div data-testid="dual-b">{String(b.value ?? '')}</div>
          <button
            data-testid="dual-save-a"
            onClick={() => { void a.save('unsaved-a', { rollbackOnError: true }).catch(() => undefined); }}
          >a</button>
          <button
            data-testid="dual-save-b"
            onClick={() => { void b.save('unsaved-b', { rollbackOnError: true }).catch(() => undefined); }}
          >b</button>
        </div>
      );
    }

    getUserPrefMock.mockResolvedValue('confirmed-initial');
    const saveA = deferred<void>();
    const saveB = deferred<void>();
    saveUserPrefMock.mockReturnValueOnce(saveA.promise).mockReturnValueOnce(saveB.promise);

    const view = render(<DualRollbackProbe prefKey="dual-rollback-key" />);
    await waitFor(() => expect(screen.getByTestId('dual-a').textContent).toBe('confirmed-initial'));

    fireEvent.click(screen.getByTestId('dual-save-a'));
    await waitFor(() => expect(screen.getByTestId('dual-b').textContent).toBe('unsaved-a'));

    fireEvent.click(screen.getByTestId('dual-save-b'));
    await waitFor(() => expect(screen.getByTestId('dual-a').textContent).toBe('unsaved-b'));

    // Both fail (A first, then B): MUST revert to 'confirmed-initial', never 'unsaved-a'
    await act(async () => {
      saveA.reject(new Error('a_failed'));
      await drain();
    });
    expect(screen.getByTestId('dual-a').textContent).toBe('unsaved-b');

    await act(async () => {
      saveB.reject(new Error('b_failed'));
      await drain();
    });
    await waitFor(() => expect(screen.getByTestId('dual-a').textContent).toBe('confirmed-initial'));
    expect(screen.getByTestId('dual-b').textContent).toBe('confirmed-initial');

    view.unmount();
  });

  it('reconciles a newer failed save when an older overlapping save succeeds afterward', async () => {
    const drain = async () => {
      await Promise.resolve();
      await Promise.resolve();
    };
    function MixedRollbackProbe({ prefKey }: { prefKey: string }) {
      const a = usePref<string>(prefKey, { parse: parseString });
      const b = usePref<string>(prefKey, { parse: parseString });
      return (
        <div>
          <div data-testid="mix-a">{String(a.value ?? '')}</div>
          <div data-testid="mix-b">{String(b.value ?? '')}</div>
          <button
            data-testid="mix-save-a"
            onClick={() => { void a.save('confirmed-a', { rollbackOnError: true }).catch(() => undefined); }}
          >a</button>
          <button
            data-testid="mix-save-b"
            onClick={() => { void b.save('failed-b', { rollbackOnError: true }).catch(() => undefined); }}
          >b</button>
        </div>
      );
    }

    getUserPrefMock.mockResolvedValue('initial');
    const saveA = deferred<void>();
    const saveB = deferred<void>();
    saveUserPrefMock.mockReturnValueOnce(saveA.promise).mockReturnValueOnce(saveB.promise);

    const view = render(<MixedRollbackProbe prefKey="mixed-rollback-key" />);
    await waitFor(() => expect(screen.getByTestId('mix-a').textContent).toBe('initial'));

    fireEvent.click(screen.getByTestId('mix-save-a'));
    await waitFor(() => expect(screen.getByTestId('mix-b').textContent).toBe('confirmed-a'));

    fireEvent.click(screen.getByTestId('mix-save-b'));
    await waitFor(() => expect(screen.getByTestId('mix-a').textContent).toBe('failed-b'));

    // Newer B fails first, then older A succeeds -> both consumers MUST converge to 'confirmed-a'
    await act(async () => {
      saveB.reject(new Error('b_failed'));
      await drain();
    });
    expect(screen.getByTestId('mix-a').textContent).toBe('failed-b');

    await act(async () => {
      saveA.resolve();
      await drain();
    });
    await waitFor(() => expect(screen.getByTestId('mix-a').textContent).toBe('confirmed-a'));
    expect(screen.getByTestId('mix-b').textContent).toBe('confirmed-a');

    view.unmount();
  });
});
