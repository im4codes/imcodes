/**
 * @vitest-environment jsdom
 */
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useEffect } from 'preact/hooks';
import type { CloudDocItem } from '@shared/cloud-docs.js';
import { NATIVE_HOST_EVENT } from '../src/native-platform.js';
import {
  isMobileOnlyOfficeViewport,
  subscribeOnlyOfficeViewportChange,
} from '../src/onlyoffice-viewport.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => fallback ?? key,
    i18n: { language: 'en' },
  }),
}));

const renderedModesByMount: Array<{
  mountSeq: number;
  cloudDocId: string;
  accountUserId: string | null;
  mode: string;
  initialMode: string;
  onModeChange?: (mode: 'view' | 'edit') => void;
}> = [];
let nextMountSeq = 0;

vi.mock('../src/components/OfficePreview.js', () => ({
  default: (props: {
    cloudDocId?: string;
    accountUserId?: string | null;
    mode?: 'view' | 'edit';
    initialMode?: 'view' | 'edit';
    readOnly?: boolean;
    onModeChange?: (mode: 'view' | 'edit') => void;
    onEmbeddedControlsStateChange?: (state: unknown) => void;
  }) => {
    const mountSeqRef = { current: 0 };
    if (mountSeqRef.current === 0) mountSeqRef.current = ++nextMountSeq;
    renderedModesByMount.push({
      mountSeq: mountSeqRef.current,
      cloudDocId: String(props.cloudDocId ?? ''),
      accountUserId: props.accountUserId ?? null,
      mode: String(props.mode ?? ''),
      initialMode: String(props.initialMode ?? ''),
      onModeChange: props.onModeChange,
    });
    useEffect(() => {
      props.onEmbeddedControlsStateChange?.({
        canEdit: !props.readOnly,
        mode: props.mode ?? 'view',
        engine: 'collabora',
        canFallbackLocal: true,
        isFullscreen: false,
      });
    }, [props.readOnly, props.mode]);
    return (
      <div
        data-testid="mock-oo-mode-probe"
        data-cloud-doc-id={props.cloudDocId ?? ''}
        data-mode={props.mode ?? ''}
        data-initial-mode={props.initialMode ?? ''}
      />
    );
  },
}));

vi.mock('../src/components/CloudDocsMainChatFloat.js', () => ({
  CloudDocsMainChatFloat: () => null,
}));

const listCloudDocsApiMock = vi.fn();
const listRecentDocumentsApiMock = vi.fn();
const recordRecentDocumentApiMock = vi.fn();

vi.mock('../src/api.js', () => ({
  ApiError: class ApiError extends Error {
    status: number;
    constructor(status: number, body?: { error?: string }) {
      super(body?.error || `HTTP ${status}`);
      this.status = status;
    }
  },
  listCloudDocsApi: (...args: unknown[]) => listCloudDocsApiMock(...args),
  listCloudDocTeamsApi: vi.fn(async () => ({ teams: [] })),
  listCloudDocSharesApi: vi.fn(async () => []),
  upsertCloudDocShareApi: vi.fn(),
  revokeCloudDocShareApi: vi.fn(),
  createCloudDocFolderApi: vi.fn(),
  updateCloudDocFolderApi: vi.fn(),
  deleteCloudDocFolderApi: vi.fn(),
  createBlankCloudDocApi: vi.fn(),
  uploadCloudDocApi: vi.fn(),
  updateCloudDocApi: vi.fn(),
  deleteCloudDocApi: vi.fn(),
  downloadCloudDocApi: vi.fn(),
  generateCloudDocSummaryApi: vi.fn(),
  generateCloudDocFolderSummariesApi: vi.fn(),
  getCloudDocDownloadUrl: (docId: string) => `/api/cloud-docs/docs/${encodeURIComponent(docId)}/download`,
  listRecentDocumentsApi: (...args: unknown[]) => listRecentDocumentsApiMock(...args),
  recordRecentDocumentApi: (...args: unknown[]) => recordRecentDocumentApiMock(...args),
  deleteRecentDocumentApi: vi.fn(),
}));

vi.mock('../src/api/multi-account.js', () => ({
  fetchAuthAccounts: vi.fn(async () => ({ accounts: [], primary: null })),
  mergeCompanionCloudDocOwners: vi.fn(),
}));

import { CloudDocsPanel } from '../src/components/CloudDocsPanel.js';

function makeDoc(id: string, name: string, accessRole: 'editor' | 'viewer' = 'editor'): CloudDocItem {
  return {
    id,
    folderId: null,
    name,
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    sizeBytes: 2048,
    docVersion: 1,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    accessRole,
    isOwner: accessRole === 'editor',
    allowDownload: true,
  } as CloudDocItem;
}

function setViewportEnv(opts: {
  width: number;
  height?: number;
  userAgent: string;
  platform?: string;
  maxTouchPoints?: number;
  pointerCoarse?: boolean;
  hoverFinePointer?: boolean;
  native?: boolean;
  nativePlatform?: string;
  nativeHost?: Record<string, unknown> | undefined;
}) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: opts.width });
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: opts.height ?? 844 });
  Object.defineProperty(navigator, 'userAgent', { configurable: true, value: opts.userAgent });
  Object.defineProperty(navigator, 'platform', { configurable: true, value: opts.platform ?? '' });
  Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, value: opts.maxTouchPoints ?? 0 });
  Object.defineProperty(navigator, 'userAgentData', { configurable: true, value: undefined });

  const runtime = globalThis as Record<string, unknown>;
  if (opts.native) {
    runtime.Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => opts.nativePlatform ?? 'ios',
    };
  } else {
    delete runtime.Capacitor;
  }
  if (opts.nativeHost !== undefined) {
    runtime.__IMCODES_NATIVE_HOST__ = opts.nativeHost;
  } else {
    delete runtime.__IMCODES_NATIVE_HOST__;
  }
  delete runtime.__IMCODES_PC_APP__;

  const listeners = new Map<string, Set<() => void>>();
  window.matchMedia = vi.fn((query: string) => {
    let matches = false;
    if (query === '(max-width: 768px)') matches = opts.width <= 768;
    else if (query === '(max-width: 720px)') matches = opts.width <= 720;
    else if (query === '(pointer: coarse)') matches = Boolean(opts.pointerCoarse);
    else if (query === '(hover: hover) and (pointer: fine)') matches = Boolean(opts.hoverFinePointer);
    const set = listeners.get(query) ?? new Set();
    listeners.set(query, set);
    return {
      matches,
      media: query,
      onchange: null,
      addEventListener: (_t: string, cb: () => void) => set.add(cb),
      removeEventListener: (_t: string, cb: () => void) => set.delete(cb),
      addListener: (cb: () => void) => set.add(cb),
      removeListener: (cb: () => void) => set.delete(cb),
      dispatchEvent: () => true,
    } as unknown as MediaQueryList;
  });
  return listeners;
}

describe('isMobileOnlyOfficeViewport & subscribeOnlyOfficeViewportChange', () => {
  afterEach(() => {
    cleanup();
    delete (globalThis as Record<string, unknown>).Capacitor;
    delete (globalThis as Record<string, unknown>).__IMCODES_NATIVE_HOST__;
    delete (globalThis as Record<string, unknown>).__IMCODES_PC_APP__;
    vi.restoreAllMocks();
  });

  it('classifies mobile phones, landscape/scaled phones, iPads, and native mobile as true while excluding desktop platforms', () => {
    // Phone portrait (390x844)
    setViewportEnv({ width: 390, height: 844, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', maxTouchPoints: 5, pointerCoarse: true });
    expect(isMobileOnlyOfficeViewport()).toBe(true);

    // Phone landscape (844x390)
    setViewportEnv({ width: 844, height: 390, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', maxTouchPoints: 5, pointerCoarse: true });
    expect(isMobileOnlyOfficeViewport()).toBe(true);

    // Phone with 65% UI zoom resulting in wide layout viewport
    setViewportEnv({ width: 1200, height: 900, userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9)', maxTouchPoints: 5, pointerCoarse: true });
    expect(isMobileOnlyOfficeViewport()).toBe(true);

    // iPad (820x1180)
    setViewportEnv({ width: 820, height: 1180, userAgent: 'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X)', maxTouchPoints: 5, pointerCoarse: true });
    expect(isMobileOnlyOfficeViewport()).toBe(true);

    // Desktop-UA iPadOS Safari (Macintosh + maxTouchPoints > 1)
    setViewportEnv({ width: 1024, height: 1366, userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', platform: 'MacIntel', maxTouchPoints: 5, pointerCoarse: true });
    expect(isMobileOnlyOfficeViewport()).toBe(true);

    // Capacitor native phone
    setViewportEnv({ width: 932, height: 430, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', native: true, nativePlatform: 'ios', maxTouchPoints: 5, pointerCoarse: true });
    expect(isMobileOnlyOfficeViewport()).toBe(true);

    // Desktop wide -> false
    setViewportEnv({ width: 1440, height: 900, userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', platform: 'MacIntel', maxTouchPoints: 0, hoverFinePointer: true });
    expect(isMobileOnlyOfficeViewport()).toBe(false);

    // Mac Catalyst / Designed-for-iPad-on-Mac -> false
    setViewportEnv({
      width: 1180,
      height: 820,
      userAgent: 'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X)',
      platform: 'MacIntel',
      maxTouchPoints: 0,
      hoverFinePointer: true,
      native: true,
      nativePlatform: 'ios',
      nativeHost: { isMac: true, isiOSAppOnMac: true },
    });
    expect(isMobileOnlyOfficeViewport()).toBe(false);

    // Electron PC App -> false
    setViewportEnv({ width: 1280, height: 800, userAgent: 'Mozilla/5.0 IMCodes/1.0 Electron/34.0.0 Chrome/130.0', platform: 'Win32', maxTouchPoints: 10, pointerCoarse: true });
    expect(isMobileOnlyOfficeViewport()).toBe(false);

    // Windows touchscreen laptop -> false
    setViewportEnv({ width: 1440, height: 900, userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', platform: 'Win32', maxTouchPoints: 10, pointerCoarse: true });
    expect(isMobileOnlyOfficeViewport()).toBe(false);
  });

  it('notifies subscribers on NATIVE_HOST_EVENT, resize, and (max-width: 768px) change and cleans up on unsubscribe', () => {
    const listeners = setViewportEnv({ width: 1024, userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', maxTouchPoints: 0, hoverFinePointer: true });
    const spy = vi.fn();
    const unsub = subscribeOnlyOfficeViewportChange(spy);

    window.dispatchEvent(new Event(NATIVE_HOST_EVENT));
    expect(spy).toHaveBeenCalledTimes(1);

    window.dispatchEvent(new Event('resize'));
    expect(spy).toHaveBeenCalledTimes(2);

    for (const cb of listeners.get('(max-width: 768px)') ?? []) cb();
    expect(spy).toHaveBeenCalledTimes(3);

    unsub();
    window.dispatchEvent(new Event(NATIVE_HOST_EVENT));
    window.dispatchEvent(new Event('resize'));
    for (const cb of listeners.get('(max-width: 768px)') ?? []) cb();
    expect(spy).toHaveBeenCalledTimes(3);
  });
});

describe('CloudDocsPanel mobile frame-0 preview mode derivation', () => {
  beforeEach(() => {
    renderedModesByMount.length = 0;
    nextMountSeq = 0;
    listCloudDocsApiMock.mockReset();
    listRecentDocumentsApiMock.mockReset();
    recordRecentDocumentApiMock.mockReset();
    listCloudDocsApiMock.mockResolvedValue({
      folders: [],
      docs: [
        makeDoc('doc-a', 'Alpha.docx', 'editor'),
        makeDoc('doc-b', 'Beta.docx', 'editor'),
      ],
      sharedFolders: [],
      sharedDocs: [
        {
          id: 'doc-ro',
          folderId: null,
          name: 'ReadOnly.docx',
          mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          sizeBytes: 1024,
          docVersion: 1,
          createdAt: 1_700_000_000_000,
          updatedAt: 1_700_000_000_000,
          role: 'viewer',
          allowDownload: true,
          ownerId: 'owner-other',
          ownerName: 'Other Owner',
        },
      ],
      quotaUsedBytes: 0,
      quotaLimitBytes: 1024 * 1024,
    });
    listRecentDocumentsApiMock.mockResolvedValue({ items: [] });
    recordRecentDocumentApiMock.mockResolvedValue({ ok: true });
    // Mobile landscape (844x390) where legacy width <= 768 check failed!
    setViewportEnv({
      width: 844,
      height: 390,
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)',
      maxTouchPoints: 5,
      pointerCoarse: true,
    });
  });

  afterEach(() => {
    cleanup();
    delete (globalThis as Record<string, unknown>).Capacitor;
    delete (globalThis as Record<string, unknown>).__IMCODES_NATIVE_HOST__;
    vi.restoreAllMocks();
  });

  it('starts every document, direct doc switch, reopen, and account switch in view mode on frame 0 with zero edit leaks', async () => {
    const companions = [
      { userId: 'acct-2', username: 'companion', displayName: 'Companion', badgeLabel: 'C2' },
    ];
    const view = render(
      <CloudDocsPanel
        initialTab="my_docs"
        initialDocId="doc-a"
        companionAccounts={companions}
      />,
    );

    await waitFor(() => {
      expect(renderedModesByMount.some((r) => r.cloudDocId === 'doc-a')).toBe(true);
    });
    // Doc A first render MUST be view (never edit)
    const docAMounts = renderedModesByMount.filter((r) => r.cloudDocId === 'doc-a');
    expect(docAMounts[0]?.mode).toBe('view');
    expect(docAMounts.every((r) => r.mode === 'view')).toBe(true);

    // Manually toggle Doc A to edit via mobile toggle button
    const editBtn = await view.findByTestId('cloud-docs-mobile-mode-edit');
    fireEvent.click(editBtn);
    await waitFor(() => {
      expect(view.getByTestId('mock-oo-mode-probe').getAttribute('data-mode')).toBe('edit');
    });

    // Switch directly to Doc B via docRequest (exact chat [CloudDoc: ...] path) -> frame 0 of Doc B MUST be 'view'
    const beforeDocBCount = renderedModesByMount.length;
    view.rerender(
      <CloudDocsPanel
        initialTab="my_docs"
        docRequest={{ docId: 'doc-b', seq: 2 }}
        companionAccounts={companions}
      />,
    );
    await waitFor(() => {
      expect(renderedModesByMount.slice(beforeDocBCount).some((r) => r.cloudDocId === 'doc-b')).toBe(true);
    });
    const docBFirstRenders = renderedModesByMount.slice(beforeDocBCount).filter((r) => r.cloudDocId === 'doc-b');
    expect(docBFirstRenders[0]?.mode).toBe('view');
    expect(docBFirstRenders.every((r) => r.mode === 'view')).toBe(true);

    // Toggle Doc B to edit, close preview, reopen Doc B -> frame 0 MUST be 'view'
    fireEvent.click(await view.findByTestId('cloud-docs-mobile-mode-edit'));
    await waitFor(() => {
      expect(view.getByTestId('mock-oo-mode-probe').getAttribute('data-mode')).toBe('edit');
    });
    fireEvent.click(view.getByTestId('cloud-docs-preview-back'));
    await waitFor(() => {
      expect(view.queryByTestId('mock-oo-mode-probe')).toBeNull();
    });
    const beforeReopenCount = renderedModesByMount.length;
    fireEvent.click(await view.findByText('Beta.docx'));
    await waitFor(() => {
      expect(renderedModesByMount.slice(beforeReopenCount).some((r) => r.cloudDocId === 'doc-b')).toBe(true);
    });
    const reopenRenders = renderedModesByMount.slice(beforeReopenCount).filter((r) => r.cloudDocId === 'doc-b');
    expect(reopenRenders[0]?.mode).toBe('view');
    expect(reopenRenders.every((r) => r.mode === 'view')).toBe(true);

    // Toggle edit, go back, switch account via real account switcher pill, open same doc ID -> frame 0 MUST be 'view'
    fireEvent.click(await view.findByTestId('cloud-docs-mobile-mode-edit'));
    await waitFor(() => {
      expect(view.getByTestId('mock-oo-mode-probe').getAttribute('data-mode')).toBe('edit');
    });
    fireEvent.click(view.getByTestId('cloud-docs-preview-back'));
    fireEvent.click(await view.findByTestId('cloud-docs-account-pill-acct-2'));
    const beforeAcctSwitch = renderedModesByMount.length;
    fireEvent.click(await view.findByText('Beta.docx'));
    await waitFor(() => {
      expect(renderedModesByMount.slice(beforeAcctSwitch).some((r) => r.cloudDocId === 'doc-b' && r.accountUserId === 'acct-2')).toBe(true);
    });
    const acct2Renders = renderedModesByMount.slice(beforeAcctSwitch).filter((r) => r.cloudDocId === 'doc-b' && r.accountUserId === 'acct-2');
    expect(acct2Renders[0]?.mode).toBe('view');
    expect(acct2Renders.every((r) => r.mode === 'view')).toBe(true);

    // Read-only doc stays locked at view even if onModeChange('edit') is invoked directly
    view.rerender(
      <CloudDocsPanel
        initialTab="my_docs"
        docRequest={{ docId: 'doc-ro', seq: 4 }}
        companionAccounts={companions}
      />,
    );
    await waitFor(() => {
      expect(view.getByTestId('mock-oo-mode-probe').getAttribute('data-cloud-doc-id')).toBe('doc-ro');
    });
    const roEntry = [...renderedModesByMount].reverse().find((r) => r.cloudDocId === 'doc-ro');
    act(() => {
      roEntry?.onModeChange?.('edit');
    });
    expect(view.getByTestId('mock-oo-mode-probe').getAttribute('data-mode')).toBe('view');
  });
});
