/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { h } from 'preact';
import { act, render, screen, cleanup, fireEvent, waitFor } from '@testing-library/preact';

if (!HTMLElement.prototype.scrollIntoView) {
  HTMLElement.prototype.scrollIntoView = vi.fn();
}

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => {
      const parts = key.split('.');
      return parts[parts.length - 1];
    },
  }),
}));

// Mock FileBrowser to avoid heavy hljs imports
vi.mock('../../src/components/FileBrowser.js', () => ({
  FileBrowser: () => null,
}));

vi.mock('../../src/api.js', () => ({
  downloadAttachment: vi.fn().mockResolvedValue(undefined),
  downloadAttachmentToCenter: vi.fn().mockResolvedValue(undefined),
  previewAttachment: vi.fn().mockResolvedValue(undefined),
}));

import { ChatView } from '../../src/components/ChatView.js';
import type { TimelineEvent } from '../../src/ws-client.js';
import { downloadAttachmentToCenter, previewAttachment } from '../../src/api.js';
import { FILE_TRANSFER_HTTP_RELAY_ERROR } from '../../../shared/transport/file-transfer.js';
import { httpFileRelayDisabledBody } from '../../src/upload-error.js';

function makeEvent(overrides: Partial<TimelineEvent> & { type: string; payload: Record<string, unknown> }): TimelineEvent {
  return {
    eventId: `evt-${Math.random().toString(36).slice(2)}`,
    sessionId: 'test-session',
    ts: Date.now(),
    seq: 1,
    epoch: 1,
    source: 'daemon',
    confidence: 'high',
    ...overrides,
  } as TimelineEvent;
}

describe('ChatView attachment download', () => {
  afterEach(() => {
    cleanup();
    delete (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__;
    vi.mocked(downloadAttachmentToCenter).mockClear();
    vi.mocked(previewAttachment).mockClear();
  });

  it('renders download buttons when user.message has attachments and serverId is set', () => {
    const events = [makeEvent({
      type: 'user.message',
      payload: {
        text: 'check this file',
        attachments: [
          { id: 'abc123.png', originalName: 'photo.png', mime: 'image/png', size: 2048 },
        ],
      },
    })];

    render(<ChatView events={events} loading={false} serverId="srv-1" />);

    const btn = screen.getByTitle('photo.png');
    expect(btn).toBeDefined();
    expect(btn.textContent).toContain('photo.png');
    expect(btn.textContent).toContain('2KB');
  });

  it('uses originalName for download button label', () => {
    const events = [makeEvent({
      type: 'user.message',
      payload: {
        text: 'here is my file',
        attachments: [
          { id: 'deadbeef1234.txt', originalName: 'notes.txt', size: 512 },
        ],
      },
    })];

    render(<ChatView events={events} loading={false} serverId="srv-1" />);

    const btn = screen.getByTitle('notes.txt');
    expect(btn).toBeDefined();
    expect(btn.textContent).toContain('notes.txt');
  });

  it('keeps attachment preview and download scoped to the shared session', async () => {
    const events = [makeEvent({
      sessionId: 'deck_project_brain',
      type: 'user.message',
      payload: {
        text: 'shared image',
        attachments: [{ id: 'aabbccdd11223344aabbccdd.png', originalName: 'shared.png', mime: 'image/png' }],
      },
    })];
    const { container } = render(
      <ChatView events={events} loading={false} serverId="srv-1" sessionId="deck_project_brain" />,
    );
    const buttons = Array.from(container.querySelectorAll('.chat-attachment-row button'));

    fireEvent.click(buttons[0]);
    await waitFor(() => expect(previewAttachment).toHaveBeenCalledWith(
      'srv-1', 'aabbccdd11223344aabbccdd.png', 'deck_project_brain',
    ));
    fireEvent.click(buttons[1]);
    await waitFor(() => expect(downloadAttachmentToCenter).toHaveBeenCalledWith(
      'srv-1', 'aabbccdd11223344aabbccdd.png', 'shared.png', 'deck_project_brain', null,
    ));
  });

  it('recovers the opaque upload handle from legacy daemon paths', async () => {
    const events = [makeEvent({
      type: 'user.message',
      payload: {
        text: '#1:(/home/ai/.imcodes/uploads/f670d9589bc3d1b2647a7cd4a98efdeb/image.png)',
        attachments: [{
          id: '/home/ai/.imcodes/uploads/f670d9589bc3d1b2647a7cd4a98efdeb/image.png',
          daemonPath: '/home/ai/.imcodes/uploads/f670d9589bc3d1b2647a7cd4a98efdeb/image.png',
          mime: 'image/png',
          size: 2048,
        }],
      },
    })];
    const { container } = render(<ChatView events={events} loading={false} serverId="srv-215" />);
    const buttons = Array.from(container.querySelectorAll('.chat-attachment-row button'));

    expect(screen.getByTitle('image.png')).toBeDefined();
    expect(container.textContent).not.toContain('/home/ai/.imcodes/uploads');
    fireEvent.click(buttons[0]);
    await waitFor(() => expect(previewAttachment).toHaveBeenCalledWith(
      'srv-215', 'f670d9589bc3d1b2647a7cd4a98efdeb',
    ));
    fireEvent.click(buttons[1]);
    await waitFor(() => expect(downloadAttachmentToCenter).toHaveBeenCalledWith(
      'srv-215', 'f670d9589bc3d1b2647a7cd4a98efdeb', 'image.png', undefined, null,
    ));
  });

  it('falls back to id when originalName is missing', () => {
    const events = [makeEvent({
      type: 'user.message',
      payload: {
        text: 'file attached',
        attachments: [
          { id: 'abc123def456.bin' },
        ],
      },
    })];

    render(<ChatView events={events} loading={false} serverId="srv-1" />);

    const btn = screen.getByTitle('abc123def456.bin');
    expect(btn).toBeDefined();
  });

  it('does NOT render download buttons when serverId is missing', () => {
    const events = [makeEvent({
      type: 'user.message',
      payload: {
        text: 'some message',
        attachments: [
          { id: 'test.txt', originalName: 'test.txt' },
        ],
      },
    })];

    render(<ChatView events={events} loading={false} />);

    expect(screen.queryByTitle('test.txt')).toBeNull();
  });

  it('does NOT render download buttons when no attachments', () => {
    const events = [makeEvent({
      type: 'user.message',
      payload: { text: 'plain message, no files' },
    })];

    render(<ChatView events={events} loading={false} serverId="srv-1" />);

    expect(screen.queryByRole('button', { name: /📎/ })).toBeNull();
  });

  it('renders multiple attachment buttons for multiple files', () => {
    const events = [makeEvent({
      type: 'user.message',
      payload: {
        text: 'two files',
        attachments: [
          { id: 'a.txt', originalName: 'readme.txt', size: 100 },
          { id: 'b.png', originalName: 'logo.png', size: 5000 },
        ],
      },
    })];

    render(<ChatView events={events} loading={false} serverId="srv-1" />);

    expect(screen.getByTitle('readme.txt')).toBeDefined();
    expect(screen.getByTitle('logo.png')).toBeDefined();
  });

  it('shows daemonPath HTML render after download while primary click opens source preview', () => {
    const onPreviewFile = vi.fn();
    const wsListeners = new Set<(msg: any) => void>();
    const ws = {
      fsReadFile: vi.fn(() => 'read-attachment-html'),
      onMessage: vi.fn((handler: (msg: any) => void) => {
        wsListeners.add(handler);
        return () => wsListeners.delete(handler);
      }),
    };
    const events = [makeEvent({
      type: 'user.message',
      payload: {
        text: 'render this',
        attachments: [
          { id: 'html-1', originalName: 'page.html', size: 1024, daemonPath: './page.HTML' },
        ],
      },
    })];

    const { container } = render(
      <ChatView
        events={events}
        loading={false}
        serverId="srv-1"
        ws={ws as any}
        workdir="/repo"
        onPreviewFile={onPreviewFile}
      />,
    );

    const row = container.querySelector('.chat-attachment-row') as HTMLElement;
    const buttons = Array.from(row.querySelectorAll('button'));
    expect(buttons).toHaveLength(3);
    expect(buttons[1].getAttribute('title')).toBe('download_file');
    expect(buttons[2].classList.contains('chat-html-preview-btn')).toBe(true);

    fireEvent.click(buttons[0]);
    expect(onPreviewFile).toHaveBeenCalledWith(expect.objectContaining({
      path: '/repo/./page.HTML',
      preferDiff: false,
      preview: { status: 'loading', path: '/repo/./page.HTML' },
      rootPath: '/repo',
      sourcePreviewLive: false,
    }));
    expect(onPreviewFile.mock.calls[0][0].previewViewMode).not.toBe('html-render');

    fireEvent.click(buttons[2]);
    // The daemon now resolves chat-referenced paths itself instead of the
    // client pre-joining them with `workdir`, so the exact attachment
    // daemonPath is sent as-is.
    expect(ws.fsReadFile).toHaveBeenCalledWith('./page.HTML', undefined, { chatFileReference: true });
    expect(onPreviewFile).toHaveBeenCalledTimes(1);
    expect(container.querySelector('.html-fullscreen-preview')).toBeNull();
    expect(document.body.querySelector('.html-fullscreen-preview')).not.toBeNull();

    act(() => {
      for (const listener of wsListeners) {
        listener({
          type: 'fs.read_response',
          requestId: 'read-attachment-html',
          path: '/repo/./page.HTML',
          status: 'ok',
          content: '<!doctype html><title>Attachment</title>',
        });
      }
    });
    expect(document.body.querySelector('.html-safe-preview-frame')).not.toBeNull();
  });

  it('does not show a render action for HTML attachments without daemonPath', async () => {
    const onPreviewFile = vi.fn();
    const events = [makeEvent({
      type: 'user.message',
      payload: {
        text: 'html upload',
        attachments: [
          { id: 'upl_0123456789abcdef01234567', originalName: 'upload.html', size: 1024 },
        ],
      },
    })];

    const { container } = render(
      <ChatView
        events={events}
        loading={false}
        serverId="srv-1"
        ws={{} as any}
        workdir="/repo"
        onPreviewFile={onPreviewFile}
      />,
    );

    const row = container.querySelector('.chat-attachment-row') as HTMLElement;
    const buttons = Array.from(row.querySelectorAll('button'));
    expect(buttons).toHaveLength(2);
    expect(row.querySelector('.chat-html-preview-btn')).toBeNull();

    fireEvent.click(buttons[1]);
    await waitFor(() => {
      expect(downloadAttachmentToCenter).toHaveBeenCalledWith('srv-1', 'upl_0123456789abcdef01234567', 'upload.html', undefined, null);
    });
    expect(previewAttachment).not.toHaveBeenCalled();
    expect(onPreviewFile).not.toHaveBeenCalled();
  });

  it('opens the PC App save picker synchronously on click before passing the handle to downloadAttachmentToCenter', async () => {
    const pickSaveFile = vi.fn(async () => ({
      canceled: false as const,
      handleId: 'h-att-1',
      name: 'report.pdf',
    }));
    (globalThis as Record<string, unknown>).__IMCODES_PC_APP__ = {
      platform: 'win32',
      isElectron: true,
      downloads: {
        pickSaveFile,
        openWriter: vi.fn(),
        writeChunk: vi.fn(),
        closeWriter: vi.fn(),
        abortWriter: vi.fn(),
        getFileSize: vi.fn(),
        revealFile: vi.fn(),
      },
    };

    const events = [makeEvent({
      type: 'user.message',
      payload: {
        text: 'report',
        attachments: [{ id: 'pth_0123456789abcdef01234567', originalName: 'report.pdf', size: 1024 }],
      },
    })];
    const { container } = render(
      <ChatView events={events} loading={false} serverId="srv-1" sessionId="deck_main" />,
    );
    const dlBtn = container.querySelector('.chat-attachment-dl-btn') as HTMLButtonElement;
    fireEvent.click(dlBtn);

    // Must be called synchronously during the click turn before async api import settles
    expect(pickSaveFile).toHaveBeenCalledTimes(1);
    expect(pickSaveFile).toHaveBeenCalledWith({ suggestedName: 'report.pdf' });

    await waitFor(() => {
      expect(downloadAttachmentToCenter).toHaveBeenCalledWith(
        'srv-1',
        'pth_0123456789abcdef01234567',
        'report.pdf',
        'deck_main',
        expect.objectContaining({ handle: expect.objectContaining({ createWritable: expect.any(Function) }) }),
      );
    });
  });

  it('silently ignores save dialog cancellation without starting download or showing an error', async () => {
    const pickSaveFile = vi.fn(async () => ({ canceled: true as const }));
    (globalThis as Record<string, unknown>).__IMCODES_PC_APP__ = {
      platform: 'win32',
      isElectron: true,
      downloads: {
        pickSaveFile,
        openWriter: vi.fn(),
        writeChunk: vi.fn(),
        closeWriter: vi.fn(),
        abortWriter: vi.fn(),
        getFileSize: vi.fn(),
      },
    };

    const events = [makeEvent({
      type: 'user.message',
      payload: {
        text: 'report',
        attachments: [{ id: 'dir_0123456789abcdef01234567', originalName: 'report.pdf', size: 1024 }],
      },
    })];
    const { container } = render(<ChatView events={events} loading={false} serverId="srv-1" />);
    fireEvent.click(container.querySelector('.chat-attachment-dl-btn') as HTMLButtonElement);

    await waitFor(() => expect(pickSaveFile).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    expect(downloadAttachmentToCenter).not.toHaveBeenCalled();
    expect(container.querySelector('.chat-attachment-dl')?.textContent).not.toContain('\u{26A0}');
  });

  it('ignores reentrant clicks while the save picker is already open', async () => {
    let resolvePicker!: (res: { canceled: false; handleId: string; name: string }) => void;
    const pickSaveFile = vi.fn(() => new Promise<{ canceled: false; handleId: string; name: string }>((resolve) => {
      resolvePicker = resolve;
    }));
    (globalThis as Record<string, unknown>).__IMCODES_PC_APP__ = {
      platform: 'win32',
      isElectron: true,
      downloads: {
        pickSaveFile,
        openWriter: vi.fn(),
        writeChunk: vi.fn(),
        closeWriter: vi.fn(),
        abortWriter: vi.fn(),
        getFileSize: vi.fn(),
      },
    };

    const events = [makeEvent({
      type: 'user.message',
      payload: {
        text: 'report',
        attachments: [{ id: 'upl_fedcba9876543210fedcba98', originalName: 'report.pdf', size: 1024 }],
      },
    })];
    const { container } = render(<ChatView events={events} loading={false} serverId="srv-1" />);
    const dlBtn = container.querySelector('.chat-attachment-dl-btn') as HTMLButtonElement;

    fireEvent.click(dlBtn);
    fireEvent.click(dlBtn);
    expect(pickSaveFile).toHaveBeenCalledTimes(1);

    resolvePicker({ canceled: false, handleId: 'h-reentry', name: 'report.pdf' });
    await waitFor(() => expect(downloadAttachmentToCenter).toHaveBeenCalledTimes(1));
  });

  it('renders live metadata #N:(path) attachments consistently with historical compact badges (icon, #N index, basename, full-path title) while preserving opaque handles', async () => {
    const fullPath = '/home/k/.imcodes/uploads/d75527e9c455adc3300dc90ac97c6e59/ScreenRecording_12-12-2026 04-32-07_1.mp4';
    const events = [
      makeEvent({
        type: 'user.message',
        payload: {
          text: `#1:(${fullPath})`,
          attachments: [{
            id: 'd75527e9c455adc3300dc90ac97c6e59',
            originalName: 'ScreenRecording_12-12-2026 04-32-07_1.mp4',
            daemonPath: fullPath,
            mime: 'video/mp4',
            size: 20480,
          }],
        },
      }),
      makeEvent({
        type: 'user.message',
        payload: {
          text: `#1:(${fullPath})`,
        },
      }),
    ];

    const { container } = render(<ChatView events={events} loading={false} serverId="srv-1" sessionId="deck_main" />);
    const bubbles = Array.from(container.querySelectorAll('.chat-user.chat-user-origin-user'));
    expect(bubbles).toHaveLength(2);

    const [liveBubble, histBubble] = bubbles;
    for (const bubble of [liveBubble, histBubble]) {
      const badge = bubble.querySelector('.chat-path-actions-badge');
      expect(badge).toBeTruthy();
      expect(badge?.querySelector('.chat-path-badge-icon [data-file-icon="video"]')).toBeTruthy();
      expect(badge?.querySelector('.chat-path-badge-index')?.textContent).toBe('#1');
      const link = badge?.querySelector('.chat-path-link');
      expect(link?.textContent).toContain('ScreenRecording_12-12-2026 04-32-07_1.mp4');
      expect(link?.getAttribute('title')).toBe(fullPath);
      expect(bubble.querySelector('[data-copy-text]')?.getAttribute('data-copy-text')).toBe(`#1:(${fullPath})`);
      expect(bubble.textContent).not.toContain('/home/k/.imcodes/uploads');
    }

    const liveButtons = Array.from(liveBubble.querySelectorAll('.chat-attachment-row button'));
    fireEvent.click(liveButtons[0]);
    await waitFor(() => expect(previewAttachment).toHaveBeenCalledWith(
      'srv-1', 'd75527e9c455adc3300dc90ac97c6e59', 'deck_main',
    ));
    fireEvent.click(liveButtons[1]);
    await waitFor(() => expect(downloadAttachmentToCenter).toHaveBeenCalledWith(
      'srv-1', 'd75527e9c455adc3300dc90ac97c6e59', 'ScreenRecording_12-12-2026 04-32-07_1.mp4', 'deck_main', null,
    ));
  });

  it('surfaces localized http_file_relay_disabled on both attachment preview and download failures instead of upload_failed', async () => {
    const disabledErr = Object.assign(new Error(`API 403: ${httpFileRelayDisabledBody()}`), {
      status: 403,
      body: httpFileRelayDisabledBody(),
      code: FILE_TRANSFER_HTTP_RELAY_ERROR.DISABLED,
    });
    vi.mocked(previewAttachment).mockRejectedValueOnce(disabledErr);
    vi.mocked(downloadAttachmentToCenter).mockRejectedValueOnce(disabledErr);

    const events = [makeEvent({
      type: 'user.message',
      payload: {
        text: 'report',
        attachments: [{ id: 'upl_0123456789abcdef01234567', originalName: 'report.pdf', size: 1024 }],
      },
    })];

    const { container } = render(<ChatView events={events} loading={false} serverId="srv-1" sessionId="deck_main" />);
    const previewBtn = container.querySelector('.chat-attachment-row button:not(.chat-attachment-dl-btn)') as HTMLButtonElement;
    const dlBtn = container.querySelector('.chat-attachment-dl-btn') as HTMLButtonElement;

    // 1. Preview click failing with 403 http_file_relay_disabled shows localized disabled reason
    fireEvent.click(previewBtn);
    await waitFor(() => expect(container.querySelector('.chat-attachment-dl')?.textContent).toContain('http_file_relay_disabled'));
    expect(container.querySelector('.chat-attachment-dl')?.textContent).not.toContain('upload_failed');

    // 2. Download click failing with 403 http_file_relay_disabled shows localized disabled reason
    fireEvent.click(dlBtn);
    await waitFor(() => expect(downloadAttachmentToCenter).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(container.querySelector('.chat-attachment-dl')?.textContent).toContain('http_file_relay_disabled'));
    expect(container.querySelector('.chat-attachment-dl')?.textContent).not.toContain('upload_failed');
  });
});
