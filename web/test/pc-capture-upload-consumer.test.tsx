// @vitest-environment jsdom
import { act, render } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MSG_COMMAND_ACK, MSG_COMMAND_FAILED } from '@shared/ack-protocol.js';
import type { ServerMessage } from '../src/ws-client.js';
import type { PendingSharedSessionUpload } from '../src/services/share-receiver.js';
import {
  usePcCaptureUploadConsumer,
  type PcCaptureSendWsLike,
  type UsePcCaptureUploadConsumerOptions,
} from '../src/hooks/usePcCaptureUploadConsumer.js';

function makeWsMock() {
  const listeners = new Set<(msg: ServerMessage) => void>();
  const sent: Array<{ command: string; payload: Record<string, unknown> }> = [];
  const ws: PcCaptureSendWsLike = {
    sendSessionCommand: vi.fn((command, payload) => {
      sent.push({ command, payload });
    }),
    onMessage: (handler) => {
      listeners.add(handler);
      return () => { listeners.delete(handler); };
    },
  };
  return {
    ws,
    sent,
    emit: (msg: ServerMessage) => {
      for (const listener of listeners) listener(msg);
    },
  };
}

function ConsumerHarness({ opts }: { opts: UsePcCaptureUploadConsumerOptions }) {
  usePcCaptureUploadConsumer(opts);
  return null;
}

describe('usePcCaptureUploadConsumer', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function makeOpts(overrides: Partial<UsePcCaptureUploadConsumerOptions> = {}): UsePcCaptureUploadConsumerOptions {
    const div = document.createElement('div');
    return {
      pendingSharedUpload: null,
      onPendingSharedUploadConsumed: vi.fn(),
      activeSessionName: 'deck_app_brain',
      serverId: 'srv-1',
      externalRelayOrigin: null,
      uiLocale: 'en',
      composerUploadKey: 'srv-1:deck_app_brain',
      attachmentDraftKey: null,
      hydratedAttachmentDraftKey: null,
      inputDisabled: false,
      isShellLike: false,
      ws: makeWsMock().ws,
      divRef: { current: div },
      uploadAttachmentFiles: vi.fn(async () => true),
      appendTextToComposer: vi.fn(),
      appendAttachmentsToComposer: vi.fn(),
      focusComposer: vi.fn(),
      closeQuickSuggestions: vi.fn(),
      makeCommandId: () => 'cmd-1',
      onSend: vi.fn(),
      onSendFailed: vi.fn(),
      ...overrides,
    };
  }

  it('attach mode waits for upload completion before acking ok and fails on upload error', async () => {
    let resolveUpload!: (ok: boolean) => void;
    const uploadAttachmentFiles = vi.fn(() => new Promise<boolean>((resolve) => {
      resolveUpload = resolve;
    }));
    const onDeliveryResult = vi.fn();
    const upload: PendingSharedSessionUpload = {
      id: 'pc-capture:att-1',
      requestId: 'att-1',
      serverId: 'srv-1',
      sessionName: 'deck_app_brain',
      files: [new File(['png'], 'shot.png', { type: 'image/png' })],
      autoSend: false,
      onDeliveryResult,
    };

    render(<ConsumerHarness opts={makeOpts({ pendingSharedUpload: upload, uploadAttachmentFiles })} />);
    expect(uploadAttachmentFiles).toHaveBeenCalledWith(
      upload.files,
      expect.objectContaining({ requireAll: true, onProgress: expect.any(Function) }),
    );
    expect(onDeliveryResult).not.toHaveBeenCalled();

    await act(async () => {
      resolveUpload(false);
      await Promise.resolve();
    });
    expect(onDeliveryResult).toHaveBeenCalledWith({ ok: false, error: 'upload_failed' });
  });

  it('send_now isolates payload from existing draft, binds exact uploaded path, and waits for WS ack', async () => {
    const wsMock = makeWsMock();
    const appendTextToComposer = vi.fn();
    const appendAttachmentsToComposer = vi.fn();
    const onDeliveryResult = vi.fn();
    const onSend = vi.fn();
    const upload: PendingSharedSessionUpload = {
      id: 'pc-capture:send-1',
      requestId: 'send-1',
      serverId: 'srv-1',
      sessionName: 'deck_app_brain',
      files: [new File(['png'], 'shot.png', { type: 'image/png' })],
      text: 'Look at this error',
      autoSend: true,
      onDeliveryResult,
    };

    render(<ConsumerHarness opts={makeOpts({
      pendingSharedUpload: upload,
      ws: wsMock.ws,
      appendTextToComposer,
      appendAttachmentsToComposer,
      onSend,
      uploadIsolatedFile: async () => ({
        daemonPath: '/uploads/exact-uuid-shot.png',
        id: 'att-uuid',
        serverId: 'srv-1',
      }),
    })} />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Existing composer draft was never touched.
    expect(appendTextToComposer).not.toHaveBeenCalled();
    expect(wsMock.sent).toHaveLength(1);
    expect(wsMock.sent[0]!.payload.text).toBe('#1:(/uploads/exact-uuid-shot.png) Look at this error');
    expect(onDeliveryResult).not.toHaveBeenCalled();

    // Real WS command.ack confirms delivery.
    act(() => {
      wsMock.emit({ type: MSG_COMMAND_ACK, commandId: 'cmd-1', status: 'ok' } as ServerMessage);
    });
    expect(onDeliveryResult).toHaveBeenCalledWith({ ok: true });
    expect(appendAttachmentsToComposer).not.toHaveBeenCalled();
  });

  it('send_now preserves failed capture as draft when WS returns command.failed', async () => {
    const wsMock = makeWsMock();
    const appendTextToComposer = vi.fn();
    const appendAttachmentsToComposer = vi.fn();
    const onDeliveryResult = vi.fn();
    const onSendFailed = vi.fn();
    const upload: PendingSharedSessionUpload = {
      id: 'pc-capture:send-fail',
      requestId: 'send-fail',
      serverId: 'srv-1',
      sessionName: 'deck_app_brain',
      files: [new File(['png'], 'shot.png', { type: 'image/png' })],
      text: 'Retry me',
      autoSend: true,
      onDeliveryResult,
    };

    render(<ConsumerHarness opts={makeOpts({
      pendingSharedUpload: upload,
      ws: wsMock.ws,
      appendTextToComposer,
      appendAttachmentsToComposer,
      onSendFailed,
      uploadIsolatedFile: async () => ({
        daemonPath: '/uploads/fail-shot.png',
        id: 'att-fail',
        serverId: 'srv-1',
      }),
    })} />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    act(() => {
      wsMock.emit({ type: MSG_COMMAND_FAILED, commandId: 'cmd-1', session: 'deck_app_brain', reason: 'daemon_offline', retryable: true } as ServerMessage);
    });
    expect(onDeliveryResult).toHaveBeenCalledWith({ ok: false, error: 'daemon_offline' });
    expect(onSendFailed).toHaveBeenCalledWith('cmd-1', 'daemon_offline');
    expect(appendAttachmentsToComposer).toHaveBeenCalledWith([
      expect.objectContaining({ path: '/uploads/fail-shot.png', name: 'shot.png' }),
    ]);
    expect(appendTextToComposer).toHaveBeenCalledWith('Retry me');
  });

  it('send_now ignores late upload completion after abort signal fires', async () => {
    const controller = new AbortController();
    let resolveUpload!: (val: { daemonPath: string }) => void;
    const wsMock = makeWsMock();
    const onDeliveryResult = vi.fn();
    const upload: PendingSharedSessionUpload = {
      id: 'pc-capture:aborted',
      requestId: 'aborted',
      serverId: 'srv-1',
      sessionName: 'deck_app_brain',
      files: [new File(['png'], 'slow.png', { type: 'image/png' })],
      autoSend: true,
      signal: controller.signal,
      isTerminal: () => controller.signal.aborted,
      onDeliveryResult,
    };

    render(<ConsumerHarness opts={makeOpts({
      pendingSharedUpload: upload,
      ws: wsMock.ws,
      uploadIsolatedFile: () => new Promise((resolve) => { resolveUpload = resolve; }),
    })} />);

    controller.abort();
    await act(async () => {
      resolveUpload({ daemonPath: '/uploads/late.png' });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(wsMock.sent).toHaveLength(0);
    expect(onDeliveryResult).toHaveBeenCalledWith({ ok: false, error: 'delivery_aborted' });
  });

  it('attach mode aborts and settles once on unmount and scope change without focusing late', async () => {
    let capturedSignal!: AbortSignal;
    let resolveUpload!: (ok: boolean) => void;
    const focusComposer = vi.fn();
    const onDeliveryResult = vi.fn();
    const uploadAttachmentFiles = vi.fn((_files: readonly File[], options?: { signal?: AbortSignal }) => {
      capturedSignal = options!.signal!;
      return new Promise<boolean>((resolve) => { resolveUpload = resolve; });
    });
    const upload: PendingSharedSessionUpload = {
      id: 'pc-capture:att-unmount',
      requestId: 'att-unmount',
      serverId: 'srv-1',
      sessionName: 'deck_app_brain',
      files: [new File(['png'], 'shot.png', { type: 'image/png' })],
      autoSend: false,
      onDeliveryResult,
    };

    const view = render(<ConsumerHarness opts={makeOpts({
      pendingSharedUpload: upload,
      uploadAttachmentFiles,
      focusComposer,
    })} />);

    expect(capturedSignal.aborted).toBe(false);
    view.unmount();
    expect(capturedSignal.aborted).toBe(true);
    expect(onDeliveryResult).toHaveBeenCalledTimes(1);
    expect(onDeliveryResult).toHaveBeenCalledWith({ ok: false, error: 'unmounted' });

    await act(async () => {
      resolveUpload(true);
      await Promise.resolve();
    });
    expect(onDeliveryResult).toHaveBeenCalledTimes(1);
    expect(focusComposer).not.toHaveBeenCalled();

    // Scope change while still mounted also aborts attach upload cleanly.
    let scopeSignal!: AbortSignal;
    let resolveScopeUpload!: (ok: boolean) => void;
    const onScopeResult = vi.fn();
    const upload2: PendingSharedSessionUpload = {
      id: 'pc-capture:att-scope',
      requestId: 'att-scope',
      serverId: 'srv-1',
      sessionName: 'deck_app_brain',
      files: [new File(['png'], 'shot2.png', { type: 'image/png' })],
      autoSend: false,
      onDeliveryResult: onScopeResult,
    };
    const uploadAttachmentFiles2 = vi.fn((_files: readonly File[], options?: { signal?: AbortSignal }) => {
      scopeSignal = options!.signal!;
      return new Promise<boolean>((resolve) => { resolveScopeUpload = resolve; });
    });
    const view2 = render(<ConsumerHarness opts={makeOpts({
      pendingSharedUpload: upload2,
      uploadAttachmentFiles: uploadAttachmentFiles2,
      composerUploadKey: 'srv-1:deck_app_brain',
      focusComposer,
    })} />);
    expect(scopeSignal.aborted).toBe(false);
    view2.rerender(<ConsumerHarness opts={makeOpts({
      pendingSharedUpload: null,
      uploadAttachmentFiles: uploadAttachmentFiles2,
      composerUploadKey: 'srv-1:deck_other_brain',
      focusComposer,
    })} />);
    expect(scopeSignal.aborted).toBe(true);
    expect(onScopeResult).toHaveBeenCalledTimes(1);
    expect(onScopeResult).toHaveBeenCalledWith({ ok: false, error: 'session_changed' });

    await act(async () => {
      resolveScopeUpload(true);
      await Promise.resolve();
    });
    expect(onScopeResult).toHaveBeenCalledTimes(1);
    expect(focusComposer).not.toHaveBeenCalled();
  });
});
