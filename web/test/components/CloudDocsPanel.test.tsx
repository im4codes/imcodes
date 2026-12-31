/**
 * @vitest-environment jsdom
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { h } from 'preact';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import type {
  CloudDocFolder,
  CloudDocItem,
  CloudDocShareRecord,
  CloudDocTeamOption,
  RecentDocumentItem,
  SharedCloudDocItem,
  SharedCloudFolderItem,
} from '@shared/cloud-docs.js';

const mockTranslate = (key: string, fallbackOrVars?: string | Record<string, unknown>, vars?: Record<string, unknown>) => {
  if (typeof fallbackOrVars === 'string') {
    if (!vars) return fallbackOrVars;
    return Object.entries(vars).reduce(
      (acc, [k, v]) => acc.replace(new RegExp(`\\{\\{${k}\\}\\}`, 'g'), String(v)),
      fallbackOrVars,
    );
  }
  return fallbackOrVars ? `${key}:${JSON.stringify(fallbackOrVars)}` : key;
};

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: mockTranslate,
  }),
}));

import { useEffect } from 'preact/hooks';
const officePreviewPropsSpy = vi.fn();
let mockOfficePreviewIframeSrc: string | null = null;
const mockOfficePreviewFullscreenSpies: Array<ReturnType<typeof vi.fn>> = [];
let mockOfficePreviewSimulateControlsLifecycle = false;
vi.mock('../../src/components/OfficePreview.js', () => ({
  default: (props: Record<string, unknown>) => {
    officePreviewPropsSpy(props);
    useEffect(() => {
      if (!mockOfficePreviewSimulateControlsLifecycle) return;
      const toggleFullscreen = vi.fn();
      mockOfficePreviewFullscreenSpies.push(toggleFullscreen);
      const handleRef = props.controlsHandleRef as { current: { toggleFullscreen: () => void; fallbackLocal: () => void } | null } | undefined;
      const onState = props.onEmbeddedControlsStateChange as ((state: Record<string, unknown> | null) => void) | undefined;
      const handle = { toggleFullscreen, fallbackLocal: vi.fn() };
      if (handleRef) handleRef.current = handle;
      onState?.({
        canEdit: true,
        mode: (props.mode as string) ?? 'edit',
        engine: 'onlyoffice',
        canFallbackLocal: true,
        isFullscreen: false,
      });
      return () => {
        if (handleRef && handleRef.current === handle) handleRef.current = null;
        onState?.(null);
      };
    }, []);
    return (
      <div
        data-testid="mock-office-preview"
        data-cloud-doc-id={String(props.cloudDocId ?? '')}
        data-path={String(props.path ?? '')}
        data-read-only={String(Boolean(props.readOnly))}
        data-has-src-url={String(Boolean(props.srcUrl))}
        data-initial-mode={String(props.initialMode ?? '')}
      >
        {mockOfficePreviewIframeSrc ? (
          <iframe data-testid="mock-office-iframe" src={mockOfficePreviewIframeSrc} />
        ) : null}
      </div>
    );
  },
}));

const mainChatFloatSpy = vi.fn();
vi.mock('../../src/components/CloudDocsMainChatFloat.js', () => ({
  CloudDocsMainChatFloat: (props: { mainChat: unknown; activePreviewQuote?: unknown; heightStorageKey?: string }) => {
    mainChatFloatSpy(props);
    return (
      <div
        data-testid="mock-cloud-docs-main-chat-float"
        data-active-quote={props.activePreviewQuote ? JSON.stringify(props.activePreviewQuote) : ''}
        data-height-storage-key={props.heightStorageKey ?? ''}
      />
    );
  },
}));

const listCloudDocsApiMock = vi.fn();
const listCloudDocTeamsApiMock = vi.fn();
const listCloudDocSharesApiMock = vi.fn();
const upsertCloudDocShareApiMock = vi.fn();
const revokeCloudDocShareApiMock = vi.fn();
const createCloudDocFolderApiMock = vi.fn();
const updateCloudDocFolderApiMock = vi.fn();
const deleteCloudDocFolderApiMock = vi.fn();
const createBlankCloudDocApiMock = vi.fn();
const uploadCloudDocApiMock = vi.fn();
const updateCloudDocApiMock = vi.fn();
const deleteCloudDocApiMock = vi.fn();
const downloadCloudDocApiMock = vi.fn();
const generateCloudDocSummaryApiMock = vi.fn();
const generateCloudDocFolderSummariesApiMock = vi.fn();
const listRecentDocumentsApiMock = vi.fn();
const recordRecentDocumentApiMock = vi.fn();
const deleteRecentDocumentApiMock = vi.fn();

vi.mock('../../src/api.js', () => ({
  ApiError: class ApiError extends Error {
    status: number;
    code?: string;
    constructor(status: number, body?: { error?: string; code?: string }) {
      super(body?.error || `HTTP ${status}`);
      this.status = status;
      this.code = body?.code;
    }
  },
  listCloudDocsApi: (...args: unknown[]) => listCloudDocsApiMock(...args),
  listCloudDocTeamsApi: (...args: unknown[]) => listCloudDocTeamsApiMock(...args),
  listCloudDocSharesApi: (...args: unknown[]) => listCloudDocSharesApiMock(...args),
  upsertCloudDocShareApi: (...args: unknown[]) => upsertCloudDocShareApiMock(...args),
  revokeCloudDocShareApi: (...args: unknown[]) => revokeCloudDocShareApiMock(...args),
  createCloudDocFolderApi: (...args: unknown[]) => createCloudDocFolderApiMock(...args),
  updateCloudDocFolderApi: (...args: unknown[]) => updateCloudDocFolderApiMock(...args),
  deleteCloudDocFolderApi: (...args: unknown[]) => deleteCloudDocFolderApiMock(...args),
  createBlankCloudDocApi: (...args: unknown[]) => createBlankCloudDocApiMock(...args),
  uploadCloudDocApi: (...args: unknown[]) => uploadCloudDocApiMock(...args),
  updateCloudDocApi: (...args: unknown[]) => updateCloudDocApiMock(...args),
  deleteCloudDocApi: (...args: unknown[]) => deleteCloudDocApiMock(...args),
  downloadCloudDocApi: (...args: unknown[]) => downloadCloudDocApiMock(...args),
  generateCloudDocSummaryApi: (...args: unknown[]) => generateCloudDocSummaryApiMock(...args),
  generateCloudDocFolderSummariesApi: (...args: unknown[]) => generateCloudDocFolderSummariesApiMock(...args),
  getCloudDocDownloadUrl: (docId: string, inline?: boolean) =>
    `/api/cloud-docs/docs/${encodeURIComponent(docId)}/download${inline ? '?inline=1' : ''}`,
  listRecentDocumentsApi: (...args: unknown[]) => listRecentDocumentsApiMock(...args),
  recordRecentDocumentApi: (...args: unknown[]) => recordRecentDocumentApiMock(...args),
  deleteRecentDocumentApi: (...args: unknown[]) => deleteRecentDocumentApiMock(...args),
}));

import { CloudDocsPanel, buildUniqueAutoDocName, clampCloudDocsContextMenuPosition } from '../../src/components/CloudDocsPanel.js';
import { readStylesheetWithImports } from '../helpers/read-css.js';
const __dirname = dirname(fileURLToPath(import.meta.url));
const stylesPath = resolve(__dirname, '../../src/styles.css');

function makeDoc(overrides: Partial<CloudDocItem> = {}): CloudDocItem {
  return {
    id: 'doc-1',
    folderId: null,
    name: 'quarterly.docx',
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    sizeBytes: 2048,
    docVersion: 1,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_100_000,
    ...overrides,
  };
}

function makeFolder(overrides: Partial<CloudDocFolder> = {}): CloudDocFolder {
  return {
    id: 'fld-1',
    parentId: null,
    name: 'Finance',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_100_000,
    ...overrides,
  };
}

function makeTeam(overrides: Partial<CloudDocTeamOption> = {}): CloudDocTeamOption {
  return {
    id: 'team-1',
    name: 'Production Nodes',
    memberRole: 'owner',
    ...overrides,
  };
}

describe('CloudDocsPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listCloudDocsApiMock.mockResolvedValue({
      folders: [makeFolder()],
      docs: [makeDoc()],
      sharedFolders: [],
      sharedDocs: [],
    });
    listRecentDocumentsApiMock.mockResolvedValue({ items: [] });
    listCloudDocTeamsApiMock.mockResolvedValue({ teams: [makeTeam()] });
    listCloudDocSharesApiMock.mockResolvedValue({ shares: [] });
  });

  afterEach(() => {
    cleanup();
  });

  it('switches tabs and creates folder and blank docx document', async () => {
    const createdFolder = makeFolder({ id: 'fld-2', name: 'HR Specs' });
    const createdDoc = makeDoc({ id: 'doc-2', name: 'Onboarding.docx' });
    const currentFolders = [makeFolder()];
    const currentDocs = [makeDoc()];
    listCloudDocsApiMock.mockImplementation(async () => ({
      folders: [...currentFolders],
      docs: [...currentDocs],
      sharedFolders: [],
      sharedDocs: [],
    }));
    createCloudDocFolderApiMock.mockImplementationOnce(async () => {
      currentFolders.push(createdFolder);
      return { folder: createdFolder };
    });
    createBlankCloudDocApiMock.mockImplementationOnce(async () => {
      currentDocs.push(createdDoc);
      return { doc: createdDoc };
    });

    render(<CloudDocsPanel initialTab="recent" />);

    await waitFor(() => {
      expect(screen.getByTestId('cloud-docs-recent-empty')).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId('cloud-docs-tab-my-docs'));
    await waitFor(() => {
      expect(screen.getByTestId('cloud-folder-row-fld-1')).toBeTruthy();
      expect(screen.getByTestId('cloud-doc-row-doc-1')).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId('cloud-docs-new-folder-btn'));
    const folderInput = screen.getByTestId('cloud-docs-new-folder-input');
    fireEvent.input(folderInput, {
      target: { value: 'HR Specs' },
    });
    fireEvent.submit(folderInput.closest('form')!);

    await waitFor(() => {
      expect(createCloudDocFolderApiMock).toHaveBeenCalledWith({
        name: 'HR Specs',
        parentId: null,
      });
      expect(screen.getByTestId('cloud-folder-row-fld-2')).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId('cloud-docs-new-docx-btn'));

    await waitFor(() => {
      expect(createBlankCloudDocApiMock).toHaveBeenCalledWith({
        type: 'docx',
        name: 'Untitled document.docx',
        folderId: null,
      });
      const preview = screen.getByTestId('mock-office-preview');
      expect(preview.getAttribute('data-cloud-doc-id')).toBe('doc-2');
      expect(preview.getAttribute('data-read-only')).toBe('false');
      expect((screen.getByTestId('cloud-docs-preview-title-input') as HTMLInputElement).value).toBe('Onboarding.docx');
    });

    fireEvent.click(screen.getByTestId('cloud-docs-preview-back'));
    await waitFor(() => {
      expect(screen.getByTestId('cloud-doc-row-doc-2')).toBeTruthy();
    });
  });

  it('manages global controlled-node team and user shares inline and revokes them', async () => {
    const shareTeamRecord: CloudDocShareRecord = {
      id: 'share-1',
      targetKind: 'doc',
      targetId: 'doc-1',
      shareMode: 'team',
      targetTeamId: 'team-1',
      targetTeamName: 'Production Nodes',
      targetUserId: null,
      targetUserUsername: null,
      targetUserName: null,
      role: 'editor',
      allowDownload: true,
      createdAt: 1_700_000_200_000,
    };
    const shareUserRecord: CloudDocShareRecord = {
      id: 'share-2',
      targetKind: 'doc',
      targetId: 'doc-1',
      shareMode: 'user',
      targetTeamId: null,
      targetTeamName: null,
      targetUserId: 'usr-bob',
      targetUserUsername: 'bob',
      targetUserName: 'Bob',
      role: 'viewer',
      allowDownload: false,
      createdAt: 1_700_000_250_000,
    };

    const currentShares: CloudDocShareRecord[] = [];
    listCloudDocSharesApiMock.mockImplementation(async () => ({ shares: [...currentShares] }));
    upsertCloudDocShareApiMock
      .mockImplementationOnce(async () => {
        currentShares.push(shareTeamRecord);
        return { share: shareTeamRecord };
      })
      .mockImplementationOnce(async () => {
        currentShares.push(shareUserRecord);
        return { share: shareUserRecord };
      });
    revokeCloudDocShareApiMock.mockImplementationOnce(async (shareId: string) => {
      const idx = currentShares.findIndex((s) => s.id === shareId);
      if (idx >= 0) currentShares.splice(idx, 1);
      return { ok: true };
    });

    render(<CloudDocsPanel initialTab="my_docs" />);
    await waitFor(() => {
      expect(screen.getByTestId('share-cloud-doc-doc-1')).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId('share-cloud-doc-doc-1'));
    await waitFor(() => {
      expect(screen.getByTestId('cloud-docs-share-panel')).toBeTruthy();
      expect(screen.getByTestId('cloud-docs-share-team-select')).toBeTruthy();
    });

    const roleSelect = screen.getByTestId('cloud-docs-share-role-select') as HTMLSelectElement;
    fireEvent.change(roleSelect, { target: { value: 'editor' } });
    await waitFor(() => {
      expect((screen.getByTestId('cloud-docs-share-role-select') as HTMLSelectElement).value).toBe('editor');
    });
    fireEvent.submit(roleSelect.closest('form')!);

    await waitFor(() => {
      expect(upsertCloudDocShareApiMock).toHaveBeenCalledWith(
        {
          targetKind: 'doc',
          targetId: 'doc-1',
          shareMode: 'team',
          targetTeamId: 'team-1',
          targetUsername: undefined,
          role: 'editor',
          allowDownload: true,
        },
        expect.any(AbortSignal),
      );
      expect(screen.getByTestId('cloud-doc-share-item-share-1')).toBeTruthy();
    });

    const modeSelect = screen.getByTestId('cloud-docs-share-mode-select') as HTMLSelectElement;
    fireEvent.change(modeSelect, { target: { value: 'user' } });
    const userInput = await screen.findByTestId('cloud-docs-share-user-input');
    fireEvent.input(userInput, {
      target: { value: 'bob' },
    });
    const roleSelect2 = screen.getByTestId('cloud-docs-share-role-select') as HTMLSelectElement;
    fireEvent.change(roleSelect2, { target: { value: 'viewer' } });
    const dlCheckbox = screen.getByTestId('cloud-docs-share-download-checkbox') as HTMLInputElement;
    fireEvent.change(dlCheckbox, { target: { checked: false } });
    await waitFor(() => {
      expect((screen.getByTestId('cloud-docs-share-user-input') as HTMLInputElement).value).toBe('bob');
      expect((screen.getByTestId('cloud-docs-share-download-checkbox') as HTMLInputElement).checked).toBe(false);
    });
    fireEvent.submit(userInput.closest('form')!);

    await waitFor(() => {
      expect(upsertCloudDocShareApiMock).toHaveBeenLastCalledWith(
        {
          targetKind: 'doc',
          targetId: 'doc-1',
          shareMode: 'user',
          targetTeamId: undefined,
          targetUsername: 'bob',
          role: 'viewer',
          allowDownload: false,
        },
        expect.any(AbortSignal),
      );
      expect(screen.getByTestId('cloud-doc-share-item-share-2')).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId('revoke-cloud-share-share-1'));
    await waitFor(() => {
      expect(revokeCloudDocShareApiMock).toHaveBeenCalledWith('share-1', expect.any(AbortSignal));
      expect(screen.queryByTestId('cloud-doc-share-item-share-1')).toBeNull();
    });
  });

  it('enforces viewer readOnly and allowDownload=false in Shared tab and OfficePreview stage', async () => {
    const sharedFolder: SharedCloudFolderItem = {
      id: 'sfld-1',
      parentId: null,
      name: 'Shared Specs',
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_100_000,
      ownerName: 'Alice',
      role: 'viewer',
      allowDownload: true,
    };
    const restrictedSharedDoc: SharedCloudDocItem = {
      id: 'sdoc-1',
      folderId: null,
      name: 'locked-budget.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      sizeBytes: 4096,
      docVersion: 3,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_100_000,
      ownerName: 'Alice',
      role: 'viewer',
      allowDownload: false,
    };

    listCloudDocsApiMock.mockResolvedValue({
      folders: [],
      docs: [],
      sharedFolders: [sharedFolder],
      sharedDocs: [restrictedSharedDoc],
    });

    render(<CloudDocsPanel initialTab="shared" />);
    await waitFor(() => {
      expect(screen.getByTestId('shared-cloud-folder-row-sfld-1')).toBeTruthy();
      expect(screen.getByTestId('shared-cloud-doc-row-sdoc-1')).toBeTruthy();
    });

    // Download link must NOT render when allowDownload=false
    expect(screen.queryByTestId('download-shared-doc-sdoc-1')).toBeNull();

    // Open preview and verify readOnly=true and srcUrl=undefined (no download button)
    const rowMain = screen.getByTestId('shared-cloud-doc-row-sdoc-1').querySelector('button.cloud-docs-row-main');
    expect(rowMain).toBeTruthy();
    fireEvent.click(rowMain!);

    await waitFor(() => {
      const preview = screen.getByTestId('mock-office-preview');
      expect(preview.getAttribute('data-cloud-doc-id')).toBe('sdoc-1');
      expect(preview.getAttribute('data-read-only')).toBe('true');
      expect(preview.getAttribute('data-has-src-url')).toBe('false');
      expect(preview.getAttribute('data-initial-mode')).toBe('view');
    });
    expect(screen.queryByTestId('cloud-docs-preview-download')).toBeNull();
  });

  it('shows blocked notice for inaccessible recent item and allows removing it', async () => {
    const blockedRecent: RecentDocumentItem = {
      id: 'rec-1',
      sourceType: 'server_file',
      sourceKey: 'server_file:srv-1:/secret.docx',
      title: 'secret.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      serverId: 'srv-1',
      serverName: 'Node A',
      sessionName: null,
      filePath: '/secret.docx',
      cloudDocId: null,
      lastOpenedAt: 1_700_000_500_000,
      accessible: false,
      accessReason: 'access_denied',
    };
    listRecentDocumentsApiMock.mockResolvedValueOnce({ items: [blockedRecent] });
    deleteRecentDocumentApiMock.mockResolvedValueOnce({ ok: true });

    render(<CloudDocsPanel initialTab="recent" />);
    await waitFor(() => {
      expect(screen.getByTestId('recent-doc-row-rec-1')).toBeTruthy();
    });

    const rowMain = screen.getByTestId('recent-doc-row-rec-1').querySelector('button.cloud-docs-row-main');
    fireEvent.click(rowMain!);

    await waitFor(() => {
      expect(screen.getByTestId('cloud-docs-recent-blocked')).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId('cloud-docs-remove-blocked-recent'));
    await waitFor(() => {
      expect(deleteRecentDocumentApiMock).toHaveBeenCalledWith('rec-1');
      expect(screen.queryByTestId('recent-doc-row-rec-1')).toBeNull();
    });
  });

  it('handles late async response after unmount without throwing or leaking state', async () => {
    let resolveDocs!: (v: unknown) => void;
    let resolveRecent!: (v: unknown) => void;
    listCloudDocsApiMock.mockImplementationOnce(
      () => new Promise((resolve) => { resolveDocs = resolve; }),
    );
    listRecentDocumentsApiMock.mockImplementationOnce(
      () => new Promise((resolve) => { resolveRecent = resolve; }),
    );

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { unmount } = render(<CloudDocsPanel initialTab="recent" />);
    unmount();

    resolveDocs({ folders: [], docs: [makeDoc()], sharedFolders: [], sharedDocs: [] });
    resolveRecent({ items: [] });
    await Promise.resolve();
    await Promise.resolve();

    expect(errSpy).not.toHaveBeenCalled();
    errSpy.mockRestore();
  });

  it('keeps narrow-screen mobile remote desktop group and cloud docs responsive styles defined', () => {
    const css = readStylesheetWithImports(stylesPath);
    expect(css).toContain('.mobile-remote-desktop-group');
    expect(css).toContain('@media (max-width: 420px)');
    expect(css).toContain('.cloud-docs-panel');
    expect(css).toContain('.cloud-docs-share-form');
  });

  it('uses ticket-based downloadCloudDocApi across My Docs, Shared Docs, and Preview header without raw cookie anchors', async () => {
    downloadCloudDocApiMock.mockResolvedValue(undefined);
    const sharedDoc: SharedCloudDocItem = {
      id: 'sdoc-dl',
      folderId: null,
      name: 'shared-report.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      sizeBytes: 2048,
      docVersion: 1,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_100_000,
      ownerName: 'Alice',
      role: 'viewer',
      allowDownload: true,
    };
    listCloudDocsApiMock.mockResolvedValue({
      folders: [],
      docs: [makeDoc()],
      sharedFolders: [],
      sharedDocs: [sharedDoc],
    });

    const view = render(<CloudDocsPanel initialTab="my_docs" />);
    await waitFor(() => expect(screen.getByTestId('download-cloud-doc-doc-1')).toBeTruthy());
    expect(view.container.querySelector('a[href*="/download"]')).toBeNull();

    fireEvent.click(screen.getByTestId('download-cloud-doc-doc-1'));
    await waitFor(() => expect(downloadCloudDocApiMock).toHaveBeenCalledWith('doc-1', 'quarterly.docx'));

    fireEvent.click(screen.getByTestId('cloud-docs-tab-shared'));
    await waitFor(() => expect(screen.getByTestId('download-shared-doc-sdoc-dl')).toBeTruthy());
    fireEvent.click(screen.getByTestId('download-shared-doc-sdoc-dl'));
    await waitFor(() => expect(downloadCloudDocApiMock).toHaveBeenCalledWith('sdoc-dl', 'shared-report.docx'));

    // Open preview -> OfficePreview receives NO raw /api/cloud-docs/:id/download srcUrl, header uses ticket button
    fireEvent.click(screen.getByTestId('shared-cloud-doc-row-sdoc-dl').querySelector('button.cloud-docs-row-main')!);
    await waitFor(() => {
      const preview = screen.getByTestId('mock-office-preview');
      expect(preview.getAttribute('data-has-src-url')).toBe('false');
      expect(screen.getByTestId('cloud-docs-preview-download')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId('cloud-docs-preview-download'));
    await waitFor(() => expect(downloadCloudDocApiMock).toHaveBeenCalledWith('sdoc-dl', 'shared-report.docx'));
  });

  it('suppresses error banner when downloadCloudDocApi cancels via AbortError while surfacing real failures', async () => {
    listCloudDocsApiMock.mockResolvedValue({
      folders: [],
      docs: [makeDoc()],
      sharedFolders: [],
      sharedDocs: [],
    });

    const view = render(<CloudDocsPanel initialTab="my_docs" />);
    await waitFor(() => expect(screen.getByTestId('download-cloud-doc-doc-1')).toBeTruthy());

    downloadCloudDocApiMock.mockRejectedValueOnce(new DOMException('Aborted', 'AbortError'));
    fireEvent.click(screen.getByTestId('download-cloud-doc-doc-1'));
    await waitFor(() => expect(downloadCloudDocApiMock).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('cloud-docs-error')).toBeNull();

    downloadCloudDocApiMock.mockRejectedValueOnce(new Error('Disk full'));
    fireEvent.click(screen.getByTestId('download-cloud-doc-doc-1'));
    await waitFor(() => expect(screen.getByTestId('cloud-docs-error').textContent).toContain('Disk full'));
  });

  it('drops stale share dialog responses & in-flight revokes when switching targets or closing dialog', async () => {
    const docA = makeDoc({ id: 'doc-a', name: 'DocA.docx' });
    const docB = makeDoc({ id: 'doc-b', name: 'DocB.docx' });
    const shareA: CloudDocShareRecord = {
      id: 'share-a',
      targetKind: 'doc',
      targetId: 'doc-a',
      shareMode: 'user',
      targetTeamId: null,
      targetTeamName: null,
      targetUserId: 'usr-a',
      targetUserUsername: 'alice',
      targetUserName: 'Alice',
      role: 'viewer',
      allowDownload: true,
      createdAt: 1_700_000_000_000,
    };
    const shareB: CloudDocShareRecord = {
      id: 'share-b',
      targetKind: 'doc',
      targetId: 'doc-b',
      shareMode: 'user',
      targetTeamId: null,
      targetTeamName: null,
      targetUserId: 'usr-b',
      targetUserUsername: 'bob',
      targetUserName: 'Bob',
      role: 'editor',
      allowDownload: true,
      createdAt: 1_700_000_100_000,
    };

    listCloudDocsApiMock.mockResolvedValue({
      folders: [],
      docs: [docA, docB],
      sharedFolders: [],
      sharedDocs: [],
    });

    let rejectSlowA!: (err: Error) => void;
    let signalA: AbortSignal | undefined;
    let resolveRevokeA!: (v: { ok: boolean }) => void;

    listCloudDocSharesApiMock.mockImplementation(async (_kind: string, id: string, signal?: AbortSignal) => {
      if (id === 'doc-a') {
        signalA = signal;
        return new Promise((_resolve, reject) => { rejectSlowA = reject; });
      }
      return { shares: [shareB] };
    });

    render(<CloudDocsPanel initialTab="my_docs" />);
    await waitFor(() => expect(screen.getByTestId('share-cloud-doc-doc-a')).toBeTruthy());

    // 1. Open share for A (slow), immediately switch to B (fast)
    fireEvent.click(screen.getByTestId('share-cloud-doc-doc-a'));
    fireEvent.click(screen.getByTestId('share-cloud-doc-doc-b'));

    await waitFor(() => expect(screen.getByTestId('cloud-doc-share-item-share-b')).toBeTruthy());
    expect(signalA?.aborted).toBe(true);

    // Late rejection from A must NOT clobber B's panel with an error or list
    rejectSlowA(new Error('late failure from doc-a'));
    await Promise.resolve();
    await Promise.resolve();
    expect(screen.queryByTestId('cloud-docs-error')).toBeNull();
    expect(screen.getByTestId('cloud-doc-share-item-share-b')).toBeTruthy();

    // 2. Slow revoke on B -> close dialog -> reopen A -> late revoke settles without mutating new dialog state
    revokeCloudDocShareApiMock.mockImplementationOnce(
      () => new Promise<{ ok: boolean }>((resolve) => { resolveRevokeA = resolve; }),
    );
    fireEvent.click(screen.getByTestId('revoke-cloud-share-share-b'));
    fireEvent.click(screen.getByTestId('cloud-docs-share-close'));
    listCloudDocSharesApiMock.mockImplementationOnce(async () => ({ shares: [shareA] }));
    fireEvent.click(screen.getByTestId('share-cloud-doc-doc-a'));
    await waitFor(() => expect(screen.getByTestId('cloud-doc-share-item-share-a')).toBeTruthy());

    resolveRevokeA({ ok: true });
    await Promise.resolve();
    await Promise.resolve();
    expect(screen.getByTestId('cloud-doc-share-item-share-a')).toBeTruthy();
    expect((screen.getByTestId('revoke-cloud-share-share-a') as HTMLButtonElement).disabled).toBe(false);
  });

  it('blocks opening offline server_file recent items into OfficePreview and shows refresh/remove notice', async () => {
    const offlineRecent: RecentDocumentItem = {
      id: 'rec-offline',
      sourceKind: 'server_file',
      sourceType: 'server_file',
      sourceKey: 'server_file:srv-off:/docs/plan.docx',
      title: 'plan.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      serverId: 'srv-off',
      serverName: 'Edge Node',
      serverOnline: false,
      sessionName: null,
      filePath: '/docs/plan.docx',
      cloudDocId: null,
      lastOpenedAt: 1_700_000_600_000,
      openCount: 1,
      accessible: true,
      accessReason: 'server_offline',
    };
    listRecentDocumentsApiMock.mockResolvedValue({ items: [offlineRecent] });

    render(<CloudDocsPanel initialTab="recent" />);
    await waitFor(() => expect(screen.getByTestId('recent-doc-row-rec-offline')).toBeTruthy());

    fireEvent.click(screen.getByTestId('recent-doc-row-rec-offline').querySelector('button.cloud-docs-row-main')!);
    await waitFor(() => {
      expect(screen.getByTestId('cloud-docs-recent-blocked')).toBeTruthy();
      expect(screen.getByTestId('cloud-docs-refresh-blocked-recent')).toBeTruthy();
      expect(screen.getByTestId('cloud-docs-remove-blocked-recent')).toBeTruthy();
    });
    expect(screen.queryByTestId('mock-office-preview')).toBeNull();
  });

  it('auto-numbers 1-click blank docs and supports Google Docs style inline preview rename with Enter/Escape', async () => {
    const existingUntitled = makeDoc({
      id: 'doc-untitled-1',
      name: 'Untitled document.docx',
    });
    const createdDoc = makeDoc({
      id: 'doc-untitled-2',
      name: 'Untitled document 2.docx',
      updatedAt: 1_700_000_900_000,
    });
    const docs = [existingUntitled];
    listCloudDocsApiMock.mockImplementation(async () => ({
      folders: [],
      docs: [...docs],
      sharedFolders: [],
      sharedDocs: [],
    }));
    createBlankCloudDocApiMock.mockImplementationOnce(async () => {
      docs.push(createdDoc);
      return { doc: createdDoc };
    });
    updateCloudDocApiMock.mockImplementationOnce(async (_id: string, body: { name?: string }) => ({
      doc: { ...createdDoc, name: body.name ?? createdDoc.name },
    }));

    render(<CloudDocsPanel initialTab="my_docs" />);
    await waitFor(() => expect(screen.getByTestId('cloud-doc-row-doc-untitled-1')).toBeTruthy());

    fireEvent.click(screen.getByTestId('cloud-docs-new-docx-btn'));
    await waitFor(() => {
      expect(createBlankCloudDocApiMock).toHaveBeenCalledWith({
        type: 'docx',
        name: 'Untitled document 2.docx',
        folderId: null,
      });
      expect(screen.getByTestId('mock-office-preview').getAttribute('data-cloud-doc-id')).toBe('doc-untitled-2');
    });

    const titleInput = screen.getByTestId('cloud-docs-preview-title-input') as HTMLInputElement;
    expect(titleInput.value).toBe('Untitled document 2.docx');

    // Escape reverts unsaved edit without calling API
    fireEvent.input(titleInput, { target: { value: 'Temp Draft' } });
    fireEvent.keyDown(titleInput, { key: 'Escape' });
    expect(titleInput.value).toBe('Untitled document 2.docx');
    expect(updateCloudDocApiMock).not.toHaveBeenCalled();

    // Enter commits with extension preserved
    fireEvent.input(titleInput, { target: { value: 'Q4 Plan' } });
    fireEvent.keyDown(titleInput, { key: 'Enter' });
    await waitFor(() => {
      expect(updateCloudDocApiMock).toHaveBeenCalledWith('doc-untitled-2', { name: 'Q4 Plan.docx' });
      expect(screen.getByTestId('cloud-docs-preview-saved')).toBeTruthy();
      expect((screen.getByTestId('cloud-docs-preview-title-input') as HTMLInputElement).value).toBe('Q4 Plan.docx');
    });
  });

  it('supports grid/list view toggle, type filter, overflow menu actions, and Share modal Escape dismissal', async () => {
    const docWord = makeDoc({ id: 'doc-word', name: 'Alpha.docx', ext: 'docx', updatedAt: 1_700_000_100_000 });
    const docCell = makeDoc({
      id: 'doc-cell',
      name: 'Budget.xlsx',
      ext: 'xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      updatedAt: 1_700_000_500_000,
    });
    listCloudDocsApiMock.mockResolvedValue({
      folders: [],
      docs: [docWord, docCell],
      sharedFolders: [],
      sharedDocs: [],
    });
    deleteCloudDocApiMock.mockResolvedValue({ ok: true });

    render(<CloudDocsPanel initialTab="my_docs" />);
    await waitFor(() => {
      expect(screen.getByTestId('cloud-doc-row-doc-word')).toBeTruthy();
      expect(screen.getByTestId('cloud-doc-row-doc-cell')).toBeTruthy();
    });

    // Switch to grid view and back to list
    fireEvent.click(screen.getByTestId('cloud-docs-view-grid'));
    await waitFor(() => expect(screen.getByTestId('cloud-docs-my-docs-list').className).toContain('cloud-docs-grid'));
    fireEvent.click(screen.getByTestId('cloud-docs-view-list'));
    await waitFor(() => expect(screen.getByTestId('cloud-docs-my-docs-list').className).toContain('cloud-docs-list'));

    // Type filter narrows visible docs
    fireEvent.change(screen.getByTestId('cloud-docs-type-filter'), { target: { value: 'cell' } });
    await waitFor(() => {
      expect(screen.queryByTestId('cloud-doc-row-doc-word')).toBeNull();
      expect(screen.getByTestId('cloud-doc-row-doc-cell')).toBeTruthy();
    });

    fireEvent.change(screen.getByTestId('cloud-docs-type-filter'), { target: { value: 'all' } });
    await waitFor(() => expect(screen.getByTestId('cloud-doc-row-doc-word')).toBeTruthy());

    // Overflow menu reveals delete button cleanly
    fireEvent.click(screen.getByTestId('cloud-doc-more-doc-word'));
    await waitFor(() => expect(screen.getByTestId('cloud-docs-row-menu')).toBeTruthy());
    expect(screen.getByTestId('rename-cloud-doc-doc-word')).toBeTruthy();
    expect(screen.getByTestId('move-cloud-doc-doc-word')).toBeTruthy();
    fireEvent.click(screen.getByTestId('delete-cloud-doc-doc-word'));
    await waitFor(() => expect(screen.getByTestId('cloud-docs-confirm-delete-btn')).toBeTruthy());
    fireEvent.click(screen.getByTestId('cloud-docs-confirm-delete-btn'));
    await waitFor(() => expect(deleteCloudDocApiMock).toHaveBeenCalledWith('doc-word'));

    // Open preview and trigger elevated Share dialog, then close via Escape
    const cellRow = await screen.findByTestId('cloud-doc-row-doc-cell');
    fireEvent.click(cellRow.querySelector('button.cloud-docs-row-main')!);
    await waitFor(() => expect(screen.getByTestId('cloud-docs-preview-share')).toBeTruthy());
    fireEvent.click(screen.getByTestId('cloud-docs-preview-share'));
    await waitFor(() => expect(screen.getByTestId('cloud-docs-share-panel')).toBeTruthy());
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('cloud-docs-share-panel')).toBeNull());
  });

  it('handles drag-and-drop file upload with extension validation', async () => {
    uploadCloudDocApiMock.mockResolvedValue({ doc: makeDoc({ id: 'doc-pdf', name: 'Spec.pdf', ext: 'pdf', mimeType: 'application/pdf' }) });

    render(<CloudDocsPanel initialTab="my_docs" />);
    await waitFor(() => expect(screen.getByTestId('cloud-docs-my-docs-list')).toBeTruthy());

    const body = screen.getByTestId('cloud-docs-panel').querySelector('.cloud-docs-body')!;
    const badFile = new File(['abc'], 'malware.exe', { type: 'application/octet-stream' });
    fireEvent.drop(body, { dataTransfer: { files: [badFile] } });
    await waitFor(() => expect(screen.getByTestId('cloud-docs-error')).toBeTruthy());
    expect(uploadCloudDocApiMock).not.toHaveBeenCalled();

    const pdfFile = new File(['%PDF'], 'Spec.pdf', { type: 'application/pdf' });
    fireEvent.drop(body, { dataTransfer: { files: [pdfFile] } });
    await waitFor(() => expect(uploadCloudDocApiMock).toHaveBeenCalledWith(pdfFile, { folderId: null }));
  });

  it('serializes concurrent preview title renames without losing newer edits and isolates background ACKs across doc switches', async () => {
    const deferred = <T,>() => {
      let resolve!: (v: T) => void;
      let reject!: (err: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };
    const docA = makeDoc({ id: 'doc-a', name: 'A.docx' });
    const docB = makeDoc({ id: 'doc-b', name: 'B.docx' });
    listCloudDocsApiMock.mockResolvedValue({
      folders: [],
      docs: [docA, docB],
      sharedFolders: [],
      sharedDocs: [],
    });

    const first = deferred<{ doc: CloudDocItem }>();
    const second = deferred<{ doc: CloudDocItem }>();
    updateCloudDocApiMock
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);

    render(<CloudDocsPanel initialTab="my_docs" />);
    const rowA = await screen.findByTestId('cloud-doc-row-doc-a');
    fireEvent.click(rowA.querySelector('button.cloud-docs-row-main')!);
    const input = (await screen.findByTestId('cloud-docs-preview-title-input')) as HTMLInputElement;

    // 1. Edit & Enter while first ACK is delayed, then immediately edit Latest & Enter
    fireEvent.input(input, { target: { value: 'First' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(updateCloudDocApiMock).toHaveBeenCalledTimes(1));

    fireEvent.input(input, { target: { value: 'Latest' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    first.resolve({ doc: { ...docA, name: 'First.docx' } });
    await waitFor(() => expect(updateCloudDocApiMock).toHaveBeenCalledTimes(2));
    expect(updateCloudDocApiMock).toHaveBeenLastCalledWith('doc-a', { name: 'Latest.docx' });
    expect((screen.getByTestId('cloud-docs-preview-title-input') as HTMLInputElement).value).toBe('Latest');

    second.resolve({ doc: { ...docA, name: 'Latest.docx' } });
    await waitFor(() => {
      expect((screen.getByTestId('cloud-docs-preview-title-input') as HTMLInputElement).value).toBe('Latest.docx');
      expect(screen.getByTestId('cloud-docs-preview-saved')).toBeTruthy();
    });

    // 2. Rename docA on blur, switch Back -> open docB before docA resolves: docB must not be corrupted
    const third = deferred<{ doc: CloudDocItem }>();
    updateCloudDocApiMock.mockImplementationOnce(() => third.promise);
    const activeInputA = screen.getByTestId('cloud-docs-preview-title-input') as HTMLInputElement;
    fireEvent.input(activeInputA, { target: { value: 'Renamed A' } });
    fireEvent(activeInputA, new FocusEvent('focusout', { bubbles: true }));
    await waitFor(() => expect(updateCloudDocApiMock).toHaveBeenCalledTimes(3));

    fireEvent.click(screen.getByTestId('cloud-docs-preview-back'));
    const rowB = await screen.findByTestId('cloud-doc-row-doc-b');
    fireEvent.click(rowB.querySelector('button.cloud-docs-row-main')!);
    await waitFor(() => {
      expect((screen.getByTestId('cloud-docs-preview-title-input') as HTMLInputElement).value).toBe('B.docx');
    });

    third.resolve({ doc: { ...docA, name: 'Renamed A.docx' } });
    await new Promise((r) => setTimeout(r, 25));
    expect((screen.getByTestId('cloud-docs-preview-title-input') as HTMLInputElement).value).toBe('B.docx');
    expect(screen.queryByTestId('cloud-docs-preview-saved')).toBeNull();

    // 3. Rejection preserves user's retryable input on active doc and surfaces error
    const inputB = screen.getByTestId('cloud-docs-preview-title-input') as HTMLInputElement;
    updateCloudDocApiMock.mockRejectedValueOnce(new Error('Rename conflict'));
    fireEvent.input(inputB, { target: { value: 'Conflict Name' } });
    fireEvent(inputB, new FocusEvent('focusout', { bubbles: true }));
    await waitFor(() => expect(screen.getByTestId('cloud-docs-error')).toBeTruthy());
    expect((screen.getByTestId('cloud-docs-preview-title-input') as HTMLInputElement).value).toBe('Conflict Name');
  });

  it('awaits initial hydration before auto-naming instead of creating duplicate defaults on Recent', async () => {
    let resolveLoad!: (v: unknown) => void;
    const pendingLoad = new Promise((res) => {
      resolveLoad = res;
    });
    listCloudDocsApiMock.mockImplementationOnce(() => pendingLoad as Promise<never>);
    createBlankCloudDocApiMock.mockResolvedValue({
      doc: makeDoc({ id: 'new-1', name: 'Untitled document 2.docx' }),
    });

    render(<CloudDocsPanel initialTab="recent" />);
    fireEvent.click(screen.getByTestId('cloud-docs-new-docx-btn'));
    expect(createBlankCloudDocApiMock).not.toHaveBeenCalled();

    resolveLoad({
      folders: [],
      docs: [makeDoc({ id: 'existing-1', folderId: null, name: 'Untitled document.docx' })],
      sharedFolders: [],
      sharedDocs: [],
    });
    await waitFor(() => {
      expect(createBlankCloudDocApiMock).toHaveBeenCalledWith({
        type: 'docx',
        name: 'Untitled document 2.docx',
        folderId: null,
      });
    });
  });

  it('aborts auto-creation cleanly if authoritative document list hydration fails', async () => {
    listCloudDocsApiMock.mockRejectedValueOnce(new Error('Network down'));
    listRecentDocumentsApiMock.mockResolvedValue({ items: [] });
    listCloudDocTeamsApiMock.mockResolvedValue({ teams: [] });

    render(<CloudDocsPanel initialTab="recent" />);
    await waitFor(() => expect(screen.getByTestId('cloud-docs-error')).toBeTruthy());

    listCloudDocsApiMock.mockRejectedValueOnce(new Error('Network down'));
    fireEvent.click(screen.getByTestId('cloud-docs-new-xlsx-btn'));
    await waitFor(() => expect(screen.getByTestId('cloud-docs-error')).toBeTruthy());
    expect(createBlankCloudDocApiMock).not.toHaveBeenCalled();
  });

  it('isolates folders during blank doc creation and scales past 999 conflicts across all types', async () => {
    const busyDocs: CloudDocItem[] = [
      makeDoc({ id: 'other-folder', folderId: 'fld-other', name: 'Untitled presentation.pptx' }),
      makeDoc({ id: 'u-1', folderId: null, name: 'Untitled spreadsheet.xlsx' }),
    ];
    for (let i = 2; i <= 1005; i += 1) {
      busyDocs.push(makeDoc({ id: `u-${i}`, folderId: null, name: `Untitled spreadsheet ${i}.xlsx` }));
    }
    expect(buildUniqueAutoDocName('pptx', busyDocs, null, 'Untitled presentation')).toBe('Untitled presentation.pptx');
    expect(buildUniqueAutoDocName('xlsx', busyDocs, null, 'Untitled spreadsheet')).toBe('Untitled spreadsheet 1006.xlsx');

    listCloudDocsApiMock.mockResolvedValue({
      folders: [],
      docs: [
        makeDoc({ id: 'other-folder', folderId: 'fld-other', name: 'Untitled presentation.pptx' }),
        makeDoc({ id: 'u-1', folderId: null, name: 'Untitled spreadsheet.xlsx' }),
        makeDoc({ id: 'u-2', folderId: null, name: 'Untitled spreadsheet 2.xlsx' }),
      ],
      sharedFolders: [],
      sharedDocs: [],
    });
    createBlankCloudDocApiMock
      .mockResolvedValueOnce({ doc: makeDoc({ id: 'pptx-1', name: 'Untitled presentation.pptx' }) })
      .mockResolvedValueOnce({ doc: makeDoc({ id: 'xlsx-3', name: 'Untitled spreadsheet 3.xlsx' }) });

    render(<CloudDocsPanel initialTab="my_docs" />);
    await waitFor(() => expect(screen.getByTestId('cloud-docs-my-docs-list')).toBeTruthy());

    fireEvent.click(screen.getByTestId('cloud-docs-new-pptx-btn'));
    await waitFor(() => {
      expect(createBlankCloudDocApiMock).toHaveBeenCalledWith({
        type: 'pptx',
        name: 'Untitled presentation.pptx',
        folderId: null,
      });
    });

    fireEvent.click(await screen.findByTestId('cloud-docs-preview-back'));
    await screen.findByTestId('cloud-docs-my-docs-list');

    fireEvent.click(screen.getByTestId('cloud-docs-new-xlsx-btn'));
    await waitFor(() => {
      expect(createBlankCloudDocApiMock).toHaveBeenLastCalledWith({
        type: 'xlsx',
        name: 'Untitled spreadsheet 3.xlsx',
        folderId: null,
      });
    });
  });

  it('reconciles reopened same document rename across A -> Back -> A (success, newer local edit, and failure)', async () => {
    const deferred = <T,>() => {
      let resolve!: (v: T) => void;
      let reject!: (err: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };
    const docA = makeDoc({ id: 'doc-a', name: 'A.docx' });
    listCloudDocsApiMock.mockResolvedValue({
      folders: [],
      docs: [docA],
      sharedFolders: [],
      sharedDocs: [],
    });

    // 1. A -> delayed rename -> Back -> reopen A -> ACK settles title & clears Saving...
    const req1 = deferred<{ doc: CloudDocItem }>();
    updateCloudDocApiMock.mockImplementationOnce(() => req1.promise);

    render(<CloudDocsPanel initialTab="my_docs" />);
    fireEvent.click((await screen.findByTestId('cloud-doc-row-doc-a')).querySelector('button.cloud-docs-row-main')!);
    let input = (await screen.findByTestId('cloud-docs-preview-title-input')) as HTMLInputElement;
    fireEvent.input(input, { target: { value: 'Renamed A' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(updateCloudDocApiMock).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByTestId('cloud-docs-preview-back'));
    fireEvent.click((await screen.findByTestId('cloud-doc-row-doc-a')).querySelector('button.cloud-docs-row-main')!);
    input = (await screen.findByTestId('cloud-docs-preview-title-input')) as HTMLInputElement;
    expect(input.value).toBe('Renamed A.docx');
    expect(screen.queryByText('Saving...')).toBeTruthy();

    req1.resolve({ doc: { ...docA, name: 'Renamed A.docx' } });
    await waitFor(() => {
      expect((screen.getByTestId('cloud-docs-preview-title-input') as HTMLInputElement).value).toBe('Renamed A.docx');
      expect(screen.queryByText('Saving...')).toBeNull();
      expect(screen.getByTestId('cloud-docs-preview-saved')).toBeTruthy();
    });

    // 2. A -> delayed rename -> Back -> reopen A -> newer local edit before ACK -> ACK settles Saving without clobbering new draft
    const req2 = deferred<{ doc: CloudDocItem }>();
    updateCloudDocApiMock.mockImplementationOnce(() => req2.promise);
    input = screen.getByTestId('cloud-docs-preview-title-input') as HTMLInputElement;
    fireEvent.input(input, { target: { value: 'Server Ack Name' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(updateCloudDocApiMock).toHaveBeenCalledTimes(2));

    fireEvent.click(screen.getByTestId('cloud-docs-preview-back'));
    fireEvent.click((await screen.findByTestId('cloud-doc-row-doc-a')).querySelector('button.cloud-docs-row-main')!);
    input = (await screen.findByTestId('cloud-docs-preview-title-input')) as HTMLInputElement;
    fireEvent.input(input, { target: { value: 'Local After Reopen' } });

    req2.resolve({ doc: { ...docA, name: 'Server Ack Name.docx' } });
    await waitFor(() => expect(screen.queryByText('Saving...')).toBeNull());
    expect((screen.getByTestId('cloud-docs-preview-title-input') as HTMLInputElement).value).toBe('Local After Reopen');
    expect(screen.queryByTestId('cloud-docs-preview-saved')).toBeNull();

    // 3. A -> delayed rename -> Back -> reopen A -> rejection clears Saving, preserves retryable input, and surfaces error
    const req3 = deferred<{ doc: CloudDocItem }>();
    updateCloudDocApiMock.mockImplementationOnce(() => req3.promise);
    fireEvent.input(screen.getByTestId('cloud-docs-preview-title-input'), { target: { value: 'Failed Reopen' } });
    fireEvent.keyDown(screen.getByTestId('cloud-docs-preview-title-input'), { key: 'Enter' });
    await waitFor(() => expect(updateCloudDocApiMock).toHaveBeenCalledTimes(3));

    fireEvent.click(screen.getByTestId('cloud-docs-preview-back'));
    fireEvent.click((await screen.findByTestId('cloud-doc-row-doc-a')).querySelector('button.cloud-docs-row-main')!);
    req3.reject(new Error('Reopen save failed'));
    await waitFor(() => {
      expect(screen.getByTestId('cloud-docs-error')).toBeTruthy();
      expect(screen.queryByText('Saving...')).toBeNull();
    });
    expect((screen.getByTestId('cloud-docs-preview-title-input') as HTMLInputElement).value).toBe('Failed Reopen.docx');
  });

  it('projects mutations into list/naming cache across refresh failures, blocks stale create while offline, and recovers cleanly', async () => {
    const fld1 = makeFolder({ id: 'fld-1', name: 'Archive' });
    const docA = makeDoc({ id: 'doc-a', name: 'A.docx' });
    const created1 = makeDoc({ id: 'created-1', name: 'Untitled document.docx', updatedAt: 1_700_000_200_000 });
    const uploadedDoc = makeDoc({ id: 'uploaded-1', name: 'Spec.pdf', mimeType: 'application/pdf', updatedAt: 1_700_000_300_000 });
    const renamedUpload = { ...uploadedDoc, name: 'FinalSpec.pdf' };
    const movedUpload = { ...renamedUpload, folderId: 'fld-1' };

    listCloudDocsApiMock
      .mockResolvedValueOnce({ folders: [fld1], docs: [docA], sharedFolders: [], sharedDocs: [] })
      .mockRejectedValueOnce(new Error('Refresh down 1'))
      .mockRejectedValueOnce(new Error('Refresh down 2'))
      .mockRejectedValueOnce(new Error('Refresh down 3'))
      .mockRejectedValueOnce(new Error('Refresh down 4'))
      .mockRejectedValueOnce(new Error('Refresh down 5'))
      .mockRejectedValueOnce(new Error('Refresh down 6'))
      .mockRejectedValueOnce(new Error('Refresh down 7'))
      .mockResolvedValue({
        folders: [fld1],
        docs: [created1, movedUpload],
        sharedFolders: [],
        sharedDocs: [],
      });

    createBlankCloudDocApiMock
      .mockResolvedValueOnce({ doc: created1 })
      .mockResolvedValueOnce({ doc: makeDoc({ id: 'created-2', name: 'Untitled document 2.docx' }) });
    uploadCloudDocApiMock.mockResolvedValueOnce({ doc: uploadedDoc });
    updateCloudDocApiMock
      .mockResolvedValueOnce({ doc: renamedUpload })
      .mockResolvedValueOnce({ doc: movedUpload });
    deleteCloudDocApiMock.mockResolvedValueOnce({ ok: true });

    render(<CloudDocsPanel initialTab="my_docs" />);
    await screen.findByTestId('cloud-doc-row-doc-a');

    // 1. Create succeeds while follow-up refresh fails -> projects created1 & Back refresh fails
    fireEvent.click(screen.getByTestId('cloud-docs-new-docx-btn'));
    await screen.findByTestId('mock-office-preview');
    expect(createBlankCloudDocApiMock).toHaveBeenNthCalledWith(1, {
      type: 'docx',
      name: 'Untitled document.docx',
      folderId: null,
    });

    fireEvent.click(screen.getByTestId('cloud-docs-preview-back'));
    // Projected doc stays rendered even when Back refresh fails!
    await screen.findByTestId('cloud-doc-row-created-1');

    // 2. Retry create while refresh still fails -> aborts with error instead of sending duplicate Untitled document.docx
    fireEvent.click(screen.getByTestId('cloud-docs-new-docx-btn'));
    await waitFor(() => expect(screen.getByTestId('cloud-docs-error')).toBeTruthy());
    expect(createBlankCloudDocApiMock).toHaveBeenCalledTimes(1);

    // 3. Upload, rename, move, and delete each project into visible list even while refresh rejects
    const pdf = new File(['%PDF'], 'Spec.pdf', { type: 'application/pdf' });
    fireEvent.drop(screen.getByTestId('cloud-docs-my-docs-list'), { dataTransfer: { files: [pdf] } });
    await screen.findByTestId('cloud-doc-row-uploaded-1');

    fireEvent.click(screen.getByTestId('cloud-doc-more-uploaded-1'));
    fireEvent.click(screen.getByTestId('rename-cloud-doc-uploaded-1'));
    fireEvent.input(screen.getByTestId('cloud-docs-rename-input'), { target: { value: 'FinalSpec.pdf' } });
    fireEvent.click(screen.getByTestId('cloud-docs-rename-submit'));
    await waitFor(() => {
      expect(screen.getByTestId('cloud-doc-row-uploaded-1').textContent).toContain('FinalSpec.pdf');
    });

    fireEvent.click(screen.getByTestId('cloud-doc-more-uploaded-1'));
    fireEvent.click(screen.getByTestId('move-cloud-doc-uploaded-1'));
    fireEvent.change(screen.getByTestId('cloud-docs-move-select'), { target: { value: 'fld-1' } });
    fireEvent.click(screen.getByTestId('cloud-docs-move-submit'));
    await waitFor(() => {
      expect(screen.queryByTestId('cloud-doc-row-uploaded-1')).toBeNull();
    });

    fireEvent.click(screen.getByTestId('cloud-doc-more-doc-a'));
    fireEvent.click(screen.getByTestId('delete-cloud-doc-doc-a'));
    fireEvent.click(screen.getByTestId('cloud-docs-confirm-delete-btn'));
    await waitFor(() => {
      expect(screen.queryByTestId('cloud-doc-row-doc-a')).toBeNull();
      expect((screen.getByTestId('cloud-docs-new-docx-btn') as HTMLButtonElement).disabled).toBe(false);
    });

    // 4. Network recovers -> create refreshes authoritative server docs and allocates Untitled document 2.docx
    fireEvent.click(screen.getByTestId('cloud-docs-new-docx-btn'));
    await waitFor(() => {
      expect(createBlankCloudDocApiMock).toHaveBeenNthCalledWith(2, {
        type: 'docx',
        name: 'Untitled document 2.docx',
        folderId: null,
      });
    });
  });

  it('prevents older Back-list success or error responses from rolling back newer mutation projections, while accepting fresh post-mutation refreshes', async () => {
    const deferred = <T,>() => {
      let resolve!: (v: T) => void;
      let reject!: (err: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };

    const docA = makeDoc({ id: 'doc-a', name: 'A.docx' });
    const renamed = { ...docA, name: 'Untitled document.docx' };
    const created2 = makeDoc({ id: 'doc-2', name: 'Untitled document 2.docx' });
    const serverExtra = makeDoc({ id: 'doc-3', name: 'Untitled document 3.docx' });
    const initialList = { folders: [], docs: [docA], sharedFolders: [], sharedDocs: [] };

    const oldListSuccess = deferred<{ folders: CloudDocFolder[]; docs: CloudDocItem[]; sharedFolders: []; sharedDocs: [] }>();
    const oldListFailure = deferred<{ folders: CloudDocFolder[]; docs: CloudDocItem[]; sharedFolders: []; sharedDocs: [] }>();
    const freshRefresh = deferred<{ folders: CloudDocFolder[]; docs: CloudDocItem[]; sharedFolders: []; sharedDocs: [] }>();

    listCloudDocsApiMock
      .mockResolvedValueOnce(initialList)
      .mockImplementationOnce(() => oldListSuccess.promise)
      .mockImplementationOnce(() => freshRefresh.promise)
      .mockImplementationOnce(() => oldListFailure.promise)
      .mockResolvedValue({
        folders: [],
        docs: [renamed, created2, serverExtra],
        sharedFolders: [],
        sharedDocs: [],
      });

    const save1 = deferred<{ doc: CloudDocItem }>();
    const save2 = deferred<{ doc: CloudDocItem }>();
    updateCloudDocApiMock
      .mockImplementationOnce(() => save1.promise)
      .mockImplementationOnce(() => save2.promise);

    createBlankCloudDocApiMock.mockImplementation(async (body) => ({
      doc: makeDoc({
        id: createBlankCloudDocApiMock.mock.calls.length === 1 ? 'doc-2' : `new-${createBlankCloudDocApiMock.mock.calls.length}`,
        name: String(body.name),
      }),
    }));

    render(<CloudDocsPanel initialTab="my_docs" />);
    fireEvent.click((await screen.findByTestId('cloud-doc-row-doc-a')).querySelector('button.cloud-docs-row-main')!);
    const input = (await screen.findByTestId('cloud-docs-preview-title-input')) as HTMLInputElement;
    fireEvent.input(input, { target: { value: 'Untitled document' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(updateCloudDocApiMock).toHaveBeenCalledTimes(1));

    // Back starts list #2 capturing stale [A.docx] before rename ACK arrives
    fireEvent.click(screen.getByTestId('cloud-docs-preview-back'));
    await waitFor(() => expect(listCloudDocsApiMock).toHaveBeenCalledTimes(2));

    // Rename ACK settles first; older list #2 resolves later and must not roll back projection or loading
    save1.resolve({ doc: renamed });
    await waitFor(() => {
      expect(screen.getByTestId('cloud-doc-row-doc-a').textContent).toContain('Untitled document.docx');
    });
    oldListSuccess.resolve(initialList);
    await new Promise((r) => setTimeout(r, 25));
    expect(screen.getByTestId('cloud-doc-row-doc-a').textContent).toContain('Untitled document.docx');

    // Blank create uses preserved projection -> allocates Untitled document 2.docx, then triggers fresh post-mutation GET #3
    fireEvent.click(screen.getByTestId('cloud-docs-new-docx-btn'));
    await waitFor(() => {
      expect(createBlankCloudDocApiMock).toHaveBeenNthCalledWith(1, {
        type: 'docx',
        name: 'Untitled document 2.docx',
        folderId: null,
      });
      expect(listCloudDocsApiMock).toHaveBeenCalledTimes(3);
    });

    // Fresh post-mutation GET #3 arrives with additional server doc Untitled document 3.docx
    freshRefresh.resolve({
      folders: [],
      docs: [renamed, created2, serverExtra],
      sharedFolders: [],
      sharedDocs: [],
    });
    await screen.findByTestId('mock-office-preview');

    // Rename doc-2 -> Untitled document 4.docx while Back GET #4 fails lazily after ACK #2
    const input2 = (await screen.findByTestId('cloud-docs-preview-title-input')) as HTMLInputElement;
    fireEvent.input(input2, { target: { value: 'Untitled document 4' } });
    fireEvent.keyDown(input2, { key: 'Enter' });
    await waitFor(() => expect(updateCloudDocApiMock).toHaveBeenCalledTimes(2));

    fireEvent.click(screen.getByTestId('cloud-docs-preview-back'));
    await waitFor(() => expect(listCloudDocsApiMock).toHaveBeenCalledTimes(4));

    save2.resolve({ doc: { ...created2, name: 'Untitled document 4.docx' } });
    await waitFor(() => {
      expect(screen.getByTestId('cloud-doc-row-doc-2').textContent).toContain('Untitled document 4.docx');
    });
    oldListFailure.reject(new Error('Stale Back list failed'));
    await new Promise((r) => setTimeout(r, 25));
    expect(screen.queryByTestId('cloud-docs-error')).toBeNull();
    expect(screen.getByTestId('cloud-doc-row-doc-3').textContent).toContain('Untitled document 3.docx');

    // Hydrated list retains Untitled document.docx, serverExtra (Untitled document 3.docx), and projected Untitled document 4.docx -> allocates Untitled document 2.docx cleanly
    fireEvent.click(screen.getByTestId('cloud-docs-new-docx-btn'));
    await waitFor(() => {
      expect(createBlankCloudDocApiMock).toHaveBeenNthCalledWith(2, {
        type: 'docx',
        name: 'Untitled document 2.docx',
        folderId: null,
      });
    });
  });

  it('uses shared 4-column list layout and min-width: 0 shrink rules across grid and list styles', () => {
    const css = readStylesheetWithImports(stylesPath);
    expect(css).toContain('--cloud-docs-list-cols:');
    expect(css).toContain('grid-template-columns: var(--cloud-docs-list-cols)');
    expect(css).toContain('grid-template-columns: minmax(0, 1fr)');
    expect(css).toContain('min-width: 0;');
  });

  it('applies is-standalone class, syncs document.title, and auto-opens initialDocId when mounted standalone', async () => {
    listCloudDocsApiMock.mockResolvedValue({
      folders: [{ id: 'fld-1', name: 'Specs', parentId: null, createdAt: 1, updatedAt: 1 }],
      docs: [{
        id: 'doc-deep',
        name: 'Architecture.docx',
        folderId: 'fld-1',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        sizeBytes: 1200,
        createdAt: 1,
        updatedAt: 2,
      }],
      sharedFolders: [],
      sharedDocs: [],
    });

    const view = render(
      <CloudDocsPanel standalone initialTab="my_docs" initialFolderId="fld-1" initialDocId="doc-deep" />,
    );

    const panel = await screen.findByTestId('cloud-docs-panel');
    expect(panel.className).toContain('is-standalone');
    expect(document.title).toBe('Cloud Docs');

    const preview = await screen.findByTestId('mock-office-preview');
    expect(preview.getAttribute('data-cloud-doc-id')).toBe('doc-deep');
    expect(screen.getByTestId('cloud-docs-panel').className).toContain('is-standalone');

    view.unmount();
  });

  it('renders 4 compact horizontal icon + plus buttons for md/docx/xlsx/pptx across desktop and mobile styles', async () => {
    render(<CloudDocsPanel initialTab="my_docs" />);
    await waitFor(() => {
      expect(screen.getByTestId('cloud-docs-new-md-btn')).toBeTruthy();
      expect(screen.getByTestId('cloud-docs-new-docx-btn')).toBeTruthy();
      expect(screen.getByTestId('cloud-docs-new-xlsx-btn')).toBeTruthy();
      expect(screen.getByTestId('cloud-docs-new-pptx-btn')).toBeTruthy();
    });

    const strip = screen.getByTestId('cloud-docs-gallery-strip');
    expect(strip.querySelectorAll('.cloud-docs-template-thumb')).toHaveLength(0);
    for (const type of ['md', 'docx', 'xlsx', 'pptx'] as const) {
      const btn = screen.getByTestId(`cloud-docs-new-${type}-btn`);
      expect(btn.querySelector('.cloud-docs-template-plus')?.textContent).toBe('+');
      expect(btn.querySelector('svg')).toBeTruthy();
      expect(btn.getAttribute('aria-label')).toBeTruthy();
    }

    const css = readStylesheetWithImports(stylesPath);
    const galleryStart = css.indexOf('.cloud-docs-gallery-strip {');
    expect(galleryStart).toBeGreaterThan(-1);
    const mobile480Idx = css.indexOf('@media (max-width: 480px)', galleryStart);
    expect(mobile480Idx).toBeGreaterThan(galleryStart);
    const mobileBlock = css.slice(mobile480Idx);
    const gallerySnippet = css.slice(galleryStart, galleryStart + 500);
    expect(gallerySnippet).toContain('display: flex');
    expect(gallerySnippet).toContain('height: 30px');
    expect(mobileBlock).toContain('.cloud-docs-gallery-strip');
    expect(mobileBlock).toContain('flex-wrap: nowrap');
  });

  it('supports right-click context menus across owned docs and folders in both list and grid views', async () => {
    render(<CloudDocsPanel initialTab="my_docs" />);
    await waitFor(() => {
      expect(screen.getByTestId('cloud-folder-row-fld-1')).toBeTruthy();
      expect(screen.getByTestId('cloud-doc-row-doc-1')).toBeTruthy();
    });

    // Owned doc right-click in list view prevents native menu & triggers Move / Rename / Share / Delete / Download / Edit
    const docRow = screen.getByTestId('cloud-doc-row-doc-1');
    const evDoc = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 160 });
    docRow.dispatchEvent(evDoc);
    expect(evDoc.defaultPrevented).toBe(true);

    const menu = await screen.findByTestId('cloud-docs-context-menu');
    expect(menu.getAttribute('data-target-kind')).toBe('doc');
    expect(screen.getByTestId('cloud-docs-ctx-open').textContent).toContain('Edit');
    expect(screen.getByTestId('cloud-docs-ctx-download')).toBeTruthy();
    expect(screen.getByTestId('cloud-docs-ctx-share')).toBeTruthy();
    expect(screen.getByTestId('cloud-docs-ctx-rename')).toBeTruthy();
    expect(screen.getByTestId('cloud-docs-ctx-move')).toBeTruthy();
    expect(screen.getByTestId('cloud-docs-ctx-delete')).toBeTruthy();

    fireEvent.click(screen.getByTestId('cloud-docs-ctx-move'));
    expect(screen.queryByTestId('cloud-docs-context-menu')).toBeNull();
    expect(screen.getByTestId('cloud-docs-move-select')).toBeTruthy();

    // Switch to Grid view and verify owned folder & doc right-click actions work
    fireEvent.click(screen.getByTestId('cloud-docs-view-grid'));
    const folderRowGrid = screen.getByTestId('cloud-folder-row-fld-1');
    fireEvent.contextMenu(folderRowGrid, { clientX: 80, clientY: 90 });
    const folderMenu = await screen.findByTestId('cloud-docs-context-menu');
    expect(folderMenu.getAttribute('data-target-kind')).toBe('folder');
    expect(screen.queryByTestId('cloud-docs-ctx-move')).toBeNull();

    fireEvent.click(screen.getByTestId('cloud-docs-ctx-rename'));
    expect(screen.getByTestId('cloud-docs-rename-input')).toBeTruthy();

    // Re-open folder menu for Share & Delete
    fireEvent.contextMenu(folderRowGrid, { clientX: 80, clientY: 90 });
    fireEvent.click(await screen.findByTestId('cloud-docs-ctx-share'));
    expect(listCloudDocSharesApiMock).toHaveBeenCalledWith('folder', 'fld-1', expect.any(AbortSignal));

    fireEvent.contextMenu(folderRowGrid, { clientX: 80, clientY: 90 });
    fireEvent.click(await screen.findByTestId('cloud-docs-ctx-delete'));
    expect(screen.getByTestId('cloud-docs-delete-confirm')).toBeTruthy();

    // Doc download & open in grid view
    fireEvent.contextMenu(screen.getByTestId('cloud-doc-row-doc-1'), { clientX: 110, clientY: 140 });
    fireEvent.click(await screen.findByTestId('cloud-docs-ctx-download'));
    expect(downloadCloudDocApiMock).toHaveBeenCalledWith('doc-1', 'quarterly.docx');

    fireEvent.contextMenu(screen.getByTestId('cloud-doc-row-doc-1'), { clientX: 110, clientY: 140 });
    fireEvent.click(await screen.findByTestId('cloud-docs-ctx-open'));
    const preview = await screen.findByTestId('mock-office-preview');
    expect(preview.getAttribute('data-cloud-doc-id')).toBe('doc-1');
    expect(preview.getAttribute('data-read-only')).toBe('false');
  });

  it('enforces ACL parity on shared docs and supports shared folder right-click navigation', async () => {
    const sharedFolder: SharedCloudFolderItem = {
      id: 'sfld-1',
      userId: 'owner-2',
      parentId: null,
      name: 'Team Specs',
      createdAt: 1,
      updatedAt: 2,
      role: 'viewer',
      allowDownload: false,
      ownerName: 'Alice',
      ownerUsername: 'alice',
      sharedTeamName: 'Core',
    };
    const sharedEditorDoc: SharedCloudDocItem = {
      id: 'sdoc-edit',
      userId: 'owner-2',
      folderId: null,
      name: 'Roadmap.docx',
      ext: '.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      sizeBytes: 1024,
      docVersion: 1,
      createdAt: 1,
      updatedAt: 2,
      lastOpenedAt: null,
      role: 'editor',
      allowDownload: true,
      ownerName: 'Alice',
      ownerUsername: 'alice',
      sharedVia: 'doc',
      sharedTeamName: null,
      folderName: null,
    };
    const sharedViewerDoc: SharedCloudDocItem = {
      ...sharedEditorDoc,
      id: 'sdoc-view',
      name: 'Salary.xlsx',
      ext: '.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      role: 'viewer',
      allowDownload: false,
    };
    listCloudDocsApiMock.mockResolvedValue({
      folders: [],
      docs: [],
      sharedFolders: [sharedFolder],
      sharedDocs: [sharedEditorDoc, sharedViewerDoc],
    });

    render(<CloudDocsPanel initialTab="shared" />);
    await waitFor(() => {
      expect(screen.getByTestId('shared-cloud-folder-row-sfld-1')).toBeTruthy();
      expect(screen.getByTestId('shared-cloud-doc-row-sdoc-edit')).toBeTruthy();
      expect(screen.getByTestId('shared-cloud-doc-row-sdoc-view')).toBeTruthy();
    });

    // Viewer with allowDownload: false -> View label, NO Download, opens read-only
    fireEvent.contextMenu(screen.getByTestId('shared-cloud-doc-row-sdoc-view'), { clientX: 90, clientY: 120 });
    const viewerMenu = await screen.findByTestId('cloud-docs-context-menu');
    expect(viewerMenu.getAttribute('data-target-kind')).toBe('shared-doc');
    expect(screen.getByTestId('cloud-docs-ctx-open').textContent).toContain('View');
    expect(screen.queryByTestId('cloud-docs-ctx-download')).toBeNull();
    expect(screen.queryByTestId('cloud-docs-ctx-share')).toBeNull();
    expect(screen.queryByTestId('cloud-docs-ctx-delete')).toBeNull();

    // Editor with allowDownload: true -> Edit label + Download
    fireEvent.contextMenu(screen.getByTestId('shared-cloud-doc-row-sdoc-edit'), { clientX: 90, clientY: 120 });
    expect(screen.getByTestId('cloud-docs-ctx-open').textContent).toContain('Edit');
    expect(screen.getByTestId('cloud-docs-ctx-download')).toBeTruthy();
    fireEvent.click(screen.getByTestId('cloud-docs-ctx-download'));
    expect(downloadCloudDocApiMock).toHaveBeenCalledWith('sdoc-edit', 'Roadmap.docx');

    // Shared folder Open navigates into folder
    fireEvent.contextMenu(screen.getByTestId('shared-cloud-folder-row-sfld-1'), { clientX: 60, clientY: 80 });
    expect(screen.getByTestId('cloud-docs-context-menu').getAttribute('data-target-kind')).toBe('shared-folder');
    fireEvent.click(screen.getByTestId('cloud-docs-ctx-open'));
    await waitFor(() => {
      expect(screen.getByTestId('cloud-docs-shared-empty')).toBeTruthy();
    });

    // Shared tab blank canvas does not expose creation/upload actions
    fireEvent.contextMenu(screen.getByTestId('cloud-docs-canvas'), { clientX: 50, clientY: 50 });
    expect(screen.getByTestId('cloud-docs-context-menu').getAttribute('data-target-kind')).toBe('canvas');
    expect(screen.queryByTestId('cloud-docs-ctx-new-md')).toBeNull();
    expect(screen.queryByTestId('cloud-docs-ctx-new-docx')).toBeNull();
    expect(screen.getByTestId('cloud-docs-ctx-toggle-view')).toBeTruthy();
    expect(screen.getByTestId('cloud-docs-ctx-refresh')).toBeTruthy();
  });

  it('supports recent doc and blank canvas context menus, viewport clamping, and clean dismissal', async () => {
    const recentOwned: RecentDocumentItem = {
      id: 'rec-own',
      userId: 'u1',
      sourceKind: 'cloud_doc',
      sourceKey: 'cloud:doc-1',
      serverId: null,
      serverName: null,
      sessionName: null,
      filePath: null,
      cloudDocId: 'doc-1',
      title: 'quarterly.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      openMode: 'edit',
      openCount: 3,
      lastOpenedAt: 1_700_000_200_000,
      createdAt: 1_700_000_000_000,
      accessible: true,
      serverOnline: true,
      accessReason: null,
      allowDownload: true,
    };
    const recentServerNoDl: RecentDocumentItem = {
      ...recentOwned,
      id: 'rec-srv',
      sourceKind: 'server_file',
      sourceKey: 'srv:s1:/tmp/spec.docx',
      serverId: 's1',
      serverName: 'devbox',
      filePath: '/tmp/spec.docx',
      cloudDocId: null,
      title: 'spec.docx',
      openMode: 'view',
      role: 'viewer',
      allowDownload: false,
    };
    listRecentDocumentsApiMock.mockResolvedValue({ items: [recentOwned, recentServerNoDl] });
    deleteRecentDocumentApiMock.mockResolvedValue({ ok: true });
    createBlankCloudDocApiMock.mockResolvedValue({ doc: makeDoc({ id: 'doc-new', name: 'Untitled spreadsheet.xlsx' }) });

    Object.defineProperty(window, 'innerWidth', { value: 1024, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 768, configurable: true });

    render(<CloudDocsPanel initialTab="recent" />);
    await waitFor(() => {
      expect(screen.getByTestId('recent-doc-row-rec-own')).toBeTruthy();
      expect(screen.getByTestId('recent-doc-row-rec-srv')).toBeTruthy();
    });

    // Recent server file -> View + Remove only (no Share, no Download)
    fireEvent.contextMenu(screen.getByTestId('recent-doc-row-rec-srv'), { clientX: 150, clientY: 160 });
    expect(screen.getByTestId('cloud-docs-context-menu').getAttribute('data-target-kind')).toBe('recent-doc');
    expect(screen.queryByTestId('cloud-docs-ctx-share')).toBeNull();
    expect(screen.queryByTestId('cloud-docs-ctx-download')).toBeNull();
    fireEvent.click(screen.getByTestId('cloud-docs-ctx-remove-recent'));
    await waitFor(() => {
      expect(deleteRecentDocumentApiMock).toHaveBeenCalledWith('rec-srv');
    });

    // Clamp near bottom-right corner on mobile/floating viewport dimensions
    expect(clampCloudDocsContextMenuPosition(1200, 900, 390, 640, 210, 240)).toEqual({ x: 172, y: 392 });
    expect(clampCloudDocsContextMenuPosition(-20, -10, 390, 640, 210, 240)).toEqual({ x: 8, y: 8 });

    fireEvent.contextMenu(screen.getByTestId('recent-doc-row-rec-own'), { clientX: 2000, clientY: 2000 });
    const clampedMenu = await screen.findByTestId('cloud-docs-context-menu');
    expect(Number.parseInt(clampedMenu.style.left, 10)).toBeLessThanOrEqual(1024 - 216 - 8);
    expect(Number.parseInt(clampedMenu.style.top, 10)).toBeLessThanOrEqual(768 - 260 - 8);

    // Dismiss on Escape
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('cloud-docs-context-menu')).toBeNull();

    // Blank canvas on My Docs -> triggers New Folder, Refresh, New Sheet
    fireEvent.click(screen.getByTestId('cloud-docs-tab-my-docs'));
    await waitFor(() => expect(screen.getByTestId('cloud-docs-canvas')).toBeTruthy());

    fireEvent.contextMenu(screen.getByTestId('cloud-docs-canvas'), { clientX: 40, clientY: 60 });
    expect(screen.getByTestId('cloud-docs-context-menu').getAttribute('data-target-kind')).toBe('canvas');
    expect(screen.getByTestId('cloud-docs-ctx-new-folder')).toBeTruthy();

    // Outside click dismisses menu
    fireEvent.mouseDown(document.body);
    expect(screen.queryByTestId('cloud-docs-context-menu')).toBeNull();

    // Reopen canvas menu and create spreadsheet
    fireEvent.contextMenu(screen.getByTestId('cloud-docs-canvas'), { clientX: 40, clientY: 60 });
    fireEvent.click(screen.getByTestId('cloud-docs-ctx-new-xlsx'));
    await waitFor(() => {
      expect(createBlankCloudDocApiMock).toHaveBeenCalledWith({
        type: 'xlsx',
        name: 'Untitled spreadsheet.xlsx',
        folderId: null,
      });
    });

    // Window blur dismisses menu
    fireEvent.contextMenu(screen.getByTestId('cloud-docs-canvas'), { clientX: 40, clientY: 60 });
    expect(screen.getByTestId('cloud-docs-context-menu')).toBeTruthy();
    fireEvent(window, new Event('blur'));
    expect(screen.queryByTestId('cloud-docs-context-menu')).toBeNull();
  });

  it('creates and immediately opens blank Markdown (.md) documents from both gallery strip and canvas context menu', async () => {
    const mdGalleryDoc = makeDoc({
      id: 'doc-md-gallery',
      name: 'Untitled Markdown.md',
      ext: '.md',
      mimeType: 'text/markdown; charset=utf-8',
    });
    const mdCtxDoc = makeDoc({
      id: 'doc-md-ctx',
      name: 'Untitled Markdown 2.md',
      ext: '.md',
      mimeType: 'text/markdown; charset=utf-8',
    });
    createBlankCloudDocApiMock
      .mockResolvedValueOnce({ doc: mdGalleryDoc })
      .mockResolvedValueOnce({ doc: mdCtxDoc });

    render(<CloudDocsPanel initialTab="my_docs" />);
    await screen.findByTestId('cloud-doc-row-doc-1');

    // Gallery strip creates and opens Markdown doc
    fireEvent.click(screen.getByTestId('cloud-docs-new-md-btn'));
    await waitFor(() => {
      expect(createBlankCloudDocApiMock).toHaveBeenCalledWith({
        type: 'md',
        name: 'Untitled Markdown.md',
        folderId: null,
      });
      const preview = screen.getByTestId('mock-office-preview');
      expect(preview.getAttribute('data-cloud-doc-id')).toBe('doc-md-gallery');
    });

    listCloudDocsApiMock.mockResolvedValue({
      folders: [],
      docs: [makeDoc(), mdGalleryDoc],
      sharedFolders: [],
      sharedDocs: [],
    });
    fireEvent.click(await screen.findByTestId('cloud-docs-preview-back'));
    await waitFor(() => expect(screen.getByTestId('cloud-docs-canvas')).toBeTruthy());

    // Canvas context menu creates and opens Markdown doc
    fireEvent.contextMenu(screen.getByTestId('cloud-docs-canvas'), { clientX: 40, clientY: 60 });
    fireEvent.click(screen.getByTestId('cloud-docs-ctx-new-md'));
    await waitFor(() => {
      expect(createBlankCloudDocApiMock).toHaveBeenCalledWith({
        type: 'md',
        name: 'Untitled Markdown 2.md',
        folderId: null,
      });
      const preview = screen.getByTestId('mock-office-preview');
      expect(preview.getAttribute('data-cloud-doc-id')).toBe('doc-md-ctx');
    });
  });

  it('keeps desktop preview header unchanged and scopes compact single-row header + inline rename cues strictly to <= 600px', async () => {
    const doc = makeDoc({ id: 'doc-compact', name: 'Quarterly_Budget_Plan.docx', allowDownload: true });
    listCloudDocsApiMock.mockResolvedValue({
      folders: [],
      docs: [doc],
      sharedFolders: [],
      sharedDocs: [],
    });

    render(<CloudDocsPanel initialTab="my_docs" />);
    fireEvent.click((await screen.findByTestId('cloud-doc-row-doc-compact')).querySelector('button.cloud-docs-row-main')!);

    const header = await screen.findByTestId('cloud-docs-preview-header');
    const titleWrap = screen.getByTestId('cloud-docs-preview-title-wrap');
    const titleInput = screen.getByTestId('cloud-docs-preview-title-input') as HTMLInputElement;
    const editHint = titleWrap.querySelector('.cloud-docs-preview-edit-hint') as HTMLElement | null;
    const backBtn = screen.getByTestId('cloud-docs-preview-back');
    const shareBtn = screen.getByTestId('cloud-docs-preview-share');
    const downloadBtn = screen.getByTestId('cloud-docs-preview-download');

    expect(header).toBeTruthy();
    expect(backBtn.getAttribute('aria-label')).toBe('Back');
    expect(shareBtn.getAttribute('aria-label')).toBe('Share');
    expect(downloadBtn.getAttribute('aria-label')).toBe('Download');
    expect(backBtn.querySelector('.cloud-docs-preview-btn-label')?.textContent).toBe('Back');
    expect(shareBtn.querySelector('.cloud-docs-preview-btn-label')?.textContent).toBe('Share');
    expect(downloadBtn.querySelector('.cloud-docs-preview-btn-label')?.textContent).toBe('Download');
    expect(editHint).toBeTruthy();

    fireEvent.click(editHint!);
    expect(document.activeElement).toBe(titleInput);

    // Check CSS boundaries: desktop rule untouched above media queries, mobile rules strictly inside @media (max-width: 600px)
    const testDir = dirname(fileURLToPath(import.meta.url));
    const css = readStylesheetWithImports(resolve(testDir, '../../src/styles.css'));
    const previewHeaderIdx = css.indexOf('.cloud-docs-preview-header {');
    expect(previewHeaderIdx).toBeGreaterThan(-1);
    const media600Idx = css.indexOf('@media (max-width: 600px)', previewHeaderIdx);
    expect(media600Idx).toBeGreaterThan(previewHeaderIdx);
    const baseCss = css.slice(previewHeaderIdx, media600Idx);
    const mobileCss = css.slice(media600Idx);

    expect(baseCss).toContain('.cloud-docs-preview-header {\n  display: flex;\n  align-items: center;\n  justify-content: space-between;\n  gap: 10px;\n  padding: 10px 14px;');
    expect(baseCss).not.toContain('.cloud-docs-preview-title-wrap {\n    flex: 1 1 100%;');
    expect(baseCss).not.toContain('.cloud-docs-preview-actions {\n    width: 100%;');

    expect(mobileCss).toContain('.cloud-docs-preview-header {\n    padding: 4px 8px;\n    gap: 4px;\n    min-height: 36px;\n    flex-wrap: nowrap;');
    expect(mobileCss).toContain('.cloud-docs-preview-btn-label {\n    display: none;\n  }');
    expect(mobileCss).toContain('.cloud-docs-preview-title-input {');
    expect(mobileCss).toContain('border-bottom: 1px dashed rgba(148, 163, 184, 0.85);');
  });

  it('merges main list header into a single compact row on <= 600px with collapsible mobile search while keeping desktop unchanged', async () => {
    const budgetDoc = makeDoc({ id: 'doc-budget', name: 'Budget_2026.docx', updatedAt: 1_700_000_200_000 });
    const notesDoc = makeDoc({ id: 'doc-notes', name: 'Notes.docx', updatedAt: 1_700_000_100_000 });
    listCloudDocsApiMock.mockResolvedValue({
      folders: [],
      docs: [budgetDoc, notesDoc],
      sharedFolders: [],
      sharedDocs: [],
    });

    render(<CloudDocsPanel initialTab="my_docs" />);
    await waitFor(() => expect(screen.getByTestId('cloud-doc-row-doc-budget')).toBeTruthy());

    const header = screen.getByTestId('cloud-docs-header');
    const recentTab = screen.getByTestId('cloud-docs-tab-recent');
    const myDocsTab = screen.getByTestId('cloud-docs-tab-my-docs');
    const sharedTab = screen.getByTestId('cloud-docs-tab-shared');
    const searchPill = screen.getByTestId('cloud-docs-search-pill');
    const searchToggle = screen.getByTestId('cloud-docs-search-toggle');
    const searchInput = screen.getByTestId('cloud-docs-search') as HTMLInputElement;
    const typeFilter = screen.getByTestId('cloud-docs-type-filter') as HTMLSelectElement;
    const sortSelect = screen.getByTestId('cloud-docs-sort-select') as HTMLSelectElement;

    expect(recentTab.querySelector('.cloud-docs-tab-label-desktop')?.textContent).toBe('Recent');
    expect(myDocsTab.querySelector('.cloud-docs-tab-label-desktop')?.textContent).toBe('Cloud Docs');
    expect(myDocsTab.querySelector('.cloud-docs-tab-label-compact')?.textContent).toBe('Docs');
    expect(sharedTab.querySelector('.cloud-docs-tab-desktop')).toBeNull();
    expect(sharedTab.querySelector('.cloud-docs-tab-label-desktop')?.textContent).toBe('Shared');
    expect(screen.getByTestId('cloud-docs-view-list')).toBeTruthy();
    expect(screen.getByTestId('cloud-docs-view-grid')).toBeTruthy();
    expect(screen.getByTestId('cloud-docs-refresh')).toBeTruthy();
    expect(typeFilter).toBeTruthy();
    expect(sortSelect).toBeTruthy();

    expect(header.classList.contains('is-mobile-search-open')).toBe(false);
    expect(searchToggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByTestId('cloud-docs-search-collapse')).toBeNull();

    // Tap mobile search trigger: expands inline search overlay and focuses input
    fireEvent.click(searchToggle);
    expect(header.classList.contains('is-mobile-search-open')).toBe(true);
    expect(searchPill.classList.contains('is-mobile-open')).toBe(true);
    expect(searchToggle.getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(searchInput);

    // Search filters docs live; clear button clears text while keeping search open & focused
    fireEvent.input(searchInput, { target: { value: 'Budget' } });
    expect(screen.getByTestId('cloud-doc-row-doc-budget')).toBeTruthy();
    expect(screen.queryByTestId('cloud-doc-row-doc-notes')).toBeNull();

    const clearBtn = screen.getByTestId('cloud-docs-search-clear');
    fireEvent.click(clearBtn);
    expect(searchInput.value).toBe('');
    expect(document.activeElement).toBe(searchInput);
    expect(screen.getByTestId('cloud-doc-row-doc-notes')).toBeTruthy();

    // Typing then collapsing preserves active search filter and marks toggle active
    fireEvent.input(searchInput, { target: { value: 'Budget' } });
    fireEvent.click(screen.getByTestId('cloud-docs-search-collapse'));
    expect(header.classList.contains('is-mobile-search-open')).toBe(false);
    expect(searchPill.classList.contains('has-search-value')).toBe(true);
    expect(searchToggle.classList.contains('has-value')).toBe(true);
    expect(screen.getByTestId('cloud-doc-row-doc-budget')).toBeTruthy();
    expect(screen.queryByTestId('cloud-doc-row-doc-notes')).toBeNull();

    // Reopen and verify Escape collapses cleanly without bubbling out
    fireEvent.click(searchToggle);
    expect(header.classList.contains('is-mobile-search-open')).toBe(true);
    fireEvent.keyDown(searchInput, { key: 'Escape' });
    expect(header.classList.contains('is-mobile-search-open')).toBe(false);
    expect(searchInput.value).toBe('Budget');

    // Reopen and verify normal Enter also collapses while preserving query & refocusing on reopen
    fireEvent.click(searchToggle);
    expect(header.classList.contains('is-mobile-search-open')).toBe(true);
    expect(document.activeElement).toBe(searchInput);
    fireEvent.keyDown(searchInput, { key: 'Enter' });
    expect(header.classList.contains('is-mobile-search-open')).toBe(false);
    expect(searchInput.value).toBe('Budget');

    // IME composing counterexample: Enter/Escape during composition (isComposing, keyCode=229, Process, compositionstart..end) must NOT collapse or stopPropagation
    fireEvent.click(searchToggle);
    expect(header.classList.contains('is-mobile-search-open')).toBe(true);
    expect(document.activeElement).toBe(searchInput);

    for (const imeInit of [
      { key: 'Enter', isComposing: true },
      { key: 'Escape', isComposing: true },
      { key: 'Enter', keyCode: 229 },
      { key: 'Escape', keyCode: 229 },
      { key: 'Process' },
    ]) {
      fireEvent.keyDown(searchInput, imeInit);
      expect(header.classList.contains('is-mobile-search-open')).toBe(true);
    }

    fireEvent(searchInput, new CompositionEvent('compositionstart', { bubbles: true }));
    fireEvent.keyDown(searchInput, { key: 'Enter' });
    expect(header.classList.contains('is-mobile-search-open')).toBe(true);
    fireEvent.keyDown(searchInput, { key: 'Escape' });
    expect(header.classList.contains('is-mobile-search-open')).toBe(true);
    fireEvent(searchInput, new CompositionEvent('compositionend', { bubbles: true }));

    // After composition ends, ordinary Enter collapses search while retaining query and reopening focuses input
    fireEvent.keyDown(searchInput, { key: 'Enter' });
    expect(header.classList.contains('is-mobile-search-open')).toBe(false);
    expect(searchInput.value).toBe('Budget');
    fireEvent.click(searchToggle);
    expect(header.classList.contains('is-mobile-search-open')).toBe(true);
    expect(document.activeElement).toBe(searchInput);
    fireEvent.keyDown(searchInput, { key: 'Escape' });
    expect(header.classList.contains('is-mobile-search-open')).toBe(false);

    // Verify CSS boundaries: desktop base untouched, @media (max-width: 480px) no longer stacks header-right,
    // and single-row compact header rules live strictly inside @media (max-width: 600px).
    const testDir = dirname(fileURLToPath(import.meta.url));
    const css = readStylesheetWithImports(resolve(testDir, '../../src/styles.css'));
    const cloudDocsStart = css.indexOf('.cloud-docs-header {');
    expect(cloudDocsStart).toBeGreaterThan(-1);
    const media480Idx = css.indexOf('@media (max-width: 480px)', cloudDocsStart);
    const media600Idx = css.indexOf('@media (max-width: 600px)', media480Idx);
    expect(media480Idx).toBeGreaterThan(cloudDocsStart);
    expect(media600Idx).toBeGreaterThan(media480Idx);

    const desktopCss = css.slice(cloudDocsStart, media480Idx);
    const media480Block = css.slice(media480Idx, media600Idx);
    const mobile600Css = css.slice(media600Idx);

    expect(desktopCss).toContain('.cloud-docs-header {\n  display: flex;\n  align-items: center;\n  justify-content: space-between;\n  gap: 10px;\n  flex-wrap: wrap;');
    expect(desktopCss).toContain('.cloud-docs-tab-label-compact,\n.cloud-docs-search-toggle,\n.cloud-docs-search-collapse {\n  display: none;\n}');
    expect(media480Block).not.toContain('.cloud-docs-header-right');
    expect(media480Block).not.toContain('.cloud-docs-search-pill');

    expect(mobile600Css).toContain('.cloud-docs-header {\n    padding: 4px 8px;\n    gap: 4px;\n    min-height: 36px;\n    flex-wrap: nowrap;');
    expect(mobile600Css).toContain('overflow-x: auto;\n    scrollbar-width: none;');
    expect(mobile600Css).toContain('.cloud-docs-panel:not(.is-standalone) .cloud-docs-brand-mark {\n    display: none;\n  }');
    expect(mobile600Css).toContain('.cloud-docs-panel.is-standalone .cloud-docs-brand-title {\n    display: none;\n  }');
    expect(mobile600Css).toContain('.cloud-docs-header.is-mobile-search-open .cloud-docs-header-brand');
    expect(mobile600Css).toContain('.cloud-docs-header .cloud-docs-select {\n    height: 26px;');
  });

  it('records .md Cloud Docs into Recent only when OfficePreview invokes onOnlyOfficeOpened', async () => {
    recordRecentDocumentApiMock.mockReset();
    recordRecentDocumentApiMock.mockResolvedValue({ item: {} });
    officePreviewPropsSpy.mockClear();

    const mdDoc = makeDoc({
      id: 'doc-md-1',
      name: 'Notes.md',
      mimeType: 'text/markdown',
    });
    const docxDoc = makeDoc({
      id: 'doc-docx-1',
      name: 'Spec.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    });

    listCloudDocsApiMock.mockResolvedValue({
      folders: [],
      docs: [mdDoc, docxDoc],
      sharedFolders: [],
      sharedDocs: [],
    });
    listRecentDocumentsApiMock.mockResolvedValue({ items: [] });
    listCloudDocTeamsApiMock.mockResolvedValue({ teams: [] });

    render(<CloudDocsPanel initialTab="my_docs" />);
    await waitFor(() => expect(screen.getByText('Notes.md')).toBeTruthy());

    // Open Notes.md -> OfficePreview mounts without calling recordRecentDocumentApi until onOnlyOfficeOpened fires
    fireEvent.click(screen.getByText('Notes.md'));
    await waitFor(() => expect(screen.getByTestId('mock-office-preview')).toBeTruthy());
    expect(recordRecentDocumentApiMock).not.toHaveBeenCalled();

    const lastMdProps = officePreviewPropsSpy.mock.calls.at(-1)?.[0] as {
      onOnlyOfficeOpened?: (info: { mode: 'view' | 'edit' }) => void;
    };
    expect(typeof lastMdProps?.onOnlyOfficeOpened).toBe('function');
    lastMdProps.onOnlyOfficeOpened!({ mode: 'edit' });
    // Duplicate ready callback for the same .md preview must not emit extra API calls
    lastMdProps.onOnlyOfficeOpened!({ mode: 'edit' });

    expect(recordRecentDocumentApiMock).toHaveBeenCalledTimes(1);
    expect(recordRecentDocumentApiMock).toHaveBeenCalledWith({
      sourceKind: 'cloud_doc',
      cloudDocId: 'doc-md-1',
      title: 'Notes.md',
      mimeType: 'text/markdown',
      openMode: 'edit',
      openedWithOnlyOffice: true,
    });

    // Closing preview & reopening an unready .md never records until its onOnlyOfficeOpened fires
    fireEvent.click(screen.getByTestId('cloud-docs-preview-back'));
    await waitFor(() => expect(screen.queryByTestId('mock-office-preview')).toBeNull());
    fireEvent.click(screen.getByText('Notes.md'));
    await waitFor(() => expect(screen.getByTestId('mock-office-preview')).toBeTruthy());
    expect(recordRecentDocumentApiMock).toHaveBeenCalledTimes(1);
  });

  it('supports one-click quote buttons in My Docs, Shared, Recent (accessible only), grid mode, context menu, and preview header', async () => {
    const ownedDoc = makeDoc({ id: 'doc-own-1', name: 'Architecture.docx' });
    const sharedDoc: SharedCloudDocItem = {
      id: 'doc-shr-1',
      folderId: null,
      name: 'Budget.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      sizeBytes: 4096,
      docVersion: 2,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_100_000,
      role: 'viewer',
      allowDownload: true,
      ownerName: 'alice',
      sharedTeamName: 'Core',
    };
    const accessibleRecentServerFile: RecentDocumentItem = {
      id: 'rec-srv-1',
      sourceKind: 'server_file',
      sourceType: 'server_file',
      sourceKey: 'server_file:srv-1:/repo/guide.pdf',
      title: 'guide.pdf',
      mimeType: 'application/pdf',
      serverId: 'srv-1',
      serverName: 'Dev Box',
      serverOnline: true,
      sessionName: 'deck_cd_brain',
      filePath: '/repo/guide.pdf',
      cloudDocId: null,
      lastOpenedAt: 1_700_000_600_000,
      openCount: 1,
      accessible: true,
      openMode: 'view',
    };
    const blockedRecentDoc: RecentDocumentItem = {
      id: 'rec-blk-1',
      sourceKind: 'cloud_doc',
      sourceType: 'cloud_doc',
      sourceKey: 'cloud:doc-missing',
      title: 'Revoked.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      serverId: null,
      serverName: null,
      serverOnline: null,
      sessionName: null,
      filePath: null,
      cloudDocId: 'doc-missing',
      lastOpenedAt: 1_700_000_500_000,
      openCount: 1,
      accessible: false,
      accessReason: 'cloud_doc_missing',
      openMode: 'view',
    };

    listCloudDocsApiMock.mockResolvedValue({
      folders: [],
      docs: [ownedDoc],
      sharedFolders: [],
      sharedDocs: [sharedDoc],
    });
    listRecentDocumentsApiMock.mockResolvedValue({
      items: [accessibleRecentServerFile, blockedRecentDoc],
    });
    listCloudDocTeamsApiMock.mockResolvedValue({ teams: [] });

    const onQuoteDoc = vi.fn();
    render(<CloudDocsPanel initialTab="recent" onQuoteDoc={onQuoteDoc} />);

    // Recent: accessible item has quote button; blocked item does not
    await waitFor(() => expect(screen.getByTestId('quote-recent-rec-srv-1')).toBeTruthy());
    expect(screen.queryByTestId('quote-recent-rec-blk-1')).toBeNull();
    fireEvent.click(screen.getByTestId('quote-recent-rec-srv-1'));
    expect(onQuoteDoc).toHaveBeenLastCalledWith({
      kind: 'server_file',
      path: '/repo/guide.pdf',
      name: 'guide.pdf',
      serverId: 'srv-1',
    });

    // Recent preview keeps OfficePreview open while quoting from preview header
    fireEvent.click(screen.getByText('guide.pdf'));
    await waitFor(() => expect(screen.getByTestId('cloud-docs-preview-quote')).toBeTruthy());
    fireEvent.click(screen.getByTestId('cloud-docs-preview-quote'));
    expect(onQuoteDoc).toHaveBeenLastCalledWith({
      kind: 'server_file',
      path: '/repo/guide.pdf',
      name: 'guide.pdf',
      serverId: 'srv-1',
    });
    expect(screen.getByTestId('mock-office-preview')).toBeTruthy();

    fireEvent.click(screen.getByTestId('cloud-docs-preview-back'));
    await waitFor(() => expect(screen.queryByTestId('mock-office-preview')).toBeNull());

    // My Docs: list & grid views + context menu + cloud_doc preview quote
    fireEvent.click(screen.getByTestId('cloud-docs-tab-my-docs'));
    await waitFor(() => expect(screen.getByTestId('quote-cloud-doc-doc-own-1')).toBeTruthy());
    fireEvent.click(screen.getByTestId('quote-cloud-doc-doc-own-1'));
    expect(onQuoteDoc).toHaveBeenLastCalledWith({
      kind: 'cloud_doc',
      docId: 'doc-own-1',
      name: 'Architecture.docx',
      mimeType: ownedDoc.mimeType,
    });

    // Switch to grid/card mode: quote button remains mounted
    fireEvent.click(screen.getByTestId('cloud-docs-view-grid'));
    await waitFor(() => expect(screen.getByTestId('quote-cloud-doc-doc-own-1')).toBeTruthy());

    // Context menu quote item
    fireEvent.contextMenu(screen.getByTestId('cloud-doc-row-doc-own-1'));
    await waitFor(() => expect(screen.getByTestId('cloud-docs-ctx-quote')).toBeTruthy());
    fireEvent.click(screen.getByTestId('cloud-docs-ctx-quote'));
    expect(onQuoteDoc).toHaveBeenLastCalledWith({
      kind: 'cloud_doc',
      docId: 'doc-own-1',
      name: 'Architecture.docx',
      mimeType: ownedDoc.mimeType,
    });

    // Preview cloud_doc quote keeps OfficePreview open
    fireEvent.click(screen.getByText('Architecture.docx'));
    await waitFor(() => expect(screen.getByTestId('cloud-docs-preview-quote')).toBeTruthy());
    fireEvent.click(screen.getByTestId('cloud-docs-preview-quote'));
    expect(onQuoteDoc).toHaveBeenLastCalledWith({
      kind: 'cloud_doc',
      docId: 'doc-own-1',
      name: 'Architecture.docx',
      mimeType: ownedDoc.mimeType,
    });
    expect(screen.getByTestId('mock-office-preview')).toBeTruthy();
    fireEvent.click(screen.getByTestId('cloud-docs-preview-back'));

    // Shared Docs quote button + context menu
    fireEvent.click(screen.getByTestId('cloud-docs-tab-shared'));
    await waitFor(() => expect(screen.getByTestId('quote-shared-doc-doc-shr-1')).toBeTruthy());
    fireEvent.click(screen.getByTestId('quote-shared-doc-doc-shr-1'));
    expect(onQuoteDoc).toHaveBeenLastCalledWith({
      kind: 'cloud_doc',
      docId: 'doc-shr-1',
      name: 'Budget.xlsx',
      mimeType: sharedDoc.mimeType,
    });
  });

  it('quotes via BroadcastChannel with feedback in standalone mode and wires mainChat float only in-app', async () => {
    const origBC = globalThis.BroadcastChannel;
    const posted: unknown[] = [];
    class MockBC {
      postMessage(data: unknown) { posted.push(data); }
      close() {}
    }
    vi.stubGlobal('BroadcastChannel', MockBC);

    const doc = makeDoc({ id: 'doc-bc-1', name: 'Standalone.docx' });
    listCloudDocsApiMock.mockResolvedValue({
      folders: [],
      docs: [doc],
      sharedFolders: [],
      sharedDocs: [],
    });
    listRecentDocumentsApiMock.mockResolvedValue({ items: [] });
    listCloudDocTeamsApiMock.mockResolvedValue({ teams: [] });

    const fakeMainChat = {
      session: { name: 'deck_cd_brain', project: 'app', state: 'idle' },
      sessions: [],
      subSessions: [],
      ws: null,
      connected: true,
      serverId: 'srv-1',
      quickData: { loaded: true, history: [], commands: [], phrases: [], reload: vi.fn(), recordHistory: vi.fn(), addCommand: vi.fn(), updateCommand: vi.fn(), removeCommand: vi.fn(), addPhrase: vi.fn(), removePhrase: vi.fn() },
    } as unknown as NonNullable<Parameters<typeof CloudDocsPanel>[0]['mainChat']>;

    try {
      // In-app omits main chat float in list view and mounts it only once a document is opened
      mainChatFloatSpy.mockClear();
      const { rerender } = render(<CloudDocsPanel initialTab="my_docs" mainChat={fakeMainChat} />);
      await waitFor(() => expect(screen.getByText('Standalone.docx')).toBeTruthy());
      expect(screen.queryByTestId('mock-cloud-docs-main-chat-float')).toBeNull();

      fireEvent.click(screen.getByText('Standalone.docx'));
      await waitFor(() => expect(screen.getByTestId('mock-office-preview')).toBeTruthy());
      const floatEl = screen.getByTestId('mock-cloud-docs-main-chat-float');
      expect(JSON.parse(floatEl.getAttribute('data-active-quote') || '{}')).toMatchObject({
        kind: 'cloud_doc',
        docId: 'doc-bc-1',
        name: 'Standalone.docx',
      });
      expect(floatEl.getAttribute('data-height-storage-key')).toBe('imcodes_cloud_docs_mini_chat_height_v1');

      // Returning to list view removes the floating AI robot entrance
      fireEvent.click(screen.getByTestId('cloud-docs-preview-back'));
      await waitFor(() => expect(screen.queryByTestId('mock-office-preview')).toBeNull());
      expect(screen.queryByTestId('mock-cloud-docs-main-chat-float')).toBeNull();

      // Re-open document, then switch to standalone -> omits floating main-session chat and uses BroadcastChannel for Quote
      fireEvent.click(screen.getByText('Standalone.docx'));
      await waitFor(() => expect(screen.getByTestId('mock-office-preview')).toBeTruthy());
      expect(screen.getByTestId('mock-cloud-docs-main-chat-float')).toBeTruthy();

      rerender(<CloudDocsPanel initialTab="my_docs" standalone mainChat={fakeMainChat} />);
      expect(screen.queryByTestId('mock-cloud-docs-main-chat-float')).toBeNull();
      fireEvent.click(screen.getByTestId('cloud-docs-preview-quote'));
      expect(posted).toHaveLength(1);
      expect(posted[0]).toMatchObject({
        type: 'cloud_doc_quote',
        target: { kind: 'cloud_doc', docId: 'doc-bc-1', name: 'Standalone.docx' },
      });
      await waitFor(() => expect(screen.getByTestId('cloud-docs-quote-notice')).toBeTruthy());
    } finally {
      vi.stubGlobal('BroadcastChannel', origBC);
    }
  });

  it('opens docRequest targets on mount, switches targets when already open, and refreshes missing newly-created docs once', async () => {
    const doc1 = makeDoc({ id: 'cdoc-1', name: 'Inventory-v1.xlsx' });
    const doc2 = makeDoc({ id: 'cdoc-2', name: 'Inventory-v2.xlsx' });
    const docNew = makeDoc({ id: 'cdoc-new', name: '芝加哥机房配件箱设备清单.xlsx' });

    listCloudDocsApiMock
      .mockResolvedValueOnce({
        folders: [],
        docs: [doc1, doc2],
        sharedFolders: [],
        sharedDocs: [],
      })
      .mockResolvedValueOnce({
        folders: [],
        docs: [doc1, doc2, docNew],
        sharedFolders: [],
        sharedDocs: [],
      });
    listRecentDocumentsApiMock.mockResolvedValue({ items: [] });
    listCloudDocTeamsApiMock.mockResolvedValue({ teams: [] });

    const fakeMainChat = {
      session: { name: 'deck_cd_brain', project: 'app', state: 'idle' },
      sessions: [],
      subSessions: [],
      ws: null,
      connected: true,
      serverId: 'srv-1',
      quickData: { loaded: true, history: [], commands: [], phrases: [], reload: vi.fn(), recordHistory: vi.fn(), addCommand: vi.fn(), updateCommand: vi.fn(), removeCommand: vi.fn(), addPhrase: vi.fn(), removePhrase: vi.fn() },
    } as unknown as NonNullable<Parameters<typeof CloudDocsPanel>[0]['mainChat']>;

    mainChatFloatSpy.mockClear();
    const { rerender } = render(
      <CloudDocsPanel
        docRequest={{ docId: 'cdoc-1', seq: 1 }}
        mainChat={fakeMainChat}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('mock-office-preview').getAttribute('data-cloud-doc-id')).toBe('cdoc-1');
    });

    // Updating docRequest while CloudDocsPanel is already open switches the preview target
    rerender(
      <CloudDocsPanel
        docRequest={{ docId: 'cdoc-2', seq: 2 }}
        mainChat={fakeMainChat}
      />,
    );
    await waitFor(() => {
      expect(screen.getByTestId('mock-office-preview').getAttribute('data-cloud-doc-id')).toBe('cdoc-2');
    });

    // A doc created after initial mount triggers one refresh and opens once present
    rerender(
      <CloudDocsPanel
        docRequest={{ docId: 'cdoc-new', seq: 3 }}
        mainChat={fakeMainChat}
      />,
    );
    await waitFor(() => {
      expect(screen.getByTestId('mock-office-preview').getAttribute('data-cloud-doc-id')).toBe('cdoc-new');
    });
    expect(listCloudDocsApiMock).toHaveBeenCalledTimes(2);

    // Mini-chat inside CloudDocsPanel also wires onOpenDoc to switch preview targets
    const lastMainChatProps = mainChatFloatSpy.mock.calls.at(-1)?.[0] as { onOpenDoc?: (id: string) => void } | undefined;
    expect(typeof lastMainChatProps?.onOpenDoc).toBe('function');
    await act(async () => {
      lastMainChatProps?.onOpenDoc?.('cdoc-1');
    });
    await waitFor(() => {
      expect(screen.getByTestId('mock-office-preview').getAttribute('data-cloud-doc-id')).toBe('cdoc-1');
    });
  });

  it('switches from recent to my_docs root after upload button upload even if user previously visited a subfolder', async () => {
    const folder = makeFolder({ id: 'fld-1', name: 'Archive' });
    const folderDoc = makeDoc({ id: 'doc-in-folder', folderId: 'fld-1', name: 'nested.docx' });
    const uploadedDoc = makeDoc({ id: 'doc-root-up', folderId: null, name: 'Report.pdf', mimeType: 'application/pdf' });

    listCloudDocsApiMock
      .mockResolvedValueOnce({ folders: [folder], docs: [folderDoc], sharedFolders: [], sharedDocs: [] })
      .mockResolvedValue({ folders: [folder], docs: [folderDoc, uploadedDoc], sharedFolders: [], sharedDocs: [] });
    uploadCloudDocApiMock.mockResolvedValueOnce({ doc: uploadedDoc });

    render(<CloudDocsPanel initialTab="my_docs" />);
    const folderRow = await screen.findByTestId('cloud-folder-row-fld-1');
    fireEvent.click(folderRow.querySelector('button.cloud-docs-row-main')!);
    await screen.findByTestId('cloud-doc-row-doc-in-folder');

    // Switch to Recent tab (stale currentFolderId === 'fld-1' in state)
    fireEvent.click(screen.getByTestId('cloud-docs-tab-recent'));
    await waitFor(() => expect(screen.getByTestId('cloud-docs-tab-recent').getAttribute('aria-selected')).toBe('true'));

    const triggerUploadInput = (inputEl: HTMLInputElement, file: File) => {
      Object.defineProperty(inputEl, 'files', { value: [file], configurable: true });
      fireEvent(inputEl, new Event('change', { bubbles: true }));
    };
    const input = screen.getByTestId('cloud-docs-panel').querySelector('input[type="file"]') as HTMLInputElement;
    const clickSpy = vi.spyOn(input, 'click');
    fireEvent.click(screen.getByTestId('cloud-docs-upload-btn'));
    expect(clickSpy).toHaveBeenCalledTimes(1);
    const pdf = new File(['%PDF'], 'Report.pdf', { type: 'application/pdf' });
    triggerUploadInput(input, pdf);

    await waitFor(() => expect(uploadCloudDocApiMock).toHaveBeenCalledWith(pdf, { folderId: null }));
    await waitFor(() => {
      expect(screen.getByTestId('cloud-docs-tab-my-docs').getAttribute('aria-selected')).toBe('true');
    });
    expect(await screen.findByTestId('cloud-doc-row-doc-root-up')).toBeTruthy();
    expect(screen.queryByTestId('cloud-doc-row-doc-in-folder')).toBeNull();
  });

  it('switches from recent to my_docs after drag-and-drop upload and renders the uploaded document', async () => {
    const uploadedDoc = makeDoc({ id: 'doc-drop-up', folderId: null, name: 'Deck.pdf', mimeType: 'application/pdf' });
    listCloudDocsApiMock
      .mockResolvedValueOnce({ folders: [], docs: [], sharedFolders: [], sharedDocs: [] })
      .mockResolvedValue({ folders: [], docs: [uploadedDoc], sharedFolders: [], sharedDocs: [] });
    uploadCloudDocApiMock.mockResolvedValueOnce({ doc: uploadedDoc });

    render(<CloudDocsPanel initialTab="recent" />);
    await waitFor(() => expect(screen.getByTestId('cloud-docs-recent-empty')).toBeTruthy());

    const body = screen.getByTestId('cloud-docs-panel').querySelector('.cloud-docs-body')!;
    const pdf = new File(['%PDF'], 'Deck.pdf', { type: 'application/pdf' });
    fireEvent.drop(body, { dataTransfer: { files: [pdf] } });

    await waitFor(() => expect(uploadCloudDocApiMock).toHaveBeenCalledWith(pdf, { folderId: null }));
    await waitFor(() => {
      expect(screen.getByTestId('cloud-docs-tab-my-docs').getAttribute('aria-selected')).toBe('true');
    });
    expect(await screen.findByTestId('cloud-doc-row-doc-drop-up')).toBeTruthy();
  });

  it('stays on recent when upload validation or API fails, and stays in subfolder when uploading inside my_docs subfolder', async () => {
    const folder = makeFolder({ id: 'fld-1', name: 'Archive' });
    const subDoc = makeDoc({ id: 'doc-sub-up', folderId: 'fld-1', name: 'SubSpec.pdf', mimeType: 'application/pdf' });

    listCloudDocsApiMock
      .mockResolvedValueOnce({ folders: [folder], docs: [], sharedFolders: [], sharedDocs: [] })
      .mockResolvedValue({ folders: [folder], docs: [subDoc], sharedFolders: [], sharedDocs: [] });
    uploadCloudDocApiMock
      .mockRejectedValueOnce(new Error('Upload quota reached'))
      .mockResolvedValueOnce({ doc: subDoc });

    render(<CloudDocsPanel initialTab="recent" />);
    await waitFor(() => expect(screen.getByTestId('cloud-docs-recent-empty')).toBeTruthy());

    const triggerUploadInput = (inputEl: HTMLInputElement, file: File) => {
      Object.defineProperty(inputEl, 'files', { value: [file], configurable: true });
      fireEvent(inputEl, new Event('change', { bubbles: true }));
    };
    const input = screen.getByTestId('cloud-docs-panel').querySelector('input[type="file"]') as HTMLInputElement;
    const badFile = new File(['x'], 'bad.exe', { type: 'application/octet-stream' });
    triggerUploadInput(input, badFile);
    await waitFor(() => expect(screen.getByTestId('cloud-docs-error')).toBeTruthy());
    expect(screen.getByTestId('cloud-docs-tab-recent').getAttribute('aria-selected')).toBe('true');

    const validFile = new File(['%PDF'], 'Fail.pdf', { type: 'application/pdf' });
    triggerUploadInput(input, validFile);
    await waitFor(() => expect(screen.getByTestId('cloud-docs-error').textContent).toContain('Upload quota reached'));
    expect(screen.getByTestId('cloud-docs-tab-recent').getAttribute('aria-selected')).toBe('true');

    // Now navigate to my_docs subfolder and upload there -> remains in the same subfolder
    fireEvent.click(screen.getByTestId('cloud-docs-tab-my-docs'));
    const folderRow = await screen.findByTestId('cloud-folder-row-fld-1');
    fireEvent.click(folderRow.querySelector('button.cloud-docs-row-main')!);

    const subFile = new File(['%PDF'], 'SubSpec.pdf', { type: 'application/pdf' });
    triggerUploadInput(input, subFile);

    await waitFor(() => expect(uploadCloudDocApiMock).toHaveBeenLastCalledWith(subFile, { folderId: 'fld-1' }));
    expect(screen.getByTestId('cloud-docs-tab-my-docs').getAttribute('aria-selected')).toBe('true');
    expect(await screen.findByTestId('cloud-doc-row-doc-sub-up')).toBeTruthy();
  });

  it('opens editable Recent cloud_doc and server_file items in edit mode even when openMode is view, while keeping viewer items readOnly', async () => {
    const ownedDoc = makeDoc({ id: 'doc-own-recent', name: 'Budget.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    const sharedEditorDoc: SharedCloudDocItem = {
      id: 'doc-shared-ed',
      name: 'SharedEdit.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      sizeBytes: 120,
      role: 'editor',
      allowDownload: true,
      updatedAt: 100,
      lastOpenedAt: null,
      ownerUsername: 'alice',
      sharedTeamName: null,
    };
    const sharedViewerDoc: SharedCloudDocItem = {
      id: 'doc-shared-view',
      name: 'SharedView.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      sizeBytes: 120,
      role: 'viewer',
      allowDownload: true,
      updatedAt: 100,
      lastOpenedAt: null,
      ownerUsername: 'alice',
      sharedTeamName: null,
    };
    const recItems: RecentDocumentItem[] = [
      {
        id: 'rec-own-cloud',
        userId: 'user-1',
        sourceKind: 'cloud_doc',
        sourceKey: 'cloud_doc:doc-own-recent',
        serverId: null,
        serverName: null,
        sessionName: null,
        filePath: null,
        cloudDocId: 'doc-own-recent',
        title: 'Budget.xlsx',
        mimeType: ownedDoc.mimeType,
        openMode: 'view',
        openCount: 2,
        lastOpenedAt: 300,
        createdAt: 100,
        accessible: true,
        serverOnline: true,
        accessReason: null,
        allowDownload: true,
      },
      {
        id: 'rec-srv-edit',
        userId: 'user-1',
        sourceKind: 'server_file',
        sourceKey: 'server_file:srv-1:/repo/plan.xlsx',
        serverId: 'srv-1',
        serverName: 'dev',
        sessionName: null,
        filePath: '/repo/plan.xlsx',
        cloudDocId: null,
        title: 'plan.xlsx',
        mimeType: ownedDoc.mimeType,
        openMode: 'view',
        openCount: 3,
        lastOpenedAt: 250,
        createdAt: 100,
        accessible: true,
        serverOnline: true,
        accessReason: null,
        role: 'editor',
      },
      {
        id: 'rec-cloud-viewer',
        userId: 'user-1',
        sourceKind: 'cloud_doc',
        sourceKey: 'cloud_doc:doc-shared-view',
        serverId: null,
        serverName: null,
        sessionName: null,
        filePath: null,
        cloudDocId: 'doc-shared-view',
        title: 'SharedView.docx',
        mimeType: sharedViewerDoc.mimeType,
        openMode: 'view',
        openCount: 1,
        lastOpenedAt: 200,
        createdAt: 100,
        accessible: true,
        serverOnline: true,
        accessReason: null,
        role: 'viewer',
        allowDownload: true,
      },
    ];
    listCloudDocsApiMock.mockResolvedValue({
      folders: [],
      docs: [ownedDoc],
      sharedFolders: [],
      sharedDocs: [sharedEditorDoc, sharedViewerDoc],
    });
    listRecentDocumentsApiMock.mockResolvedValue({ items: recItems });

    render(<CloudDocsPanel initialTab="recent" />);
    await waitFor(() => expect(screen.getByTestId('recent-doc-row-rec-own-cloud')).toBeTruthy());

    // 1. Owned Recent cloud_doc (even with missing role & openMode='view') -> readOnly=false, initialMode='edit'
    fireEvent.click(screen.getByTestId('recent-doc-row-rec-own-cloud').querySelector('button.cloud-docs-row-main')!);
    let preview = await screen.findByTestId('mock-office-preview');
    expect(preview.getAttribute('data-read-only')).toBe('false');
    expect(preview.getAttribute('data-initial-mode')).toBe('edit');
    fireEvent.click(screen.getByTestId('cloud-docs-preview-back'));

    // 2. Editable server_file in Recent (with openMode='view' from a prior preview switch) -> readOnly=false, initialMode='edit'
    fireEvent.click((await screen.findByTestId('recent-doc-row-rec-srv-edit')).querySelector('button.cloud-docs-row-main')!);
    preview = await screen.findByTestId('mock-office-preview');
    expect(preview.getAttribute('data-read-only')).toBe('false');
    expect(preview.getAttribute('data-initial-mode')).toBe('edit');
    fireEvent.click(screen.getByTestId('cloud-docs-preview-back'));

    // 3. Viewer Recent cloud_doc -> strictly readOnly=true, initialMode='view'
    fireEvent.click((await screen.findByTestId('recent-doc-row-rec-cloud-viewer')).querySelector('button.cloud-docs-row-main')!);
    preview = await screen.findByTestId('mock-office-preview');
    expect(preview.getAttribute('data-read-only')).toBe('true');
    expect(preview.getAttribute('data-initial-mode')).toBe('view');
  });

  it('defaults editable cloud docs and server files to view initialMode on <=768px mobile viewports', async () => {
    const origInnerWidth = window.innerWidth;
    const origMatchMedia = window.matchMedia;
    const setViewport = (width: number) => {
      Object.defineProperty(window, 'innerWidth', {
        configurable: true,
        writable: true,
        value: width,
      });
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        writable: true,
        value: vi.fn((query: string) => ({
          matches: query.includes('max-width: 768px') ? width <= 768 : false,
          media: query,
          onchange: null,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          addListener: vi.fn(),
          removeListener: vi.fn(),
          dispatchEvent: vi.fn(),
        })),
      });
    };

    try {
      setViewport(375);
      const ownedDoc: CloudDocItem = {
        id: 'doc-mobile-own',
        folderId: null,
        name: 'MobileBudget.xlsx',
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        sizeBytes: 240,
        createdAt: 100,
        updatedAt: 100,
        lastOpenedAt: null,
      };
      const recItems: RecentDocumentItem[] = [
        {
          id: 'rec-mobile-cloud',
          userId: 'user-1',
          sourceKind: 'cloud_doc',
          sourceKey: 'cloud_doc:doc-mobile-own',
          serverId: null,
          serverName: null,
          sessionName: null,
          filePath: null,
          cloudDocId: 'doc-mobile-own',
          title: 'MobileBudget.xlsx',
          mimeType: ownedDoc.mimeType,
          openMode: 'edit',
          openCount: 1,
          lastOpenedAt: 300,
          createdAt: 100,
          accessible: true,
          serverOnline: true,
          accessReason: null,
          allowDownload: true,
        },
        {
          id: 'rec-mobile-srv',
          userId: 'user-1',
          sourceKind: 'server_file',
          sourceKey: 'server_file:srv-1:/repo/mobile.xlsx',
          serverId: 'srv-1',
          serverName: 'dev',
          sessionName: null,
          filePath: '/repo/mobile.xlsx',
          cloudDocId: null,
          title: 'mobile.xlsx',
          mimeType: ownedDoc.mimeType,
          openMode: 'edit',
          openCount: 1,
          lastOpenedAt: 250,
          createdAt: 100,
          accessible: true,
          serverOnline: true,
          accessReason: null,
          role: 'editor',
        },
      ];
      listCloudDocsApiMock.mockResolvedValue({
        folders: [],
        docs: [ownedDoc],
        sharedFolders: [],
        sharedDocs: [],
      });
      listRecentDocumentsApiMock.mockResolvedValue({ items: recItems });

      render(<CloudDocsPanel initialTab="recent" />);
      await waitFor(() => expect(screen.getByTestId('recent-doc-row-rec-mobile-cloud')).toBeTruthy());

      // 1. Mobile (375px) + editable Cloud Doc -> readOnly=false, initialMode='view'
      fireEvent.click(screen.getByTestId('recent-doc-row-rec-mobile-cloud').querySelector('button.cloud-docs-row-main')!);
      let preview = await screen.findByTestId('mock-office-preview');
      expect(preview.getAttribute('data-read-only')).toBe('false');
      expect(preview.getAttribute('data-initial-mode')).toBe('view');

      // Resizing a non-mobile desktop viewport from 375px to 1280px synchronously updates derived initialMode to 'edit'
      setViewport(1280);
      fireEvent(window, new Event('resize'));
      expect(preview.getAttribute('data-initial-mode')).toBe('edit');

      fireEvent.click(screen.getByTestId('cloud-docs-preview-back'));

      // 2. Mobile (375px) + editable server_file -> readOnly=false, initialMode='view'
      setViewport(375);
      fireEvent.click((await screen.findByTestId('recent-doc-row-rec-mobile-srv')).querySelector('button.cloud-docs-row-main')!);
      preview = await screen.findByTestId('mock-office-preview');
      expect(preview.getAttribute('data-read-only')).toBe('false');
      expect(preview.getAttribute('data-initial-mode')).toBe('view');
    } finally {
      Object.defineProperty(window, 'innerWidth', {
        configurable: true,
        writable: true,
        value: origInnerWidth,
      });
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        writable: true,
        value: origMatchMedia,
      });
    }
  });

  it('displays ownerName, shared team chip, and shared role badge in Recent tab and filters by owner/team without leaking on inaccessible items', async () => {
    const recItems: RecentDocumentItem[] = [
      {
        id: 'rec-team-shared',
        sourceType: 'cloud_doc',
        sourceKey: 'cloud_doc:doc-team',
        title: '机房账号统计.xlsx',
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        serverId: null,
        serverName: null,
        filePath: null,
        cloudDocId: 'doc-team',
        lastOpenedAt: 500,
        accessible: true,
        accessReason: null,
        role: 'editor',
        isOwner: false,
        ownerName: 'kk',
        sharedTeamName: '云科',
      },
      {
        id: 'rec-direct-shared',
        sourceType: 'cloud_doc',
        sourceKey: 'cloud_doc:doc-direct',
        title: 'DirectSpec.docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        serverId: null,
        serverName: null,
        filePath: null,
        cloudDocId: 'doc-direct',
        lastOpenedAt: 400,
        accessible: true,
        accessReason: null,
        role: 'viewer',
        isOwner: false,
        ownerName: 'alice',
        sharedTeamName: null,
      },
      {
        id: 'rec-owned',
        sourceType: 'cloud_doc',
        sourceKey: 'cloud_doc:doc-owned',
        title: 'MyPlan.docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        serverId: null,
        serverName: null,
        filePath: null,
        cloudDocId: 'doc-owned',
        lastOpenedAt: 300,
        accessible: true,
        accessReason: null,
        role: 'editor',
        isOwner: true,
        ownerName: 'bob',
        sharedTeamName: null,
      },
      {
        id: 'rec-legacy-no-owner',
        sourceType: 'server_file',
        sourceKey: 'server_file:srv-1:/repo/Legacy.docx',
        title: 'Legacy.docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        serverId: 'srv-1',
        serverName: 'Node A',
        filePath: '/repo/Legacy.docx',
        cloudDocId: null,
        lastOpenedAt: 200,
        accessible: true,
        accessReason: null,
      },
      {
        id: 'rec-denied',
        sourceType: 'cloud_doc',
        sourceKey: 'cloud_doc:doc-denied',
        title: 'Secret.xlsx',
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        serverId: null,
        serverName: null,
        filePath: null,
        cloudDocId: 'doc-denied',
        lastOpenedAt: 100,
        accessible: false,
        accessReason: 'access_denied',
        isOwner: false,
        ownerName: 'hidden-owner',
        sharedTeamName: 'hidden-team',
      },
    ];
    listRecentDocumentsApiMock.mockResolvedValue({ items: recItems });

    render(<CloudDocsPanel initialTab="recent" />);
    await waitFor(() => expect(screen.getByTestId('recent-doc-row-rec-team-shared')).toBeTruthy());

    const teamDetails = screen.getByTestId('recent-doc-row-rec-team-shared').querySelector('.cloud-docs-row-col.is-details')!;
    expect(teamDetails.textContent).toContain('kk');
    expect(teamDetails.textContent).toContain('云科');
    expect(teamDetails.textContent).toContain('Editor');
    const teamChip = teamDetails.querySelector('.cloud-docs-team-chip');
    expect(teamChip).toBeTruthy();
    expect(teamChip?.querySelector('svg')).toBeTruthy();

    const directDetails = screen.getByTestId('recent-doc-row-rec-direct-shared').querySelector('.cloud-docs-row-col.is-details')!;
    expect(directDetails.textContent).toContain('alice');
    expect(directDetails.textContent).toContain('Viewer');
    expect(directDetails.querySelector('.cloud-docs-team-chip')).toBeNull();

    const ownedDetails = screen.getByTestId('recent-doc-row-rec-owned').querySelector('.cloud-docs-row-col.is-details')!;
    expect(ownedDetails.textContent).toContain('bob');
    expect(ownedDetails.querySelector('.cloud-docs-team-chip')).toBeNull();
    expect(ownedDetails.textContent).not.toContain('Editor');

    const legacyDetails = screen.getByTestId('recent-doc-row-rec-legacy-no-owner').querySelector('.cloud-docs-row-col.is-details')!;
    expect(legacyDetails.textContent).toContain('Node A');
    expect(legacyDetails.textContent).toContain('/repo/Legacy.docx');

    const deniedDetails = screen.getByTestId('recent-doc-row-rec-denied').querySelector('.cloud-docs-row-col.is-details')!;
    expect(deniedDetails.textContent).not.toContain('hidden-owner');
    expect(deniedDetails.textContent).not.toContain('hidden-team');
    expect(deniedDetails.querySelector('.cloud-docs-team-chip')).toBeNull();

    // Search filters recent items by sharedTeamName and ownerName
    const searchInput = screen.getByTestId('cloud-docs-search') as HTMLInputElement;
    fireEvent.input(searchInput, { target: { value: '云科' } });
    await waitFor(() => {
      expect(screen.getByTestId('recent-doc-row-rec-team-shared')).toBeTruthy();
      expect(screen.queryByTestId('recent-doc-row-rec-direct-shared')).toBeNull();
      expect(screen.queryByTestId('recent-doc-row-rec-owned')).toBeNull();
    });

    fireEvent.input(searchInput, { target: { value: 'alice' } });
    await waitFor(() => {
      expect(screen.getByTestId('recent-doc-row-rec-direct-shared')).toBeTruthy();
      expect(screen.queryByTestId('recent-doc-row-rec-team-shared')).toBeNull();
    });
  });

  it('renders AI Skill badges for auto-matched/pinned items and toggles AI index mode on folders and docs', async () => {
    expect(readStylesheetWithImports(stylesPath)).toContain('.cloud-docs-badge.is-ai');
    const skillFolder = makeFolder({ id: 'fld-skills', name: 'Skills', aiIndexMode: 'auto' });
    const excludedFolder = makeFolder({ id: 'fld-excl', name: 'Archive', aiIndexMode: 'exclude' });
    const normalFolder = makeFolder({ id: 'fld-plain', name: 'Finance', aiIndexMode: 'auto' });
    const pinnedDoc = makeDoc({ id: 'doc-pin', name: 'Playbook.docx', aiIndexMode: 'pin', aiSummary: 'Runbook' });
    const pinnedUnderExcluded = makeDoc({ id: 'doc-pin-excl', folderId: 'fld-excl', name: 'BlockedPin.md', aiIndexMode: 'pin' });
    const normalDoc = makeDoc({ id: 'doc-plain', name: 'Budget.xlsx', aiIndexMode: 'auto' });

    listCloudDocsApiMock.mockResolvedValue({
      folders: [skillFolder, excludedFolder, normalFolder],
      docs: [pinnedDoc, pinnedUnderExcluded, normalDoc],
      sharedFolders: [],
      sharedDocs: [],
    });
    updateCloudDocFolderApiMock.mockResolvedValue({
      folder: { ...normalFolder, aiIndexMode: 'pin' },
    });
    updateCloudDocApiMock.mockResolvedValue({
      doc: { ...normalDoc, aiIndexMode: 'pin' },
    });

    render(<CloudDocsPanel initialTab="my_docs" />);

    await waitFor(() => {
      expect(screen.getByTestId('cloud-folder-ai-badge-fld-skills')).toBeTruthy();
      expect(screen.getByTestId('cloud-doc-ai-badge-doc-pin')).toBeTruthy();
    });
    expect(screen.queryByTestId('cloud-folder-ai-badge-fld-plain')).toBeNull();
    expect(screen.queryByTestId('cloud-doc-ai-badge-doc-plain')).toBeNull();

    // Descendant pin inside an excluded ancestor must NOT show AI Skill badge
    fireEvent.click(screen.getByText('Archive'));
    await waitFor(() => {
      expect(screen.getByTestId('cloud-doc-row-doc-pin-excl')).toBeTruthy();
    });
    expect(screen.queryByTestId('cloud-doc-ai-badge-doc-pin-excl')).toBeNull();
    fireEvent.click(screen.getByText('Root'));

    // Pin normal folder via overflow menu
    fireEvent.click(screen.getByTestId('cloud-folder-more-fld-plain'));
    fireEvent.click(screen.getByTestId('ai-index-cloud-folder-fld-plain'));
    await waitFor(() => {
      expect(updateCloudDocFolderApiMock).toHaveBeenCalledWith('fld-plain', { aiIndexMode: 'pin' });
      expect(listCloudDocsApiMock).toHaveBeenCalledTimes(2);
    });

    // Exclude auto-matched "Skills" folder via overflow menu
    fireEvent.click(await screen.findByTestId('cloud-folder-more-fld-skills'));
    fireEvent.click(screen.getByTestId('ai-index-cloud-folder-fld-skills'));
    await waitFor(() => {
      expect(updateCloudDocFolderApiMock).toHaveBeenCalledWith('fld-skills', { aiIndexMode: 'exclude' });
      expect(listCloudDocsApiMock).toHaveBeenCalledTimes(3);
    });

    // Pin normal doc via overflow menu
    fireEvent.click(await screen.findByTestId('cloud-doc-more-doc-plain'));
    fireEvent.click(screen.getByTestId('ai-index-cloud-doc-doc-plain'));
    await waitFor(() => {
      expect(updateCloudDocApiMock).toHaveBeenCalledWith('doc-plain', { aiIndexMode: 'pin' });
    });
  });

  it('hides AI Skill badges in Shared tab when owner private ancestor is excluded (aiAncestorExcluded=true)', async () => {
    listCloudDocsApiMock.mockResolvedValue({
      folders: [],
      docs: [],
      sharedFolders: [
        {
          id: 'sf-excl', userId: 'u-alice', parentId: 'priv-excl-parent', name: 'Skills', aiIndexMode: 'pin',
          aiAncestorExcluded: true, createdAt: 1, updatedAt: 1, role: 'viewer', allowDownload: true,
          ownerName: 'Alice', ownerUsername: 'alice', sharedTeamName: null,
        },
        {
          id: 'sf-ok', userId: 'u-alice', parentId: 'priv-ok-parent', name: 'Skills', aiIndexMode: 'auto',
          aiAncestorExcluded: false, createdAt: 1, updatedAt: 1, role: 'viewer', allowDownload: true,
          ownerName: 'Alice', ownerUsername: 'alice', sharedTeamName: null,
        },
      ],
      sharedDocs: [
        {
          id: 'sd-excl', userId: 'u-alice', folderId: 'priv-excl-parent', name: 'SKILL.md', ext: '.md',
          mimeType: 'text/markdown', sizeBytes: 10, docVersion: 1, aiIndexMode: 'pin', aiSummary: 'Hidden',
          aiAncestorExcluded: true, createdAt: 1, updatedAt: 1, lastOpenedAt: null,
          role: 'viewer', allowDownload: true, ownerName: 'Alice', ownerUsername: 'alice',
          sharedVia: 'doc', sharedTeamName: null, folderName: null,
        },
        {
          id: 'sd-ok', userId: 'u-alice', folderId: null, name: 'SKILL.md', ext: '.md',
          mimeType: 'text/markdown', sizeBytes: 10, docVersion: 1, aiIndexMode: 'auto', aiSummary: 'Visible',
          aiAncestorExcluded: false, createdAt: 1, updatedAt: 1, lastOpenedAt: null,
          role: 'viewer', allowDownload: true, ownerName: 'Alice', ownerUsername: 'alice',
          sharedVia: 'doc', sharedTeamName: null, folderName: null,
        },
      ],
    });

    render(<CloudDocsPanel initialTab="shared" />);

    await waitFor(() => {
      expect(screen.getByTestId('shared-cloud-folder-row-sf-excl')).toBeTruthy();
      expect(screen.getByTestId('shared-cloud-folder-ai-badge-sf-ok')).toBeTruthy();
      expect(screen.getByTestId('shared-cloud-doc-ai-badge-sd-ok')).toBeTruthy();
    });
    expect(screen.queryByTestId('shared-cloud-folder-ai-badge-sf-excl')).toBeNull();
    expect(screen.queryByTestId('shared-cloud-doc-ai-badge-sd-excl')).toBeNull();
  });

  it('prevents browser zoom wheel and keyboard shortcuts from escaping CloudDocsPanel in both list and preview modes', async () => {
    const doc = makeDoc({ id: 'doc-zoom', name: 'ZoomSpec.docx' });
    listCloudDocsApiMock.mockResolvedValue({
      folders: [],
      docs: [doc],
      sharedFolders: [],
      sharedDocs: [],
    });

    const outer = document.createElement('div');
    const outerWheel = vi.fn();
    const outerKey = vi.fn();
    outer.addEventListener('wheel', outerWheel);
    outer.addEventListener('keydown', outerKey);
    document.body.appendChild(outer);

    try {
      render(<CloudDocsPanel initialTab="my_docs" />, { container: outer });
      const panel = await screen.findByTestId('cloud-docs-panel');

      // List mode blocks Ctrl+wheel and Ctrl+=
      const ctrlWheel = new WheelEvent('wheel', { bubbles: true, cancelable: true, ctrlKey: true, deltaY: -120 });
      panel.dispatchEvent(ctrlWheel);
      expect(ctrlWheel.defaultPrevented).toBe(true);
      expect(outerWheel).not.toHaveBeenCalled();

      const ctrlPlus = new KeyboardEvent('keydown', { key: '=', code: 'Equal', ctrlKey: true, bubbles: true, cancelable: true });
      panel.dispatchEvent(ctrlPlus);
      expect(ctrlPlus.defaultPrevented).toBe(true);
      expect(outerKey).not.toHaveBeenCalled();

      // Plain wheel still propagates
      const normalWheel = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 60 });
      panel.dispatchEvent(normalWheel);
      expect(normalWheel.defaultPrevented).toBe(false);
      expect(outerWheel).toHaveBeenCalledTimes(1);

      // Switch to preview mode and confirm guard remains active on preview root
      fireEvent.click((await screen.findByTestId('cloud-doc-row-doc-zoom')).querySelector('button.cloud-docs-row-main')!);
      const previewPanel = await screen.findByTestId('cloud-docs-panel');
      const previewMetaWheel = new WheelEvent('wheel', { bubbles: true, cancelable: true, metaKey: true, deltaY: -100 });
      previewPanel.dispatchEvent(previewMetaWheel);
      expect(previewMetaWheel.defaultPrevented).toBe(true);
      expect(outerWheel).toHaveBeenCalledTimes(1);
    } finally {
      outer.remove();
    }
  });

  it('renders trimmed aiSummary subtitles with full hover titles across own/shared list and grid views and updates live on edit', async () => {
    const longSummary = '这是一个用于验证超长 AI 一句话摘要截断与悬浮全文提示的测试文案 — architecture overview, API boundaries https://example.com/docs/v2/spec-architecture-summary-with-extra-long-suffix-0123456789abcdef';
    const ownWithSummary = makeDoc({
      id: 'doc-sum-1',
      name: 'Architecture.docx',
      aiSummary: `  ${longSummary}  `,
    });
    const ownWhitespace = makeDoc({
      id: 'doc-sum-empty',
      name: 'BlankNotes.docx',
      aiSummary: '   \n\t  ',
    });
    const ownNoSummary = makeDoc({
      id: 'doc-sum-none',
      name: 'Legacy.docx',
    });
    const sharedWithSummary: SharedCloudDocItem = {
      id: 'sdoc-sum-1',
      userId: 'u-alice',
      folderId: null,
      name: 'SharedRunbook.md',
      ext: '.md',
      mimeType: 'text/markdown',
      sizeBytes: 512,
      docVersion: 1,
      aiIndexMode: 'auto',
      aiSummary: 'On-call runbook for shared deployment recovery and rollback steps.',
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_100_000,
      lastOpenedAt: null,
      role: 'viewer',
      allowDownload: true,
      ownerName: 'Alice',
      ownerUsername: 'alice',
      sharedVia: 'doc',
      sharedTeamName: null,
      folderName: null,
    };
    const sharedEmpty: SharedCloudDocItem = {
      ...sharedWithSummary,
      id: 'sdoc-sum-empty',
      name: 'SharedRaw.docx',
      ext: '.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      aiSummary: '',
    };

    const updatedSummary = 'Updated concise summary after editing metadata cleanly.';
    let currentDocs = [ownWithSummary, ownWhitespace, ownNoSummary];
    listCloudDocsApiMock.mockImplementation(async () => ({
      folders: [],
      docs: currentDocs,
      sharedFolders: [],
      sharedDocs: [sharedWithSummary, sharedEmpty],
    }));
    updateCloudDocApiMock.mockImplementation(async (id: string, body: { name?: string; aiSummary?: string }) => {
      const nextSummary = body.aiSummary ?? '';
      currentDocs = currentDocs.map((d) => (d.id === id ? { ...d, name: body.name ?? d.name, aiSummary: nextSummary } : d));
      const updatedDoc = currentDocs.find((d) => d.id === id)!;
      return { ok: true, doc: updatedDoc };
    });

    render(<CloudDocsPanel initialTab="my_docs" />);

    // Own docs (list view)
    const ownSub = await screen.findByTestId('cloud-doc-subtitle-doc-sum-1');
    expect(ownSub.className).toContain('cloud-docs-row-subtitle');
    expect(ownSub.textContent).toBe(longSummary);
    expect(ownSub.getAttribute('title')).toBe(longSummary);
    expect(ownSub.parentElement?.className).toContain('cloud-docs-row-meta');
    expect(ownSub.previousElementSibling?.className).toContain('cloud-docs-row-title');

    expect(screen.queryByTestId('cloud-doc-subtitle-doc-sum-empty')).toBeNull();
    expect(screen.queryByTestId('cloud-doc-subtitle-doc-sum-none')).toBeNull();

    // Own docs (grid view)
    fireEvent.click(screen.getByTestId('cloud-docs-view-grid'));
    const ownRowGrid = screen.getByTestId('cloud-doc-row-doc-sum-1');
    expect(ownRowGrid.className).toContain('is-card');
    const ownSubGrid = screen.getByTestId('cloud-doc-subtitle-doc-sum-1');
    expect(ownSubGrid.getAttribute('title')).toBe(longSummary);
    expect(screen.queryByTestId('cloud-doc-subtitle-doc-sum-empty')).toBeNull();

    // Shared docs (grid + list views)
    fireEvent.click(screen.getByTestId('cloud-docs-tab-shared'));
    const sharedSubGrid = await screen.findByTestId('cloud-doc-subtitle-sdoc-sum-1');
    expect(screen.getByTestId('shared-cloud-doc-row-sdoc-sum-1').className).toContain('is-card');
    expect(sharedSubGrid.textContent).toBe('On-call runbook for shared deployment recovery and rollback steps.');
    expect(sharedSubGrid.getAttribute('title')).toBe('On-call runbook for shared deployment recovery and rollback steps.');
    expect(screen.queryByTestId('cloud-doc-subtitle-sdoc-sum-empty')).toBeNull();

    fireEvent.click(screen.getByTestId('cloud-docs-view-list'));
    expect(screen.getByTestId('shared-cloud-doc-row-sdoc-sum-1').className).not.toContain('is-card');
    expect(screen.getByTestId('cloud-doc-subtitle-sdoc-sum-1').getAttribute('title')).toBe(
      'On-call runbook for shared deployment recovery and rollback steps.',
    );

    // Edit aiSummary via rename modal -> subtitle and tooltip update live, then clear -> subtitle disappears
    fireEvent.click(screen.getByTestId('cloud-docs-tab-my-docs'));
    fireEvent.click(await screen.findByTestId('cloud-doc-more-doc-sum-1'));
    fireEvent.click(screen.getByTestId('rename-cloud-doc-doc-sum-1'));
    const summaryInput = screen.getByTestId('cloud-docs-ai-summary-input') as HTMLInputElement;
    fireEvent.input(summaryInput, { target: { value: updatedSummary } });
    fireEvent.click(screen.getByTestId('cloud-docs-rename-submit'));

    await waitFor(() => {
      const el = screen.getByTestId('cloud-doc-subtitle-doc-sum-1');
      expect(el.textContent).toBe(updatedSummary);
      expect(el.getAttribute('title')).toBe(updatedSummary);
    });

    fireEvent.click(screen.getByTestId('cloud-doc-more-doc-sum-1'));
    fireEvent.click(screen.getByTestId('rename-cloud-doc-doc-sum-1'));
    fireEvent.input(screen.getByTestId('cloud-docs-ai-summary-input'), { target: { value: '   ' } });
    fireEvent.click(screen.getByTestId('cloud-docs-rename-submit'));

    await waitFor(() => {
      expect(screen.queryByTestId('cloud-doc-subtitle-doc-sum-1')).toBeNull();
    });
  });

  it('keeps single-line ellipsis truncation CSS on .cloud-docs-row-subtitle', () => {
    const css = readStylesheetWithImports(stylesPath);
    expect(css).toMatch(
      /\.cloud-docs-row-subtitle\s*\{[^}]*color:\s*#94a3b8;[^}]*min-width:\s*0;[^}]*max-width:\s*100%;[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;/s,
    );
  });

  it('generates or updates a single doc summary via row menu, context menu, and inline edit form and surfaces skip/queued/error states', async () => {
    const doc = makeDoc({ id: 'doc-gen-1', name: 'Design.md', aiSummary: null });
    let currentDoc = doc;
    listCloudDocsApiMock.mockImplementation(async () => ({
      folders: [],
      docs: [currentDoc],
      sharedFolders: [],
      sharedDocs: [],
    }));

    const generatedDoc = makeDoc({
      id: 'doc-gen-1',
      name: 'Design.md',
      aiSummary: 'Generated design architecture overview.',
    });
    generateCloudDocSummaryApiMock
      .mockImplementationOnce(async () => {
        currentDoc = generatedDoc;
        return {
          status: 'completed',
          summary: generatedDoc.aiSummary,
          doc: generatedDoc,
        };
      })
      .mockResolvedValueOnce({
        status: 'skipped_unchanged',
        summary: generatedDoc.aiSummary,
        doc: generatedDoc,
      })
      .mockResolvedValueOnce({
        status: 'queued',
        summary: null,
        doc: currentDoc,
      })
      .mockResolvedValueOnce({
        status: 'skipped_empty',
        summary: null,
        doc: currentDoc,
      })
      .mockRejectedValueOnce(new Error('compression_model_unavailable'));

    render(<CloudDocsPanel initialTab="my_docs" />);
    await screen.findByTestId('cloud-doc-row-doc-gen-1');

    // 1. Row ... menu -> completed updates subtitle live & shows notice
    fireEvent.click(screen.getByTestId('cloud-doc-more-doc-gen-1'));
    fireEvent.click(screen.getByTestId('generate-summary-cloud-doc-doc-gen-1'));
    await waitFor(() => {
      expect(generateCloudDocSummaryApiMock).toHaveBeenCalledWith('doc-gen-1');
      expect(screen.getByTestId('cloud-doc-row-doc-gen-1').textContent).toContain('Generated design architecture overview.');
      expect(screen.getByTestId('cloud-docs-summary-notice')).toBeTruthy();
    });

    // 2. Context menu -> skipped_unchanged notice
    fireEvent.contextMenu(screen.getByTestId('cloud-doc-row-doc-gen-1'), { clientX: 80, clientY: 100 });
    fireEvent.click(await screen.findByTestId('cloud-docs-ctx-generate-summary'));
    await waitFor(() => {
      expect(generateCloudDocSummaryApiMock).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId('cloud-docs-summary-notice').textContent).toMatch(/unchanged|未变化|无需/i);
    });

    // 3. Inline edit form generate button -> queued, then skipped_empty, then unavailable error
    fireEvent.click(screen.getByTestId('cloud-doc-more-doc-gen-1'));
    fireEvent.click(screen.getByTestId('rename-cloud-doc-doc-gen-1'));
    const generateInlineBtn = await screen.findByTestId('cloud-docs-ai-summary-generate-btn');

    fireEvent.click(generateInlineBtn);
    await waitFor(() => {
      expect(generateCloudDocSummaryApiMock).toHaveBeenCalledTimes(3);
      expect(screen.getByTestId('cloud-docs-summary-notice').textContent).toMatch(/queued|后台/i);
    });

    fireEvent.click(generateInlineBtn);
    await waitFor(() => {
      expect(generateCloudDocSummaryApiMock).toHaveBeenCalledTimes(4);
      expect(screen.getByTestId('cloud-docs-summary-notice').textContent).toMatch(/no extractable|无可提取/i);
    });

    fireEvent.click(generateInlineBtn);
    await waitFor(() => {
      expect(generateCloudDocSummaryApiMock).toHaveBeenCalledTimes(5);
      expect(screen.getByTestId('cloud-docs-summary-notice').textContent).toMatch(/compression model|未配置压缩模型/i);
    });
  });

  it('generates recursive folder summaries via folder row menu, folder context menu, and toolbar while hiding own actions in Shared tab', async () => {
    const folder = makeFolder({ id: 'fld-gen', name: 'Specs' });
    const rootDoc = makeDoc({ id: 'doc-root-1', name: 'Root.md', folderId: null, aiSummary: null });
    const childDoc = makeDoc({ id: 'doc-child-1', name: 'Child.md', folderId: 'fld-gen', aiSummary: null });
    const sharedDoc: SharedCloudDocItem = {
      id: 'sdoc-ro-1',
      userId: 'u-alice',
      folderId: null,
      name: 'Shared.md',
      ext: '.md',
      mimeType: 'text/markdown',
      sizeBytes: 128,
      docVersion: 1,
      aiIndexMode: 'auto',
      aiSummary: null,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_100_000,
      lastOpenedAt: null,
      role: 'viewer',
      allowDownload: true,
      ownerName: 'Alice',
      ownerUsername: 'alice',
      sharedVia: 'doc',
      sharedTeamName: null,
      folderName: null,
    };

    let currentDocs = [rootDoc, childDoc];
    listCloudDocsApiMock.mockImplementation(async (opts?: { folderId?: string | null }) => ({
      folders: opts?.folderId ? [] : [folder],
      docs: opts?.folderId === 'fld-gen' ? [currentDocs[1]] : [currentDocs[0]],
      sharedFolders: [],
      sharedDocs: [sharedDoc],
    }));

    const updatedChild = { ...childDoc, aiSummary: 'Child spec summary.' };
    const updatedRoot = { ...rootDoc, aiSummary: 'Root overview summary.' };

    generateCloudDocFolderSummariesApiMock
      .mockImplementationOnce(async () => {
        currentDocs = [rootDoc, updatedChild];
        return {
          total: 2,
          completed: 1,
          queued: 0,
          skippedUnchanged: 1,
          skippedEmpty: 0,
          failed: 0,
          unavailable: 0,
          truncated: false,
          nextCursor: null,
          queuedDocIds: [],
          updatedDocs: [updatedChild],
        };
      })
      .mockResolvedValueOnce({
        total: 2,
        completed: 0,
        queued: 0,
        skippedUnchanged: 2,
        skippedEmpty: 0,
        failed: 0,
        unavailable: 0,
        truncated: false,
        nextCursor: null,
        queuedDocIds: [],
        updatedDocs: [],
      })
      .mockImplementationOnce(async () => {
        currentDocs = [updatedRoot, updatedChild];
        return {
          total: 2,
          completed: 1,
          queued: 0,
          skippedUnchanged: 1,
          skippedEmpty: 0,
          failed: 0,
          unavailable: 0,
          truncated: false,
          nextCursor: null,
          queuedDocIds: [],
          updatedDocs: [updatedRoot],
        };
      });

    render(<CloudDocsPanel initialTab="my_docs" />);
    await screen.findByTestId('cloud-folder-row-fld-gen');
    await screen.findByTestId('cloud-doc-row-doc-root-1');

    // 1. Folder row ... menu
    fireEvent.click(screen.getByTestId('cloud-folder-more-fld-gen'));
    fireEvent.click(screen.getByTestId('generate-summaries-cloud-folder-fld-gen'));
    await waitFor(() => {
      expect(generateCloudDocFolderSummariesApiMock).toHaveBeenCalledWith('fld-gen', null);
      expect(screen.getByTestId('cloud-docs-summary-notice')).toBeTruthy();
    });

    // 2. Folder context menu -> all unchanged notice
    fireEvent.contextMenu(screen.getByTestId('cloud-folder-row-fld-gen'), { clientX: 60, clientY: 80 });
    fireEvent.click(await screen.findByTestId('cloud-docs-ctx-generate-folder-summaries'));
    await waitFor(() => {
      expect(generateCloudDocFolderSummariesApiMock).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId('cloud-docs-summary-notice').textContent).toMatch(/up-to-date|already up to date|均已是最新/i);
    });

    // 3. Root toolbar button calls generateCloudDocFolderSummariesApi(null, null) and updates visible root doc subtitle live
    fireEvent.click(screen.getByTestId('cloud-docs-generate-folder-summaries-btn'));
    await waitFor(() => {
      expect(generateCloudDocFolderSummariesApiMock).toHaveBeenNthCalledWith(3, null, null);
      expect(screen.getByTestId('cloud-doc-row-doc-root-1').textContent).toContain('Root overview summary.');
    });

    // 4. Shared tab does NOT show own generate actions
    fireEvent.click(screen.getByTestId('cloud-docs-tab-shared'));
    await screen.findByTestId('shared-cloud-doc-row-sdoc-ro-1');
    expect(screen.queryByTestId('cloud-docs-generate-folder-summaries-btn')).toBeNull();
    fireEvent.contextMenu(screen.getByTestId('shared-cloud-doc-row-sdoc-ro-1'), { clientX: 60, clientY: 80 });
    await screen.findByTestId('cloud-docs-context-menu');
    expect(screen.queryByTestId('cloud-docs-ctx-generate-summary')).toBeNull();
  });

  it('polls queued summaries past first refresh, preserves inline drafts on skipped_unchanged, and shows mixed/truncated folder results with cursor continuation', async () => {
    const queuedDoc = makeDoc({ id: 'doc-poll-1', name: 'AsyncSpec.md', aiSummary: null });
    const draftDoc = makeDoc({ id: 'doc-draft-1', name: 'DraftNotes.md', aiSummary: 'Existing server summary' });
    let pollCalls = 0;

    listCloudDocsApiMock.mockImplementation(async () => {
      pollCalls += 1;
      // Call 1: initial mount; Call 2: first queued poll (still pending on daemon); Call 3+: daemon completed!
      const updatedQueued = pollCalls >= 3
        ? { ...queuedDoc, aiSummary: 'Daemon summary arrived after first poll.', updatedAt: queuedDoc.updatedAt + 5000 }
        : queuedDoc;
      return {
        folders: [],
        docs: [updatedQueued, draftDoc],
        sharedFolders: [],
        sharedDocs: [],
      };
    });

    generateCloudDocSummaryApiMock
      .mockResolvedValueOnce({ status: 'skipped_unchanged', doc: draftDoc })
      .mockResolvedValueOnce({ status: 'queued' });

    generateCloudDocFolderSummariesApiMock
      .mockResolvedValueOnce({
        total: 105,
        completed: 0,
        queued: 0,
        skippedUnchanged: 2,
        skippedEmpty: 1,
        failed: 1,
        unavailable: 1,
        truncated: true,
        nextCursor: 'doc-100',
        queuedDocIds: [],
        updatedDocs: [],
      })
      .mockResolvedValueOnce({
        total: 105,
        completed: 1,
        queued: 0,
        skippedUnchanged: 104,
        skippedEmpty: 0,
        failed: 0,
        unavailable: 0,
        truncated: false,
        nextCursor: null,
        queuedDocIds: [],
        updatedDocs: [],
      });

    render(<CloudDocsPanel initialTab="my_docs" />);
    await screen.findByTestId('cloud-doc-row-doc-poll-1');

    // 1. Open inline rename form, edit draft, trigger Generate returning skipped_unchanged -> draft MUST NOT be overwritten
    fireEvent.click(screen.getByTestId('cloud-doc-more-doc-draft-1'));
    fireEvent.click(screen.getByTestId('rename-cloud-doc-doc-draft-1'));
    const summaryInput = (await screen.findByTestId('cloud-docs-ai-summary-input')) as HTMLInputElement;
    fireEvent.input(summaryInput, { target: { value: 'My unsaved curated draft' } });
    fireEvent.click(screen.getByTestId('cloud-docs-ai-summary-generate-btn'));
    await waitFor(() => {
      expect(generateCloudDocSummaryApiMock).toHaveBeenCalledWith('doc-draft-1');
    });
    expect((screen.getByTestId('cloud-docs-ai-summary-input') as HTMLInputElement).value).toBe('My unsaved curated draft');
    fireEvent.click(screen.getByRole('button', { name: /Cancel/i }));

    // 2. Mixed/truncated folder result shows actual failed/unavailable/empty/truncated notice (not "all up to date") & passes nextCursor on repeat click
    fireEvent.click(screen.getByTestId('cloud-docs-generate-folder-summaries-btn'));
    await waitFor(() => {
      expect(generateCloudDocFolderSummariesApiMock).toHaveBeenNthCalledWith(1, null, null);
      const text = screen.getByTestId('cloud-docs-summary-notice').textContent ?? '';
      expect(text).not.toMatch(/already have up-to-date|均已是最新/i);
      expect(text).toMatch(/failed:\s*1/i);
      expect(text).toMatch(/unavailable:\s*1/i);
      expect(text).toMatch(/continue|继续/i);
    });

    fireEvent.click(screen.getByTestId('cloud-docs-generate-folder-summaries-btn'));
    await waitFor(() => {
      expect(generateCloudDocFolderSummariesApiMock).toHaveBeenNthCalledWith(2, null, 'doc-100');
    });

    // 3. Queued summary polling resolves AFTER first refresh misses, updates subtitle live, and stops polling cleanly
    vi.useFakeTimers();
    try {
      const listCallsBeforeQueue = listCloudDocsApiMock.mock.calls.length;
      fireEvent.click(screen.getByTestId('cloud-doc-more-doc-poll-1'));
      fireEvent.click(screen.getByTestId('generate-summary-cloud-doc-doc-poll-1'));
      await act(async () => {
        await Promise.resolve();
      });
      expect(generateCloudDocSummaryApiMock).toHaveBeenCalledWith('doc-poll-1');

      // First poll at 2000ms still sees stale null summary
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(listCloudDocsApiMock.mock.calls.length).toBe(listCallsBeforeQueue + 1);
      expect(screen.getByTestId('cloud-doc-row-doc-poll-1').textContent).not.toContain('Daemon summary arrived after first poll.');

      // Second poll at +3000ms picks up daemon completion and updates subtitle live
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_000);
      });
      expect(listCloudDocsApiMock.mock.calls.length).toBe(listCallsBeforeQueue + 2);
      expect(screen.getByTestId('cloud-doc-row-doc-poll-1').textContent).toContain('Daemon summary arrived after first poll.');

      // Once resolved, no further polling timers fire
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
      expect(listCloudDocsApiMock.mock.calls.length).toBe(listCallsBeforeQueue + 2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps polling past 28s across rename/move updatedAt changes until aiSummaryUpToDate becomes true while preserving inline drafts', async () => {
    const staleDoc = makeDoc({
      id: 'doc-long-1',
      name: 'OldName.md',
      aiSummary: 'Old stale summary',
      aiSummarySource: 'auto',
      aiSummaryUpToDate: false,
    });
    let listCall = 0;

    listCloudDocsApiMock.mockImplementation(async () => {
      listCall += 1;
      // Calls 1..6 (0s..~40s): doc was renamed/moved (updatedAt changed!), still aiSummaryUpToDate: false & stale summary!
      // Call 7 (~50s, well past the old 28s cutoff): late daemon summary arrives with aiSummaryUpToDate: true!
      const completed = listCall >= 7;
      return {
        folders: [],
        docs: [
          completed
            ? {
                ...staleDoc,
                name: 'RenamedName.md',
                aiSummary: 'Fresh late daemon summary.',
                aiSummaryUpToDate: true,
                updatedAt: staleDoc.updatedAt + 9_000,
              }
            : listCall >= 3
              ? {
                  ...staleDoc,
                  name: 'RenamedName.md',
                  aiSummary: 'Old stale summary',
                  aiSummaryUpToDate: false,
                  updatedAt: staleDoc.updatedAt + 4_000,
                }
              : staleDoc,
        ],
        sharedFolders: [],
        sharedDocs: [],
      };
    });

    generateCloudDocSummaryApiMock.mockResolvedValueOnce({ status: 'queued' });

    render(<CloudDocsPanel initialTab="my_docs" />);
    await screen.findByTestId('cloud-doc-row-doc-long-1');

    // Open inline edit and type an unsaved draft while queued generation is running
    vi.useFakeTimers();
    try {
      fireEvent.click(screen.getByTestId('cloud-doc-more-doc-long-1'));
      fireEvent.click(screen.getByTestId('generate-summary-cloud-doc-doc-long-1'));
      await act(async () => {
        await Promise.resolve();
      });
      expect(generateCloudDocSummaryApiMock).toHaveBeenCalledWith('doc-long-1');

      fireEvent.click(screen.getByTestId('cloud-doc-more-doc-long-1'));
      fireEvent.click(screen.getByTestId('rename-cloud-doc-doc-long-1'));
      await act(async () => {
        await Promise.resolve();
      });
      const draftInput = screen.getByTestId('cloud-docs-ai-summary-input') as HTMLInputElement;
      fireEvent.input(draftInput, { target: { value: 'Unsaved user summary draft' } });

      // Advance 35s (> 28s old cutoff): rename updated updatedAt at poll 2 (+5s), NOT treated as completion!
      await act(async () => {
        await vi.advanceTimersByTimeAsync(35_000);
      });
      // Still polling past 28s, row subtitle still shows stale summary, user draft is preserved
      expect(listCloudDocsApiMock.mock.calls.length).toBeGreaterThanOrEqual(5);
      expect(screen.getByTestId('cloud-doc-row-doc-long-1').textContent).toContain('Old stale summary');
      expect((screen.getByTestId('cloud-docs-ai-summary-input') as HTMLInputElement).value).toBe('Unsaved user summary draft');

      // Advance another 15s (total 50s -> poll 7): late completion with aiSummaryUpToDate: true arrives!
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
      expect(screen.getByTestId('cloud-doc-row-doc-long-1').textContent).toContain('Fresh late daemon summary.');
      expect((screen.getByTestId('cloud-docs-ai-summary-input') as HTMLInputElement).value).toBe('Unsaved user summary draft');

      const settledCalls = listCloudDocsApiMock.mock.calls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(35_000);
      });
      expect(listCloudDocsApiMock.mock.calls.length).toBe(settledCalls);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops polling immediately and reports timeout or queue_full from authoritative server status', async () => {
    const docTimeout = makeDoc({
      id: 'doc-timeout-1',
      name: 'SlowTimeout.md',
      aiSummary: '',
      aiSummaryUpToDate: false,
      aiSummaryPending: true,
      aiSummaryError: null,
    });
    const docFull = makeDoc({
      id: 'doc-full-1',
      name: 'QueueFull.md',
      aiSummary: '',
      aiSummaryUpToDate: false,
      aiSummaryPending: false,
      aiSummaryError: null,
    });
    let pollIdx = 0;
    listCloudDocsApiMock.mockImplementation(async () => {
      pollIdx += 1;
      const resolvedDoc = pollIdx >= 2
        ? { ...docTimeout, aiSummaryPending: false, aiSummaryError: 'timeout' as const }
        : docTimeout;
      return {
        folders: [],
        docs: [resolvedDoc, docFull],
        sharedFolders: [],
        sharedDocs: [],
      };
    });

    generateCloudDocSummaryApiMock
      .mockResolvedValueOnce({ status: 'queued' })
      .mockRejectedValueOnce(new Error('429 {"error":"summary_queue_full"}'));

    render(<CloudDocsPanel initialTab="my_docs" />);
    await screen.findByTestId('cloud-doc-row-doc-timeout-1');

    // 1. Queued job that transitions to authoritative aiSummaryError='timeout' stops polling immediately and displays timeout notice
    vi.useFakeTimers();
    try {
      fireEvent.click(screen.getByTestId('cloud-doc-more-doc-timeout-1'));
      fireEvent.click(screen.getByTestId('generate-summary-cloud-doc-doc-timeout-1'));
      await act(async () => {
        await Promise.resolve();
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(screen.getByTestId('cloud-docs-summary-notice').textContent).toMatch(/timed out|超时/i);
      const callsAfterTimeout = listCloudDocsApiMock.mock.calls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(35_000);
      });
      expect(listCloudDocsApiMock.mock.calls.length).toBe(callsAfterTimeout);
    } finally {
      vi.useRealTimers();
    }

    // 2. Single-doc 429 summary_queue_full shows queue-full notice cleanly
    fireEvent.click(screen.getByTestId('cloud-doc-more-doc-full-1'));
    fireEvent.click(screen.getByTestId('generate-summary-cloud-doc-doc-full-1'));
    await waitFor(() => {
      expect(screen.getByTestId('cloud-docs-summary-notice').textContent).toMatch(/queue is full|队列已满/i);
    });
  });

  it('Round 4 P0#2: continues polling past 60m when job starts at minute 59 and completes cleanly at minute 62', async () => {
    const startMs = Date.now();
    const lateDoc = makeDoc({
      id: 'doc-late-62m',
      name: 'Late62m.md',
      aiSummary: '',
      aiSummaryUpToDate: false,
      aiSummaryPending: true,
      aiSummaryError: null,
    });
    listCloudDocsApiMock.mockImplementation(async () => {
      const elapsed = Date.now() - startMs;
      const done = elapsed >= 62 * 60_000;
      return {
        folders: [],
        docs: [
          done
            ? {
                ...lateDoc,
                aiSummary: 'Completed at minute 62 after 59m start',
                aiSummaryUpToDate: true,
                aiSummaryPending: false,
              }
            : lateDoc,
        ],
        sharedFolders: [],
        sharedDocs: [],
      };
    });
    generateCloudDocSummaryApiMock.mockResolvedValue({ status: 'queued' });

    render(<CloudDocsPanel initialTab="my_docs" />);
    await screen.findByTestId('cloud-doc-row-doc-late-62m');

    vi.useFakeTimers();
    vi.setSystemTime(startMs);
    try {
      fireEvent.click(screen.getByTestId('cloud-doc-more-doc-late-62m'));
      fireEvent.click(screen.getByTestId('generate-summary-cloud-doc-doc-late-62m'));
      await act(async () => {
        await Promise.resolve();
      });

      // Advance past 60m (exact 61m): must STILL be waiting/polling and NOT display a premature timeout error!
      await act(async () => {
        await vi.advanceTimersByTimeAsync(61 * 60_000);
      });
      expect(screen.getByTestId('cloud-docs-summary-notice').textContent).not.toMatch(/timed out|超时/i);

      // Advance to 62m30s: late summary settles cleanly!
      await act(async () => {
        await vi.advanceTimersByTimeAsync(90_000);
      });
      expect(screen.getByText('Completed at minute 62 after 59m start')).toBeTruthy();
      expect(screen.getByTestId('cloud-docs-summary-notice').textContent).not.toMatch(/timed out|超时/i);
    } finally {
      vi.useRealTimers();
    }
  });

  it('unlocks new doc/folder, upload, drop, rename, and move for editable shared folders while keeping viewer folders read-only', async () => {
    const editorFolder: SharedCloudFolderItem = {
      id: 'sfld-edit',
      userId: 'alice-1',
      name: 'Collab Space',
      parentId: null,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_100_000,
      aiIndexMode: 'auto',
      role: 'editor',
      allowDownload: true,
      ownerName: 'Alice',
      ownerUsername: 'alice',
      sharedTeamName: null,
    };
    const siblingEditorFolder: SharedCloudFolderItem = {
      ...editorFolder,
      id: 'sfld-edit-2',
      name: 'Collab Archive',
    };
    const viewerFolder: SharedCloudFolderItem = {
      ...editorFolder,
      id: 'sfld-view',
      userId: 'carol-1',
      name: 'ReadOnly Space',
      role: 'viewer',
      ownerName: 'Carol',
      ownerUsername: 'carol',
    };
    const sharedEditDoc: SharedCloudDocItem = {
      id: 'sdoc-edit',
      userId: 'alice-1',
      folderId: 'sfld-edit',
      name: 'TeamPlan.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      sizeBytes: 1024,
      docVersion: 1,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_100_000,
      role: 'editor',
      allowDownload: true,
      ownerName: 'Alice',
      ownerUsername: 'alice',
      sharedVia: 'folder',
      sharedTeamName: null,
      folderName: 'Collab Space',
    };
    const ownedDoc = makeDoc({ id: 'owned-1', userId: 'bob-1', name: 'PersonalSpec.md', mimeType: 'text/markdown' });
    const createdSharedDoc = makeDoc({
      id: 'sdoc-new',
      userId: 'alice-1',
      folderId: 'sfld-edit',
      name: 'Untitled document.docx',
    });
    const uploadedSharedDoc = makeDoc({
      id: 'sdoc-upload',
      userId: 'alice-1',
      folderId: 'sfld-edit',
      name: 'UploadedBrief.pdf',
      mimeType: 'application/pdf',
    });

    const serverSharedDocs: SharedCloudDocItem[] = [sharedEditDoc];
    listCloudDocsApiMock.mockImplementation(async () => ({
      folders: [],
      docs: [ownedDoc],
      sharedFolders: [editorFolder, siblingEditorFolder, viewerFolder],
      sharedDocs: [...serverSharedDocs],
    }));
    createBlankCloudDocApiMock.mockImplementationOnce(async () => ({ doc: createdSharedDoc }));
    createCloudDocFolderApiMock.mockResolvedValueOnce({
      folder: { id: 'sfld-sub', userId: 'alice-1', name: 'Notes', parentId: 'sfld-edit', createdAt: 1, updatedAt: 1 },
    });
    uploadCloudDocApiMock.mockImplementationOnce(async () => {
      serverSharedDocs.push({ ...sharedEditDoc, ...uploadedSharedDoc });
      return { doc: uploadedSharedDoc };
    });
    updateCloudDocApiMock.mockResolvedValue({ doc: { ...sharedEditDoc, name: 'TeamPlanV2.docx', folderId: 'sfld-edit-2' } });

    render(<CloudDocsPanel initialTab="shared" />);
    await screen.findByTestId('shared-cloud-folder-row-sfld-edit');

    // Shared root: template gallery & New Folder must be hidden
    expect(screen.queryByTestId('cloud-docs-template-gallery')).toBeNull();
    expect(screen.queryByTestId('cloud-docs-new-folder-btn')).toBeNull();

    // Viewer folder: entering stays read-only (no gallery, no rename/move on viewer folder)
    expect(screen.queryByTestId('shared-cloud-folder-more-sfld-view')).toBeNull();
    fireEvent.click(screen.getByTestId('shared-cloud-folder-row-sfld-view').querySelector('button.cloud-docs-row-main')!);
    expect(screen.queryByTestId('cloud-docs-template-gallery')).toBeNull();

    // Navigate back to Shared root, then enter editable folder sfld-edit
    fireEvent.click(screen.getByRole('button', { name: 'Shared' }));
    fireEvent.click(screen.getByTestId('shared-cloud-folder-row-sfld-edit').querySelector('button.cloud-docs-row-main')!);

    // Gallery + New Folder + Upload are now enabled inside sfld-edit
    await screen.findByTestId('cloud-docs-template-gallery');
    expect(screen.getByTestId('cloud-docs-new-folder-btn')).toBeTruthy();

    // Create subfolder inside sfld-edit
    fireEvent.click(screen.getByTestId('cloud-docs-new-folder-btn'));
    fireEvent.input(screen.getByTestId('cloud-docs-new-folder-input'), { target: { value: 'Notes' } });
    fireEvent.click(screen.getByTestId('cloud-docs-create-folder-submit'));
    await waitFor(() => {
      expect(createCloudDocFolderApiMock).toHaveBeenCalledWith({ name: 'Notes', parentId: 'sfld-edit' });
      expect(screen.queryByTestId('cloud-docs-new-folder-input')).toBeNull();
      expect((screen.getByTestId('cloud-docs-new-docx-btn') as HTMLButtonElement).disabled).toBe(false);
    });

    // Editable shared folder row exposes Rename/Move at root or inside parent (verify shared-folder rename)
    fireEvent.click(screen.getByRole('button', { name: 'Shared' }));
    fireEvent.click(screen.getByTestId('shared-cloud-folder-more-sfld-edit'));
    expect(screen.getByTestId('rename-shared-cloud-folder-sfld-edit')).toBeTruthy();
    expect(screen.getByTestId('move-shared-cloud-folder-sfld-edit')).toBeTruthy();
    expect(screen.queryByTestId('share-cloud-folder-sfld-edit')).toBeNull();
    expect(screen.queryByTestId('delete-cloud-folder-sfld-edit')).toBeNull();
    updateCloudDocFolderApiMock.mockResolvedValueOnce({ folder: { ...editorFolder, name: 'Collab Space Renamed' } });
    fireEvent.click(screen.getByTestId('rename-shared-cloud-folder-sfld-edit'));
    fireEvent.input(screen.getByTestId('cloud-docs-rename-input'), { target: { value: 'Collab Space Renamed' } });
    fireEvent.click(screen.getByTestId('cloud-docs-rename-submit'));
    await waitFor(() => {
      expect(updateCloudDocFolderApiMock).toHaveBeenCalledWith('sfld-edit', { name: 'Collab Space Renamed' });
      expect(screen.queryByTestId('cloud-docs-rename-input')).toBeNull();
    });
    const reopenedSharedFolder = await screen.findByTestId('shared-cloud-folder-row-sfld-edit');
    fireEvent.click(reopenedSharedFolder.querySelector('button.cloud-docs-row-main')!);
    await screen.findByTestId('cloud-docs-template-gallery');

    // Create blank doc inside sfld-edit -> passes folderId sfld-edit & opens preview as non-owner editor
    officePreviewPropsSpy.mockClear();
    fireEvent.click(screen.getByTestId('cloud-docs-new-docx-btn'));
    await waitFor(() => {
      expect(createBlankCloudDocApiMock).toHaveBeenCalledWith({
        type: 'docx',
        name: 'Untitled document.docx',
        folderId: 'sfld-edit',
      });
    });
    await screen.findByTestId('mock-office-preview');
    expect(officePreviewPropsSpy).toHaveBeenLastCalledWith(expect.objectContaining({
      cloudDocId: 'sdoc-new',
      readOnly: false,
      initialMode: 'edit',
    }));
    expect(screen.queryByTestId('cloud-docs-preview-share')).toBeNull();
    fireEvent.click(screen.getByTestId('cloud-docs-preview-back'));
    await waitFor(() => {
      expect((screen.getByTestId('cloud-docs-new-docx-btn') as HTMLButtonElement).disabled).toBe(false);
    });

    // Drag-and-drop upload inside sfld-edit keeps user in Shared tab & uploads to sfld-edit
    const pdf = new File(['%PDF'], 'UploadedBrief.pdf', { type: 'application/pdf' });
    fireEvent.drop(screen.getByTestId('cloud-docs-canvas'), { dataTransfer: { files: [pdf] } });
    await waitFor(() => {
      expect(uploadCloudDocApiMock).toHaveBeenCalledWith(pdf, { folderId: 'sfld-edit' });
      expect(screen.getByTestId('shared-cloud-doc-row-sdoc-upload')).toBeTruthy();
      expect((screen.getByTestId('cloud-docs-new-docx-btn') as HTMLButtonElement).disabled).toBe(false);
    });
    expect(screen.getByTestId('cloud-docs-tab-shared').classList.contains('is-active')).toBe(true);

    // Editable shared doc row exposes Rename & Move (without Share or Delete)
    fireEvent.click(screen.getByTestId('shared-cloud-doc-more-sdoc-edit'));
    expect(screen.getByTestId('rename-shared-cloud-doc-sdoc-edit')).toBeTruthy();
    expect(screen.getByTestId('move-shared-cloud-doc-sdoc-edit')).toBeTruthy();
    expect(screen.queryByTestId('share-cloud-doc-sdoc-edit')).toBeNull();
    expect(screen.queryByTestId('delete-cloud-doc-sdoc-edit')).toBeNull();

    // Rename editable shared doc
    fireEvent.click(screen.getByTestId('rename-shared-cloud-doc-sdoc-edit'));
    fireEvent.input(screen.getByTestId('cloud-docs-rename-input'), { target: { value: 'TeamPlanV2.docx' } });
    fireEvent.click(screen.getByTestId('cloud-docs-rename-submit'));
    await waitFor(() => {
      expect(updateCloudDocApiMock).toHaveBeenCalledWith('sdoc-edit', { name: 'TeamPlanV2.docx' });
      expect(screen.queryByTestId('cloud-docs-rename-input')).toBeNull();
    });

    // Moving a shared editable doc lists only same-owner editable shared folders without Root
    await screen.findByTestId('shared-cloud-doc-row-sdoc-edit');
    fireEvent.click(screen.getByTestId('shared-cloud-doc-more-sdoc-edit'));
    fireEvent.click(screen.getByTestId('move-shared-cloud-doc-sdoc-edit'));
    const sharedMoveSelect = screen.getByTestId('cloud-docs-move-select') as HTMLSelectElement;
    const sharedOptions = [...sharedMoveSelect.querySelectorAll('option')].map((o) => o.value);
    expect(sharedOptions).toEqual(['sfld-edit', 'sfld-edit-2']);
    expect(sharedOptions).not.toContain('');
    expect(sharedOptions).not.toContain('sfld-view');
    fireEvent.change(sharedMoveSelect, { target: { value: 'sfld-edit-2' } });
    fireEvent.click(screen.getByTestId('cloud-docs-move-submit'));
    await waitFor(() => {
      expect(updateCloudDocApiMock).toHaveBeenCalledWith('sdoc-edit', { folderId: 'sfld-edit-2' });
      expect(screen.queryByTestId('cloud-docs-move-select')).toBeNull();
    });
    await screen.findByTestId('cloud-docs-template-gallery');

    // Switching to My Docs and moving an owned doc exposes Root + editable shared folders in picker
    fireEvent.click(screen.getByTestId('cloud-docs-tab-my-docs'));
    await screen.findByTestId('cloud-doc-row-owned-1');
    fireEvent.click(screen.getByTestId('cloud-doc-more-owned-1'));
    fireEvent.click(screen.getByTestId('move-cloud-doc-owned-1'));
    const ownedMoveSelect = screen.getByTestId('cloud-docs-move-select') as HTMLSelectElement;
    const ownedOptionValues = [...ownedMoveSelect.querySelectorAll('option')].map((o) => o.value);
    expect(ownedOptionValues).toContain('');
    expect(ownedOptionValues).toContain('sfld-edit');
    expect(ownedOptionValues).toContain('sfld-edit-2');
    expect(ownedOptionValues).not.toContain('sfld-view');
    fireEvent.change(ownedMoveSelect, { target: { value: 'sfld-edit' } });
    fireEvent.click(screen.getByTestId('cloud-docs-move-submit'));
    await waitFor(() => {
      expect(updateCloudDocApiMock).toHaveBeenCalledWith('owned-1', { folderId: 'sfld-edit' });
    });
  });

  it('normalizes shared-doc Move picker initial selection when the doc lives in a non-editable parent folder', async () => {
    const aliceFolderA: SharedCloudFolderItem = {
      id: 'sfld-a',
      userId: 'alice-1',
      name: 'Editable A',
      parentId: null,
      createdAt: 1,
      updatedAt: 1,
      aiIndexMode: 'auto',
      role: 'editor',
      allowDownload: true,
      ownerName: 'Alice',
      ownerUsername: 'alice',
      sharedTeamName: null,
    };
    const directSharedDocInPrivateFolder: SharedCloudDocItem = {
      id: 'sdoc-direct',
      userId: 'alice-1',
      folderId: 'fld-unshared-private',
      name: 'DirectGrant.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      sizeBytes: 512,
      docVersion: 1,
      createdAt: 1,
      updatedAt: 1,
      role: 'editor',
      allowDownload: true,
      ownerName: 'Alice',
      ownerUsername: 'alice',
      sharedVia: 'doc',
      sharedTeamName: null,
      folderName: 'Private',
    };

    listCloudDocsApiMock.mockResolvedValue({
      folders: [],
      docs: [],
      sharedFolders: [aliceFolderA],
      sharedDocs: [directSharedDocInPrivateFolder],
    });
    updateCloudDocApiMock.mockResolvedValueOnce({ doc: { ...directSharedDocInPrivateFolder, folderId: 'sfld-a' } });

    render(<CloudDocsPanel initialTab="shared" />);
    await screen.findByTestId('shared-cloud-doc-row-sdoc-direct');

    fireEvent.click(screen.getByTestId('shared-cloud-doc-more-sdoc-direct'));
    fireEvent.click(screen.getByTestId('move-shared-cloud-doc-sdoc-direct'));

    const moveSelect = screen.getByTestId('cloud-docs-move-select') as HTMLSelectElement;
    expect(moveSelect.value).toBe('sfld-a');
    expect((screen.getByTestId('cloud-docs-move-submit') as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(screen.getByTestId('cloud-docs-move-submit'));
    await waitFor(() => {
      expect(updateCloudDocApiMock).toHaveBeenCalledWith('sdoc-direct', { folderId: 'sfld-a' });
    });
  });

  it('merges CloudDocs preview header and OfficePreview toolbar on <=768px mobile without duplicate download buttons', async () => {
    const origInnerWidth = window.innerWidth;
    const origMatchMedia = window.matchMedia;
    const setViewport = (width: number) => {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width });
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        writable: true,
        value: (q: string) => ({
          matches: q.includes('max-width: 768px') ? width <= 768 : false,
          media: q,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        }),
      });
    };

    try {
      setViewport(375);
      const ownedDoc: CloudDocItem = {
        id: 'doc-mobile-merge',
        userId: 'user-1',
        folderId: null,
        name: 'Merged.docx',
        ext: '.docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        sizeBytes: 2048,
        docVersion: 1,
        aiIndexMode: 'auto',
        aiSummary: null,
        aiSummarySource: null,
        createdAt: 100,
        updatedAt: 100,
        lastOpenedAt: null,
      };
      listCloudDocsApiMock.mockResolvedValue({
        folders: [],
        docs: [ownedDoc],
        sharedFolders: [],
        sharedDocs: [],
      });
      listRecentDocumentsApiMock.mockResolvedValue({ items: [] });

      const onPreviewActiveChange = vi.fn();
      const onPreviewTitleChange = vi.fn();
      const onMinimize = vi.fn();
      const onCloseMobilePanel = vi.fn();
      render(
        <CloudDocsPanel
          initialTab="my_docs"
          onPreviewActiveChange={onPreviewActiveChange}
          onPreviewTitleChange={onPreviewTitleChange}
          onMinimize={onMinimize}
          onCloseMobilePanel={onCloseMobilePanel}
        />,
      );

      await waitFor(() => expect(screen.getByTestId('cloud-doc-row-doc-mobile-merge')).toBeTruthy());
      expect(onPreviewActiveChange).toHaveBeenCalledWith(false);
      expect(onPreviewTitleChange).toHaveBeenCalledWith(null);

      fireEvent.click(screen.getByTestId('cloud-doc-row-doc-mobile-merge').querySelector('button.cloud-docs-row-main')!);
      await screen.findByTestId('mock-office-preview');
      expect(onPreviewActiveChange).toHaveBeenLastCalledWith(true);
      expect(onPreviewTitleChange).toHaveBeenLastCalledWith(ownedDoc.name);

      const header = screen.getByTestId('cloud-docs-preview-header');
      expect(header.classList.contains('is-mobile-unified')).toBe(true);

      const lastProps = officePreviewPropsSpy.mock.calls.at(-1)?.[0] as {
        hideToolbarOnMobile?: boolean;
        mode?: 'view' | 'edit';
        onEmbeddedControlsStateChange?: (state: unknown) => void;
      };
      expect(lastProps.hideToolbarOnMobile).toBe(true);
      expect(lastProps.mode).toBe('view');

      // Simulate OfficePreview reporting editable Collabora state
      lastProps.onEmbeddedControlsStateChange?.({
        canEdit: true,
        mode: 'view',
        engine: 'collabora',
        canFallbackLocal: true,
        isFullscreen: false,
      });

      const editBtn = await screen.findByTestId('cloud-docs-mobile-mode-edit');
      fireEvent.click(editBtn);
      await waitFor(() => {
        const updatedProps = officePreviewPropsSpy.mock.calls.at(-1)?.[0] as { mode?: string };
        expect(updatedProps.mode).toBe('edit');
      });

      // Download / Share / Quote live inside the single overflow menu on mobile (no inline duplicate buttons)
      expect(screen.queryByTestId('cloud-docs-preview-download')).toBeNull();
      fireEvent.click(screen.getByTestId('cloud-docs-preview-more-btn'));
      expect(screen.getByTestId('cloud-docs-preview-more-menu')).toBeTruthy();
      expect(screen.getAllByTestId('cloud-docs-preview-download')).toHaveLength(1);
      expect(screen.getByTestId('cloud-docs-preview-share')).toBeTruthy();
      expect(screen.getByTestId('cloud-docs-preview-local-fallback')).toBeTruthy();
      expect(screen.getByTestId('cloud-docs-preview-fullscreen')).toBeTruthy();

      const minBtn = screen.getByTestId('cloud-docs-preview-minimize');
      const closeBtn = screen.getByTestId('cloud-docs-preview-close');
      expect(Boolean(minBtn.compareDocumentPosition(closeBtn) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
      fireEvent.click(minBtn);
      expect(onMinimize).toHaveBeenCalledTimes(1);

      fireEvent.click(closeBtn);
      expect(onCloseMobilePanel).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: origInnerWidth });
      Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: origMatchMedia });
    }
  });

  it('preserves read-only boundary on mobile and keeps desktop CloudDocs preview header untouched', async () => {
    const origInnerWidth = window.innerWidth;
    const origMatchMedia = window.matchMedia;
    const setViewport = (width: number) => {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width });
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        writable: true,
        value: (q: string) => ({
          matches: q.includes('max-width: 768px') ? width <= 768 : false,
          media: q,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        }),
      });
    };

    try {
      const roSharedDoc: SharedCloudDocItem = {
        id: 'sdoc-ro-mobile',
        userId: 'alice-1',
        folderId: null,
        name: 'ReadOnlySpec.docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        sizeBytes: 1024,
        docVersion: 1,
        createdAt: 100,
        updatedAt: 100,
        role: 'viewer',
        allowDownload: false,
        ownerName: 'Alice',
        ownerUsername: 'alice',
        sharedVia: 'doc',
        sharedTeamName: null,
        folderName: null,
      };
      listCloudDocsApiMock.mockResolvedValue({
        folders: [],
        docs: [],
        sharedFolders: [],
        sharedDocs: [roSharedDoc],
      });
      listRecentDocumentsApiMock.mockResolvedValue({ items: [] });

      // 1. Mobile read-only viewer -> unified header hides mode toggle & download
      setViewport(375);
      const mobileView = render(<CloudDocsPanel initialTab="shared" />);
      await waitFor(() => expect(screen.getByTestId('shared-cloud-doc-row-sdoc-ro-mobile')).toBeTruthy());
      fireEvent.click(screen.getByTestId('shared-cloud-doc-row-sdoc-ro-mobile').querySelector('button.cloud-docs-row-main')!);
      await screen.findByTestId('mock-office-preview');
      const roProps = officePreviewPropsSpy.mock.calls.at(-1)?.[0] as {
        readOnly?: boolean;
        onEmbeddedControlsStateChange?: (state: unknown) => void;
      };
      expect(roProps.readOnly).toBe(true);
      roProps.onEmbeddedControlsStateChange?.({
        canEdit: false,
        mode: 'view',
        engine: 'collabora',
        canFallbackLocal: true,
        isFullscreen: false,
      });
      expect(screen.queryByTestId('cloud-docs-mobile-mode-edit')).toBeNull();
      expect(screen.queryByTestId('cloud-docs-mobile-mode-view')).toBeNull();
      fireEvent.click(screen.getByTestId('cloud-docs-preview-more-btn'));
      expect(screen.queryByTestId('cloud-docs-preview-download')).toBeNull();
      expect(screen.queryByTestId('cloud-docs-preview-share')).toBeNull();
      mobileView.unmount();

      // 2. Desktop (1280px) -> inline actions preserved and hideToolbarOnMobile=false
      setViewport(1280);
      const ownedDesktop: CloudDocItem = {
        id: 'doc-desktop-check',
        userId: 'user-1',
        folderId: null,
        name: 'Desktop.docx',
        ext: '.docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        sizeBytes: 2048,
        docVersion: 1,
        aiIndexMode: 'auto',
        aiSummary: null,
        aiSummarySource: null,
        createdAt: 100,
        updatedAt: 100,
        lastOpenedAt: null,
      };
      listCloudDocsApiMock.mockResolvedValue({
        folders: [],
        docs: [ownedDesktop],
        sharedFolders: [],
        sharedDocs: [],
      });
      render(<CloudDocsPanel initialTab="my_docs" />);
      await waitFor(() => expect(screen.getByTestId('cloud-doc-row-doc-desktop-check')).toBeTruthy());
      fireEvent.click(screen.getByTestId('cloud-doc-row-doc-desktop-check').querySelector('button.cloud-docs-row-main')!);
      await screen.findByTestId('mock-office-preview');
      expect(screen.getByTestId('cloud-docs-preview-header').classList.contains('is-mobile-unified')).toBe(false);
      expect(screen.getByTestId('cloud-docs-preview-download')).toBeTruthy();
      expect(screen.getByTestId('cloud-docs-preview-share')).toBeTruthy();
      expect(screen.queryByTestId('cloud-docs-preview-more-btn')).toBeNull();
      const desktopProps = officePreviewPropsSpy.mock.calls.at(-1)?.[0] as { hideToolbarOnMobile?: boolean };
      expect(desktopProps.hideToolbarOnMobile).toBe(false);
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: origInnerWidth });
      Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: origMatchMedia });
    }
  });

  it('exposes direct fullscreen toggle button in mobile unified header for both read-only and editable Office previews', async () => {
    const origInnerWidth = window.innerWidth;
    const origMatchMedia = window.matchMedia;
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 390 });
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: (q: string) => ({
        matches: q.includes('max-width: 768px'),
        media: q,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }),
    });

    try {
      const roSharedDoc: SharedCloudDocItem = {
        id: 'sdoc-ro-fs',
        userId: 'alice-1',
        folderId: null,
        name: 'MobileReadOnlyFullscreen.docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        sizeBytes: 1024,
        docVersion: 1,
        createdAt: 100,
        updatedAt: 100,
        role: 'viewer',
        allowDownload: false,
        ownerName: 'Alice',
        ownerUsername: 'alice',
        sharedVia: 'doc',
        sharedTeamName: null,
        folderName: null,
      };
      const ownedDoc: CloudDocItem = {
        id: 'doc-edit-fs',
        userId: 'user-1',
        folderId: null,
        name: 'MobileEditableFullscreen.docx',
        ext: '.docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        sizeBytes: 2048,
        docVersion: 1,
        aiIndexMode: 'auto',
        aiSummary: null,
        aiSummarySource: null,
        createdAt: 100,
        updatedAt: 100,
        lastOpenedAt: null,
      };
      listCloudDocsApiMock.mockResolvedValue({
        folders: [],
        docs: [ownedDoc],
        sharedFolders: [],
        sharedDocs: [roSharedDoc],
      });
      listRecentDocumentsApiMock.mockResolvedValue({ items: [] });

      // 1. Read-only mode: fullscreen button is directly visible without opening overflow menu
      const roView = render(<CloudDocsPanel initialTab="shared" />);
      await waitFor(() => expect(screen.getByTestId('shared-cloud-doc-row-sdoc-ro-fs')).toBeTruthy());
      fireEvent.click(screen.getByTestId('shared-cloud-doc-row-sdoc-ro-fs').querySelector('button.cloud-docs-row-main')!);
      await screen.findByTestId('mock-office-preview');

      const roProps = officePreviewPropsSpy.mock.calls.at(-1)?.[0] as {
        controlsHandleRef?: { current: { toggleFullscreen: () => void; fallbackLocal: () => void } | null };
        onEmbeddedControlsStateChange?: (state: unknown) => void;
      };
      const roToggleFullscreen = vi.fn();
      if (roProps.controlsHandleRef) {
        roProps.controlsHandleRef.current = { toggleFullscreen: roToggleFullscreen, fallbackLocal: vi.fn() };
      }
      roProps.onEmbeddedControlsStateChange?.({
        canEdit: false,
        mode: 'view',
        engine: 'collabora',
        canFallbackLocal: true,
        isFullscreen: false,
      });

      const roFsBtn = await screen.findByTestId('cloud-docs-mobile-fullscreen');
      expect(roFsBtn.getAttribute('aria-pressed')).toBe('false');
      expect(screen.queryByTestId('cloud-docs-preview-more-menu')).toBeNull();
      fireEvent.click(roFsBtn);
      expect(roToggleFullscreen).toHaveBeenCalledTimes(1);

      // Entering and exiting fullscreen updates button state cleanly
      roProps.onEmbeddedControlsStateChange?.({
        canEdit: false,
        mode: 'view',
        engine: 'collabora',
        canFallbackLocal: true,
        isFullscreen: true,
      });
      await waitFor(() => expect(screen.getByTestId('cloud-docs-mobile-fullscreen').getAttribute('aria-pressed')).toBe('true'));
      fireEvent.click(screen.getByTestId('cloud-docs-mobile-fullscreen'));
      expect(roToggleFullscreen).toHaveBeenCalledTimes(2);
      roView.unmount();

      // 2. Editable mode: direct fullscreen button sits alongside mode toggle and keeps overflow menu entry
      render(<CloudDocsPanel initialTab="my_docs" />);
      await waitFor(() => expect(screen.getByTestId('cloud-doc-row-doc-edit-fs')).toBeTruthy());
      fireEvent.click(screen.getByTestId('cloud-doc-row-doc-edit-fs').querySelector('button.cloud-docs-row-main')!);
      await screen.findByTestId('mock-office-preview');

      const editProps = officePreviewPropsSpy.mock.calls.at(-1)?.[0] as {
        controlsHandleRef?: { current: { toggleFullscreen: () => void; fallbackLocal: () => void } | null };
        onEmbeddedControlsStateChange?: (state: unknown) => void;
      };
      const editToggleFullscreen = vi.fn();
      if (editProps.controlsHandleRef) {
        editProps.controlsHandleRef.current = { toggleFullscreen: editToggleFullscreen, fallbackLocal: vi.fn() };
      }
      editProps.onEmbeddedControlsStateChange?.({
        canEdit: true,
        mode: 'edit',
        engine: 'collabora',
        canFallbackLocal: true,
        isFullscreen: false,
      });

      expect(await screen.findByTestId('cloud-docs-mobile-mode-edit')).toBeTruthy();
      const editFsBtn = await screen.findByTestId('cloud-docs-mobile-fullscreen');
      fireEvent.click(editFsBtn);
      expect(editToggleFullscreen).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: origInnerWidth });
      Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: origMatchMedia });
    }
  });

  it('keeps single Download overflow entry for server_file on mobile unified header when allowDownload=true and hides when allowDownload=false', async () => {
    const origInnerWidth = window.innerWidth;
    const origMatchMedia = window.matchMedia;
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 375 });
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: (q: string) => ({
        matches: q.includes('max-width: 768px'),
        media: q,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }),
    });

    try {
      listCloudDocsApiMock.mockResolvedValue({
        folders: [],
        docs: [],
        sharedFolders: [],
        sharedDocs: [],
      });
      listRecentDocumentsApiMock.mockResolvedValue({
        items: [
          {
            id: 'rec-srv-mobile',
            sourceType: 'server_file',
            sourceKind: 'server_file',
            sourceKey: 'server_file:srv_1:/srv/docs/Report.docx',
            serverId: 'srv_1',
            serverName: 'Node A',
            serverOnline: true,
            sessionName: 'deck_1',
            filePath: '/srv/docs/Report.docx',
            cloudDocId: null,
            title: 'Report.docx',
            mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            lastOpenedAt: 200,
            accessible: true,
            accessReason: null,
          },
        ],
      });

      render(<CloudDocsPanel initialTab="recent" />);
      await waitFor(() => expect(screen.getByTestId('recent-doc-row-rec-srv-mobile')).toBeTruthy());
      fireEvent.click(screen.getByTestId('recent-doc-row-rec-srv-mobile').querySelector('button.cloud-docs-row-main')!);
      await screen.findByTestId('mock-office-preview');

      const props = officePreviewPropsSpy.mock.calls.at(-1)?.[0] as {
        onEmbeddedControlsStateChange?: (state: unknown) => void;
      };

      // 1. allowDownload=true -> Download item rendered once inside overflow menu with download href
      props.onEmbeddedControlsStateChange?.({
        canEdit: true,
        mode: 'view',
        engine: 'collabora',
        canFallbackLocal: true,
        isFullscreen: false,
        allowDownload: true,
        downloadUrl: 'https://im.example.com/api/server/srv_1/file?path=%2Fsrv%2Fdocs%2FReport.docx',
        downloadFileName: 'Report.docx',
        hasDownloadAction: false,
      });

      fireEvent.click(screen.getByTestId('cloud-docs-preview-more-btn'));
      const downloads = screen.getAllByTestId('cloud-docs-preview-download');
      expect(downloads).toHaveLength(1);
      expect((downloads[0] as HTMLAnchorElement).getAttribute('href')).toBe(
        'https://im.example.com/api/server/srv_1/file?path=%2Fsrv%2Fdocs%2FReport.docx',
      );
      expect((downloads[0] as HTMLAnchorElement).getAttribute('download')).toBe('Report.docx');

      // 2. allowDownload=false -> Download item omitted
      props.onEmbeddedControlsStateChange?.({
        canEdit: false,
        mode: 'view',
        engine: 'onlyoffice',
        canFallbackLocal: false,
        isFullscreen: false,
        allowDownload: false,
        downloadUrl: 'https://im.example.com/api/server/srv_1/file?path=%2Fsrv%2Fdocs%2FReport.docx',
        downloadFileName: 'Report.docx',
        hasDownloadAction: false,
      });
      await waitFor(() => expect(screen.queryByTestId('cloud-docs-preview-download')).toBeNull());
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: origInnerWidth });
      Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: origMatchMedia });
    }
  });

  it('keeps CloudDocsPanel OfficePreview connected & hidden in-place without moveBefore on back-to-list and isolates rapid reopen', async () => {
    const proto = Element.prototype as Element & { moveBefore?: unknown };
    const savedMoveBefore = proto.moveBefore;
    const origInnerWidth = window.innerWidth;
    const origMatchMedia = window.matchMedia;
    delete proto.moveBefore;
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 375 });
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: (q: string) => ({
        matches: q.includes('max-width: 768px'),
        media: q,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }),
    });
    mockOfficePreviewIframeSrc = 'https://oo-retire.example/editor';
    mockOfficePreviewSimulateControlsLifecycle = true;
    mockOfficePreviewFullscreenSpies.length = 0;
    try {
      const doc = makeDoc({ id: 'doc-retire-1', name: 'RetireSpec.docx' });
      listCloudDocsApiMock.mockResolvedValue({
        folders: [],
        docs: [doc],
        sharedFolders: [],
        sharedDocs: [],
      });
      listRecentDocumentsApiMock.mockResolvedValue({ items: [] });

      const { container } = render(<CloudDocsPanel initialTab="my_docs" />);
      const row = await screen.findByTestId('cloud-doc-row-doc-retire-1');

      fireEvent.click(row.querySelector('button.cloud-docs-row-main')!);
      const firstFrame = await waitFor(() => {
        const el = container.querySelector('[data-testid="mock-office-iframe"]') as HTMLIFrameElement | null;
        expect(el).toBeTruthy();
        return el!;
      });
      const firstParent = firstFrame.parentNode;

      // Guard against jsdom's synthetic async about:blank load firing during refreshData() microtask.
      const nativeAdd = firstFrame.addEventListener.bind(firstFrame);
      const savedLoadListeners: EventListenerOrEventListenerObject[] = [];
      vi.spyOn(firstFrame, 'addEventListener').mockImplementation((type, listener, opts) => {
        if (type === 'load' && listener) {
          savedLoadListeners.push(listener);
          return;
        }
        nativeAdd(type, listener, opts);
      });
      act(() => {
        fireEvent.click(screen.getByTestId('cloud-docs-preview-back'));
      });
      expect(container.querySelector('[data-testid="cloud-docs-header"]')).toBeTruthy();
      const retiringHost = container.querySelector('[data-testid="cloud-docs-preview-retire-host"]') as HTMLElement | null;
      expect({
        hasRetire: Boolean(retiringHost),
        connected: firstFrame.isConnected,
        sameParent: firstFrame.parentNode === firstParent,
        src: firstFrame.getAttribute('src'),
      }).toEqual({
        hasRetire: true,
        connected: true,
        sameParent: true,
        src: 'about:blank',
      });
      expect(retiringHost?.getAttribute('aria-hidden')).toBe('true');
      expect(retiringHost?.style.visibility).toBe('hidden');

      const reopenedRow = await screen.findByTestId('cloud-doc-row-doc-retire-1');
      act(() => {
        fireEvent.click(reopenedRow.querySelector('button.cloud-docs-row-main')!);
      });
      expect(container.querySelectorAll('[data-testid="mock-office-iframe"]')).toHaveLength(2);
      expect(firstFrame.isConnected).toBe(true);

      // Now commit about:blank load explicitly and confirm only the reopened frame remains
      // AND that the retiring instance's cleanup did NOT wipe the reopened toolbar or handle.
      act(() => {
        for (const l of savedLoadListeners) {
          if (typeof l === 'function') l(new Event('load'));
          else l.handleEvent(new Event('load'));
        }
      });
      expect(firstFrame.isConnected).toBe(false);
      expect(container.querySelector('[data-testid="cloud-docs-preview-retire-host"]')).toBeNull();
      expect(container.querySelectorAll('[data-testid="mock-office-iframe"]')).toHaveLength(1);
      expect(mockOfficePreviewFullscreenSpies).toHaveLength(2);
      expect(screen.getByTestId('cloud-docs-mobile-mode-edit')).toBeTruthy();
      const fullscreenBtn = screen.getByTestId('cloud-docs-mobile-fullscreen');
      expect(fullscreenBtn).toBeTruthy();
      fireEvent.click(fullscreenBtn);
      expect(mockOfficePreviewFullscreenSpies[0]).not.toHaveBeenCalled();
      expect(mockOfficePreviewFullscreenSpies[1]).toHaveBeenCalledTimes(1);
    } finally {
      mockOfficePreviewIframeSrc = null;
      mockOfficePreviewSimulateControlsLifecycle = false;
      mockOfficePreviewFullscreenSpies.length = 0;
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: origInnerWidth });
      Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: origMatchMedia });
      if (savedMoveBefore !== undefined) proto.moveBefore = savedMoveBefore;
    }
  });
});
