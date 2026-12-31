/**
 * @vitest-environment jsdom
 */
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NATIVE_HOST_EVENT } from '../src/native-platform.js';

const mockFetchOnlyOfficeConfig = vi.fn();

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
    subscribeCloudDoc: vi.fn(() => () => {}),
  },
}));

vi.mock('../src/api.js', async () => {
  const actual = await vi.importActual<typeof import('../src/api.js')>('../src/api.js');
  return {
    ...actual,
    fetchOnlyOfficeConfig: (...args: unknown[]) => mockFetchOnlyOfficeConfig(...args),
    fetchServerDocState: vi.fn(async () => ({ ok: true, rev: null })),
  };
});

import OfficePreview from '../src/components/OfficePreview.js';

function configureEnv(opts: {
  width: number;
  userAgent: string;
  platform?: string;
  maxTouchPoints?: number;
  pointerCoarse?: boolean;
  hoverFinePointer?: boolean;
  native?: boolean;
  nativePlatform?: string;
  nativeHost?: Record<string, unknown>;
}) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: opts.width });
  Object.defineProperty(navigator, 'userAgent', { configurable: true, value: opts.userAgent });
  Object.defineProperty(navigator, 'platform', { configurable: true, value: opts.platform ?? '' });
  Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, value: opts.maxTouchPoints ?? 0 });
  Object.defineProperty(navigator, 'userAgentData', { configurable: true, value: undefined });
  const runtime = globalThis as Record<string, unknown>;
  if (opts.native) {
    runtime.Capacitor = { isNativePlatform: () => true, getPlatform: () => opts.nativePlatform ?? 'ios' };
  } else {
    delete runtime.Capacitor;
  }
  if (opts.nativeHost) {
    runtime.__IMCODES_NATIVE_HOST__ = opts.nativeHost;
  } else {
    delete runtime.__IMCODES_NATIVE_HOST__;
  }
  delete runtime.__IMCODES_PC_APP__;
  window.matchMedia = vi.fn((query: string) => ({
    matches:
      (query === '(max-width: 768px)' && opts.width <= 768)
      || (query === '(max-width: 720px)' && opts.width <= 720)
      || (query === '(pointer: coarse)' && Boolean(opts.pointerCoarse))
      || (query === '(hover: hover) and (pointer: fine)' && Boolean(opts.hoverFinePointer)),
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => true,
  })) as unknown as typeof window.matchMedia;
}

describe('OfficePreview uncontrolled mobile view-first default', () => {
  beforeEach(() => {
    mockFetchOnlyOfficeConfig.mockReset();
    mockFetchOnlyOfficeConfig.mockImplementation(async (_srv, params: { path: string; mode?: string; mobile?: boolean }) => ({
      enabled: false,
      engine: 'none',
      role: 'editor',
      mode: params?.mode ?? 'view',
      allowDownload: true,
    }));
    (window as unknown as { DocsAPI?: unknown }).DocsAPI = undefined;
  });

  afterEach(() => {
    cleanup();
    delete (globalThis as Record<string, unknown>).Capacitor;
    delete (globalThis as Record<string, unknown>).__IMCODES_NATIVE_HOST__;
    vi.restoreAllMocks();
  });

  it('requests mode=view&mobile=1 on phone landscape when mode prop is omitted, and allows explicit toggle to edit', async () => {
    configureEnv({
      width: 844,
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)',
      maxTouchPoints: 5,
      pointerCoarse: true,
    });

    const view = render(
      <OfficePreview
        serverId="srv-1"
        path="/work/spec.docx"
        mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"
      />,
    );

    await waitFor(() => {
      expect(mockFetchOnlyOfficeConfig).toHaveBeenCalled();
    });
    expect(mockFetchOnlyOfficeConfig.mock.calls[0]?.[1]).toMatchObject({ mode: 'view', mobile: true });

    // Explicit edit button switches cleanly to edit
    const editBtn = view.container.querySelector('.office-preview-mode-btn:not(.is-active)') as HTMLButtonElement | null;
    if (editBtn) {
      fireEvent.click(editBtn);
      await waitFor(() => {
        const lastCall = mockFetchOnlyOfficeConfig.mock.calls.at(-1)?.[1] as { mode?: string };
        expect(lastCall?.mode).toBe('edit');
      });
    }
  });

  it('defaults to mode=edit on desktop wide and converges when NATIVE_HOST_EVENT switches classification before manual toggle', async () => {
    configureEnv({
      width: 1180,
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
      platform: 'MacIntel',
      maxTouchPoints: 0,
      hoverFinePointer: true,
    });

    render(
      <OfficePreview
        serverId="srv-1"
        path="/work/desktop.docx"
        mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"
      />,
    );

    await waitFor(() => {
      expect(mockFetchOnlyOfficeConfig).toHaveBeenCalled();
    });
    expect(mockFetchOnlyOfficeConfig.mock.calls[0]?.[1]).toMatchObject({ mode: 'edit', mobile: false });

    // Simulate late native host injection turning classification into mobile iOS phone
    configureEnv({
      width: 932,
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)',
      maxTouchPoints: 5,
      pointerCoarse: true,
      native: true,
      nativePlatform: 'ios',
    });
    act(() => {
      window.dispatchEvent(new Event(NATIVE_HOST_EVENT));
    });

    await waitFor(() => {
      const last = mockFetchOnlyOfficeConfig.mock.calls.at(-1)?.[1] as { mode?: string; mobile?: boolean };
      expect(last).toMatchObject({ mode: 'view', mobile: true });
    });
  });
});
