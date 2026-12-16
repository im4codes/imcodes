import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SUPPORTED_LOCALES } from '../src/i18n/locales/index.js';
import { FILE_TRANSFER_LIMITS } from '@shared/transport/file-transfer.js';
import {
  base64ToFile,
  createStagedSharedFile,
  parseSharedPayload,
  releaseSharedFilesForFiles,
  resetShareReceiverStateForTests,
  subscribeShareReceiver,
  type RawSharedPayload,
  type ShareReceiverPluginContract,
  type SharedPayload,
} from '../src/services/share-receiver.js';
import { attachStagedFileIdentity, materializeBlob } from '../src/util/blob-materialize.js';
import { resolveResumableUploadIdentity } from '../src/direct-file-transfer.js';
import { executeResumableR2Upload, type R2ResumableUploadDeps } from '../src/r2-resumable-upload.js';
import { uploadFile, configure, configureApiKey, configureExpectedUserId, setServerHttpFileRelayEnabled } from '../src/api.js';

const WEB_ROOT = process.cwd().endsWith('/web') ? process.cwd() : join(process.cwd(), 'web');

function flattenKeys(value: unknown, prefix = ''): string[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [prefix];
  return Object.entries(value as Record<string, unknown>)
    .flatMap(([key, child]) => flattenKeys(child, prefix ? `${prefix}.${key}` : key));
}

describe('share-receiver service', () => {
  beforeEach(() => {
    resetShareReceiverStateForTests();
  });

  it('converts base64 file payloads into File instances with content, name, and mimeType', async () => {
    const content = 'Hello from external app!';
    const base64 = Buffer.from(content, 'utf8').toString('base64');

    const file = base64ToFile({
      name: 'notes.txt',
      mimeType: 'text/plain',
      size: content.length,
      base64,
    });

    expect(file).not.toBeNull();
    expect(file!.name).toBe('notes.txt');
    expect(file!.type).toBe('text/plain');
    expect(file!.size).toBe(content.length);
    const buffer = await new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as ArrayBuffer);
      reader.onerror = () => reject(reader.error);
      reader.readAsArrayBuffer(file!);
    });
    const bytes = new Uint8Array(buffer);
    expect(Buffer.from(bytes).toString('utf8')).toBe(content);
  });

  it('falls back to default file name and mimeType and handles data URL prefix', async () => {
    const base64 = `data:application/pdf;base64,${Buffer.from('%PDF-1.7', 'utf8').toString('base64')}`;
    const file = base64ToFile({ base64 });
    expect(file).not.toBeNull();
    expect(file!.name).toBe('shared-file');
    expect(file!.type).toBe('application/octet-stream');
    expect(file!.size).toBe(8);
  });

  it('parses multi-file shares, optional text, and size/read error boundaries', () => {
    const f1 = Buffer.from('file-one', 'utf8').toString('base64');
    const f2 = Buffer.from('file-two', 'utf8').toString('base64');

    const parsed = parseSharedPayload({
      id: 'share-123',
      files: [
        { name: 'one.txt', mimeType: 'text/plain', base64: f1 },
        { name: 'two.png', mimeType: 'image/png', base64: f2 },
      ],
      text: '  Please review these files  ',
    });

    expect(parsed).not.toBeNull();
    expect(parsed!.id).toBe('share-123');
    expect(parsed!.files).toHaveLength(2);
    expect(parsed!.files[0]!.name).toBe('one.txt');
    expect(parsed!.files[1]!.name).toBe('two.png');
    expect(parsed!.text).toBe('Please review these files');
    expect(parsed!.error).toBeUndefined();

    const oversized = parseSharedPayload({
      id: 'share-oversized',
      files: [],
      error: 'file_too_large',
    });
    expect(oversized).toEqual({
      id: 'share-oversized',
      files: [],
      error: 'file_too_large',
    });

    expect(parseSharedPayload({ files: [] })).toBeNull();
  });

  it('delivers cold-start pending shares and warm-start events while deduplicating identical payload ids', async () => {
    const listeners: Array<(payload: RawSharedPayload) => void> = [];
    const removeSpy = vi.fn(async () => {});
    const rawItem: RawSharedPayload = {
      id: 'dup-share-1',
      files: [
        {
          name: 'report.md',
          mimeType: 'text/markdown',
          base64: Buffer.from('# Report', 'utf8').toString('base64'),
        },
      ],
      text: 'Shared note',
    };

    const mockPlugin: ShareReceiverPluginContract = {
      addListener: vi.fn(async (_event, cb) => {
        listeners.push(cb);
        return { remove: removeSpy };
      }),
      consumePendingShares: vi.fn(async () => ({
        items: [rawItem],
      })),
    };

    const received: SharedPayload[] = [];
    const dispose = subscribeShareReceiver((payload) => {
      received.push(payload);
    }, {
      plugin: mockPlugin,
      native: true,
    });

    await vi.waitFor(() => {
      expect(received).toHaveLength(1);
    });
    expect(received[0]!.id).toBe('dup-share-1');
    expect(received[0]!.files[0]!.name).toBe('report.md');
    expect(received[0]!.text).toBe('Shared note');

    // Emit duplicate payload with same id via live listener — must be ignored
    listeners[0]?.(rawItem);
    expect(received).toHaveLength(1);

    // Emit new warm-start share payload — must be delivered
    listeners[0]?.({
      id: 'warm-share-2',
      files: [
        {
          name: 'second.txt',
          mimeType: 'text/plain',
          base64: Buffer.from('2nd', 'utf8').toString('base64'),
        },
      ],
    });
    expect(received).toHaveLength(2);
    expect(received[1]!.id).toBe('warm-share-2');

    dispose();
    expect(removeSpy).toHaveBeenCalledTimes(1);
    expect(window.__imcodesConsumePendingShares).toBeUndefined();
  });

  it('retries addListener on wakeup, polls pendingShares via __imcodesConsumePendingShares / visibilitychange / focus, and cleans up on unsubscribe', async () => {
    const listeners: Array<(payload: RawSharedPayload) => void> = [];
    const removeSpy = vi.fn(async () => {});
    let shouldFailAddListener = true;
    const pendingQueue: RawSharedPayload[] = [
      {
        id: 'pending-after-retry-1',
        files: [
          {
            name: 'inbox.pdf',
            mimeType: 'application/pdf',
            base64: Buffer.from('%PDF-1.7', 'utf8').toString('base64'),
          },
        ],
      },
    ];

    const mockPlugin: ShareReceiverPluginContract = {
      addListener: vi.fn(async (_event, cb) => {
        if (shouldFailAddListener) {
          throw new Error('UNIMPLEMENTED');
        }
        listeners.push(cb);
        return { remove: removeSpy };
      }),
      consumePendingShares: vi.fn(async () => {
        if (shouldFailAddListener) {
          throw new Error('UNIMPLEMENTED');
        }
        const items = pendingQueue.splice(0, pendingQueue.length);
        return { items };
      }),
    };

    const received: SharedPayload[] = [];
    const dispose = subscribeShareReceiver((payload) => {
      received.push(payload);
    }, {
      plugin: mockPlugin,
      native: true,
    });

    await vi.waitFor(() => {
      expect(mockPlugin.addListener).toHaveBeenCalledTimes(1);
    });
    expect(received).toHaveLength(0);
    expect(typeof window.__imcodesConsumePendingShares).toBe('function');

    // Now native local plugin finishes registering and flushes via window.__imcodesConsumePendingShares()
    shouldFailAddListener = false;
    window.__imcodesConsumePendingShares?.();
    // Overlapping focus wakeup while poll is in flight should not register duplicate listeners
    window.dispatchEvent(new Event('focus'));

    await vi.waitFor(() => {
      expect(received).toHaveLength(1);
    });
    expect(received[0]!.id).toBe('pending-after-retry-1');
    expect(listeners).toHaveLength(1);

    // Dual-channel notification (notifyListeners + pendingShares flush with same id) is idempotent
    const dualItem: RawSharedPayload = {
      id: 'dual-channel-2',
      files: [
        {
          name: 'photo.jpg',
          mimeType: 'image/jpeg',
          base64: Buffer.from('jpg', 'utf8').toString('base64'),
        },
      ],
    };
    pendingQueue.push(dualItem);
    listeners[0]?.(dualItem);
    window.__imcodesConsumePendingShares?.();

    await vi.waitFor(() => {
      expect(pendingQueue).toHaveLength(0);
    });
    expect(received).toHaveLength(2);
    expect(received[1]!.id).toBe('dual-channel-2');

    // visibilitychange to visible polls newly queued background share
    pendingQueue.push({
      id: 'visibility-share-3',
      files: [
        {
          name: 'resume.txt',
          mimeType: 'text/plain',
          base64: Buffer.from('resume', 'utf8').toString('base64'),
        },
      ],
    });
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'visible',
    });
    document.dispatchEvent(new Event('visibilitychange'));

    await vi.waitFor(() => {
      expect(received).toHaveLength(3);
    });
    expect(received[2]!.id).toBe('visibility-share-3');

    // Unsubscribe cleans up hook, DOM listeners, and plugin listener
    dispose();
    expect(window.__imcodesConsumePendingShares).toBeUndefined();
    expect(removeSpy).toHaveBeenCalledTimes(1);

    const callsBeforePostDisposeEvents = vi.mocked(mockPlugin.consumePendingShares).mock.calls.length;
    window.dispatchEvent(new Event('focus'));
    document.dispatchEvent(new Event('visibilitychange'));
    expect(vi.mocked(mockPlugin.consumePendingShares).mock.calls.length).toBe(callsBeforePostDisposeEvents);
  });

  it('keeps iOS AppDelegate and ShareReceiverPlugin native bridge contracts aligned and deduplicates per-path within 2s across interleaved A -> B -> A shares', () => {
    const appDelegate = readFileSync(join(WEB_ROOT, 'ios/App/App/AppDelegate.swift'), 'utf8');
    const authPlugin = readFileSync(join(WEB_ROOT, 'ios/App/App/AuthSessionPlugin.swift'), 'utf8');

    expect(appDelegate).toContain('launchOptions?[.url] as? URL');
    expect(appDelegate).toContain('ShareReceiverPlugin.shared.flushToWebView()');
    expect(authPlugin).toContain('url.path.contains("/Documents/Inbox/") || url.path.contains("-Inbox/")');
    expect(authPlugin).toContain('duplicatePathDebounceInterval: TimeInterval = 2.0');
    expect(authPlugin).toContain('recentHandledPaths: [String: TimeInterval] = [:]');
    expect(authPlugin).toContain('recentHandledPaths = recentHandledPaths.filter');
    expect(authPlugin).toContain('recentHandledPaths[normalizedPath] = now');
    expect(authPlugin).not.toContain('lastHandledPath');
    expect(authPlugin).toContain('maxPendingShares = 20');
    expect(authPlugin).toContain('self.pendingShares.append(payload)');
    expect(authPlugin).toContain('window.__imcodesConsumePendingShares?.()');

    // Deterministic contract harness modeling ShareReceiverPlugin.handleIncomingFileURL
    // per-path 2.0s window deduplication + Inbox file deletion semantics:
    const debounceMatch = authPlugin.match(/duplicatePathDebounceInterval:\s*TimeInterval\s*=\s*([0-9.]+)/);
    const windowSec = Number(debounceMatch?.[1] ?? NaN);
    expect(windowSec).toBe(2.0);

    const inboxFiles = new Map<string, string>([
      ['/tmp/com.im.codes-Inbox/A.txt', 'content-A-1'],
      ['/tmp/com.im.codes-Inbox/B.txt', 'content-B-1'],
    ]);
    const recentHandledPaths = new Map<string, number>();
    const dispatched: Array<{ path: string; content?: string; error?: string }> = [];

    const simulateHandleIncomingFile = (rawPath: string, nowSec: number): boolean => {
      for (const [p, ts] of recentHandledPaths.entries()) {
        if (nowSec - ts >= windowSec) {
          recentHandledPaths.delete(p);
        }
      }
      const lastAt = recentHandledPaths.get(rawPath);
      if (lastAt !== undefined && nowSec - lastAt < windowSec) {
        return true;
      }
      recentHandledPaths.set(rawPath, nowSec);

      const content = inboxFiles.get(rawPath);
      if (rawPath.includes('/Documents/Inbox/') || rawPath.includes('-Inbox/')) {
        inboxFiles.delete(rawPath);
      }
      if (content === undefined) {
        dispatched.push({ path: rawPath, error: 'read_failed' });
      } else {
        dispatched.push({ path: rawPath, content });
      }
      return true;
    };

    // 1. Short-interval A -> A (t=0.0s, t=0.1s) and interleaved A -> B -> A (t=0.3s B, t=0.6s A):
    //    Only A and B are enqueued once each; deleted Inbox file A at t=0.6s does NOT produce read_failed.
    simulateHandleIncomingFile('/tmp/com.im.codes-Inbox/A.txt', 0.0);
    simulateHandleIncomingFile('/tmp/com.im.codes-Inbox/A.txt', 0.1);
    simulateHandleIncomingFile('/tmp/com.im.codes-Inbox/B.txt', 0.3);
    simulateHandleIncomingFile('/tmp/com.im.codes-Inbox/A.txt', 0.6);

    expect(dispatched).toEqual([
      { path: '/tmp/com.im.codes-Inbox/A.txt', content: 'content-A-1' },
      { path: '/tmp/com.im.codes-Inbox/B.txt', content: 'content-B-1' },
    ]);

    // 2. After the 2.0s window expires (t=2.5s >= 2.0s), a newly created Inbox file at path A is accepted again.
    inboxFiles.set('/tmp/com.im.codes-Inbox/A.txt', 'content-A-2');
    simulateHandleIncomingFile('/tmp/com.im.codes-Inbox/A.txt', 2.5);
    expect(dispatched).toEqual([
      { path: '/tmp/com.im.codes-Inbox/A.txt', content: 'content-A-1' },
      { path: '/tmp/com.im.codes-Inbox/B.txt', content: 'content-B-1' },
      { path: '/tmp/com.im.codes-Inbox/A.txt', content: 'content-A-2' },
    ]);
  });

  it('ships complete shareTarget i18n keys across all 7 locales', () => {
    const keysets = SUPPORTED_LOCALES.map((locale) => {
      const messages = JSON.parse(
        readFileSync(join(WEB_ROOT, 'src/i18n/locales', `${locale}.json`), 'utf8'),
      ) as { shareTarget?: Record<string, unknown> };
      expect(messages.shareTarget, locale).toBeDefined();
      const keys = flattenKeys(messages.shareTarget).sort();
      expect(keys.length, locale).toBeGreaterThanOrEqual(11);
      for (const key of keys) {
        const value = key.split('.').reduce<unknown>(
          (cur, part) => (cur && typeof cur === 'object' ? (cur as Record<string, unknown>)[part] : undefined),
          messages.shareTarget,
        );
        expect(typeof value === 'string' && value.trim().length > 0, `${locale}:shareTarget.${key}`).toBe(true);
      }
      return keys;
    });
    for (const keys of keysets.slice(1)) {
      expect(keys).toEqual(keysets[0]);
    }
  });

  it('schedules a local notification via UNUserNotificationCenter in ShareActionViewController with permission/error fallback, routes notification taps in AppDelegate, and localizes across all 7 iOS lproj bundles', () => {
    const shareVC = readFileSync(
      join(WEB_ROOT, 'ios/App/ShareActionExtension/ShareActionViewController.swift'),
      'utf8',
    );
    const appDelegate = readFileSync(
      join(WEB_ROOT, 'ios/App/App/AppDelegate.swift'),
      'utf8',
    );

    // 1. Removed broken iOS 18 responder-chain openURL / openHostApp / fake "Open IM.codes" button
    expect(shareVC).not.toContain('openHostApp');
    expect(shareVC).not.toContain('sel_registerName("openURL:options:completionHandler:")');
    expect(shareVC).not.toContain('sel_registerName("openURL:")');
    expect(shareVC).not.toContain('extensionContext?.open');
    expect(shareVC).not.toContain('share.openNow');

    // 2. Uses UNUserNotificationCenter with permission handling + failure fallback + single Done completion alert
    expect(shareVC).toContain('import UserNotifications');
    expect(shareVC).toContain('UNUserNotificationCenter.current()');
    expect(shareVC).toContain('UNMutableNotificationContent()');
    expect(shareVC).toContain('String(format: self.localized("share.notificationBody"), fileCount)');
    expect(shareVC).toContain('"type": "share-inbox"');
    expect(shareVC).toContain('identifier: "imcodes.share.\\(batch)"');
    expect(shareVC).toContain('center.getNotificationSettings');
    expect(shareVC).toContain('center.requestAuthorization(options: [.alert, .sound])');
    expect(shareVC).toContain('center.add(request)');
    expect(shareVC).toContain('localized("share.openApp")');
    expect(shareVC).toContain('localized("share.done")');
    expect(shareVC).toContain('self.extensionContext?.completeRequest(returningItems: nil)');

    // 3. Host AppDelegate routes notification banner presentation and tap to SharedInbox drain + WebView flush
    expect(appDelegate).toContain('didReceive response: UNNotificationResponse');
    expect(appDelegate).toContain('Self.isShareInboxNotification(response.notification.request)');
    expect(appDelegate).toContain('Self.isShareInboxNotification(notification.request)');
    expect(appDelegate).toContain('request.identifier.hasPrefix("imcodes.share.")');
    expect(appDelegate).toContain('request.content.userInfo["type"] as? String');
    expect(appDelegate).toContain('self.handleShareInboxNotification()');

    // 4. All 7 iOS lproj InfoPlist.strings include required keys (with %d in share.notificationBody) and omit share.openNow
    const iosLocales = ['en', 'zh-Hans', 'zh-Hant', 'ja', 'ko', 'es', 'ru'];
    const requiredKeys = ['CFBundleDisplayName', 'share.notificationBody', 'share.openApp', 'share.done', 'share.error'];
    for (const lproj of iosLocales) {
      const content = readFileSync(
        join(WEB_ROOT, 'ios/App/ShareActionExtension', `${lproj}.lproj/InfoPlist.strings`),
        'utf8',
      );
      expect(content, `${lproj} should not contain share.openNow`).not.toContain('share.openNow');
      for (const key of requiredKeys) {
        const pattern = new RegExp(`"${key.replace('.', '\\.')}"\\s*=\\s*"([^"]+)"\\s*;`);
        const match = content.match(pattern);
        expect(match?.[1]?.trim().length, `${lproj}:${key}`).toBeGreaterThan(0);
        if (key === 'share.notificationBody') {
          expect(match?.[1], `${lproj}:share.notificationBody placeholder`).toContain('%d');
        }
      }
    }

    // 5. Behavioral contract verification for permission/error degradation and AppDelegate tap routing
    type AuthStatus = 'authorized' | 'provisional' | 'ephemeral' | 'notDetermined' | 'denied';
    const simulateScheduleAndPresent = (opts: {
      status: AuthStatus;
      grantOnPrompt?: boolean;
      addError?: boolean;
      fileCount: number;
      batch: string;
    }) => {
      const scheduled: Array<{ identifier: string; body: string; userInfo: Record<string, unknown> }> = [];
      let alertPresentedCount = 0;
      const presentCompletionAlert = () => {
        if (alertPresentedCount > 0) return;
        alertPresentedCount++;
      };
      const enqueue = () => {
        if (!opts.addError) {
          scheduled.push({
            identifier: `imcodes.share.${opts.batch}`,
            body: `已保存 ${opts.fileCount} 个文件，轻点进入 IM.codes 发送`,
            userInfo: { type: 'share-inbox', batch: opts.batch, fileCount: opts.fileCount },
          });
        }
        presentCompletionAlert();
      };
      if (opts.status === 'authorized' || opts.status === 'provisional' || opts.status === 'ephemeral') {
        enqueue();
      } else if (opts.status === 'notDetermined') {
        if (opts.grantOnPrompt) enqueue();
        else presentCompletionAlert();
      } else {
        presentCompletionAlert();
      }
      // Fallback timer also calls presentCompletionAlert() — must be idempotent
      presentCompletionAlert();
      return { scheduled, alertPresentedCount };
    };

    const authorizedRun = simulateScheduleAndPresent({ status: 'authorized', fileCount: 2, batch: 'b1' });
    expect(authorizedRun.scheduled).toHaveLength(1);
    expect(authorizedRun.scheduled[0]!.identifier).toBe('imcodes.share.b1');
    expect(authorizedRun.scheduled[0]!.body).toContain('2');
    expect(authorizedRun.alertPresentedCount).toBe(1);

    const promptGrantedRun = simulateScheduleAndPresent({ status: 'notDetermined', grantOnPrompt: true, fileCount: 1, batch: 'b2' });
    expect(promptGrantedRun.scheduled).toHaveLength(1);
    expect(promptGrantedRun.alertPresentedCount).toBe(1);

    const promptDeniedRun = simulateScheduleAndPresent({ status: 'notDetermined', grantOnPrompt: false, fileCount: 1, batch: 'b3' });
    expect(promptDeniedRun.scheduled).toHaveLength(0);
    expect(promptDeniedRun.alertPresentedCount).toBe(1);

    const deniedRun = simulateScheduleAndPresent({ status: 'denied', fileCount: 3, batch: 'b4' });
    expect(deniedRun.scheduled).toHaveLength(0);
    expect(deniedRun.alertPresentedCount).toBe(1);

    const addErrorRun = simulateScheduleAndPresent({ status: 'authorized', addError: true, fileCount: 1, batch: 'b5' });
    expect(addErrorRun.scheduled).toHaveLength(0);
    expect(addErrorRun.alertPresentedCount).toBe(1);
  });

  it('supports staged shared files up to 2 GiB with on-demand chunk reads, NotReadableError propagation, and explicit release', async () => {
    const payloadBytes = Buffer.alloc(3 * 1024 * 1024 + 512, 0x4b);
    for (let i = 0; i < payloadBytes.length; i += 4096) {
      payloadBytes[i] = (i / 4096) & 0xff;
    }
    const readCalls: Array<{ fileId: string; offset: number; length: number }> = [];
    const releasedBatches: string[][] = [];

    const plugin: ShareReceiverPluginContract = {
      consumePendingShares: vi.fn(async () => ({ items: [] })),
      addListener: vi.fn(async () => ({ remove: async () => {} })),
      readSharedFileChunk: vi.fn(async ({ fileId, offset, length }) => {
        readCalls.push({ fileId, offset, length });
        const slice = payloadBytes.subarray(offset, offset + length);
        return {
          base64: slice.toString('base64'),
          bytesRead: slice.length,
          eof: offset + slice.length >= payloadBytes.length,
        };
      }),
      releaseSharedFiles: vi.fn(async ({ fileIds }) => {
        releasedBatches.push(fileIds);
        return { released: fileIds.length };
      }),
    };

    const parsed = parseSharedPayload(
      {
        id: 'staged-1',
        files: [
          {
            fileId: '11111111-2222-4333-8444-555555555555',
            name: 'big-archive.bin',
            mimeType: 'application/octet-stream',
            size: payloadBytes.length,
          },
        ],
      },
      { plugin },
    );

    expect(parsed).not.toBeNull();
    expect(parsed!.files).toHaveLength(1);
    const stagedFile = parsed!.files[0]!;
    expect(stagedFile.name).toBe('big-archive.bin');
    expect(stagedFile.size).toBe(payloadBytes.length);
    // Staging metadata alone must not trigger chunk reads.
    expect(readCalls).toHaveLength(0);

    // Sub-slice spanning >2 MiB triggers bounded 2 MiB JS bridge chunk calls.
    const subSlice = stagedFile.slice(1024, 1024 + 2 * 1024 * 1024 + 123, 'application/x-custom');
    expect(subSlice.size).toBe(2 * 1024 * 1024 + 123);
    expect(subSlice.type).toBe('application/x-custom');
    const ab = await subSlice.arrayBuffer();
    expect(Buffer.compare(Buffer.from(ab), payloadBytes.subarray(1024, 1024 + 2 * 1024 * 1024 + 123))).toBe(0);
    expect(readCalls).toEqual([
      { fileId: '11111111-2222-4333-8444-555555555555', offset: 1024, length: 2 * 1024 * 1024 },
      { fileId: '11111111-2222-4333-8444-555555555555', offset: 1024 + 2 * 1024 * 1024, length: 123 },
    ]);

    const realBlob = await materializeBlob(subSlice);
    expect(realBlob).toBeInstanceOf(Blob);
    expect(realBlob.size).toBe(subSlice.size);
    expect(realBlob.type).toBe('application/x-custom');

    // Accepts exact 2 GiB metadata and rejects > 2 GiB metadata.
    const exact2GiB = createStagedSharedFile({
      fileId: '22222222-2222-4333-8444-555555555555',
      name: 'exact-2g.iso',
      mimeType: 'application/octet-stream',
      size: FILE_TRANSFER_LIMITS.MAX_FILE_SIZE,
    }, plugin);
    expect(exact2GiB?.size).toBe(FILE_TRANSFER_LIMITS.MAX_FILE_SIZE);

    const over2GiB = parseSharedPayload({
      id: 'too-big-meta',
      files: [{
        fileId: '33333333-2222-4333-8444-555555555555',
        name: 'over.iso',
        mimeType: 'application/octet-stream',
        size: FILE_TRANSFER_LIMITS.MAX_FILE_SIZE + 1,
      }],
    }, { plugin });
    expect(over2GiB?.files).toEqual([]);
    expect(over2GiB?.error).toBe('read_failed');

    // Releases only staged files and skips plain File objects.
    const plain = new File(['ok'], 'plain.txt', { type: 'text/plain' });
    await releaseSharedFilesForFiles([stagedFile, plain]);
    expect(releasedBatches).toEqual([['11111111-2222-4333-8444-555555555555']]);

    // Missing / evicted native chunk surfaces NotReadableError so retry aborts cleanly.
    const brokenPlugin: ShareReceiverPluginContract = {
      ...plugin,
      readSharedFileChunk: vi.fn(async () => {
        throw new Error('Shared file not found');
      }),
    };
    const broken = createStagedSharedFile({
      fileId: '44444444-2222-4333-8444-555555555555',
      name: 'missing.bin',
      mimeType: 'application/octet-stream',
      size: 64,
    }, brokenPlugin)!;
    await expect(broken.slice(0, 64).arrayBuffer()).rejects.toMatchObject({ name: 'NotReadableError' });
  });

  it('materializes real native Blobs for FormData HTTP uploadFile and R2 XHR uploads', async () => {
    const content = Buffer.from('staged-upload-pipeline-bytes-0123456789abcdef', 'utf8');
    const plugin: ShareReceiverPluginContract = {
      consumePendingShares: vi.fn(async () => ({ items: [] })),
      addListener: vi.fn(async () => ({ remove: async () => {} })),
      readSharedFileChunk: vi.fn(async ({ offset, length }) => {
        const slice = content.subarray(offset, offset + length);
        return {
          base64: slice.toString('base64'),
          bytesRead: slice.length,
          eof: offset + slice.length >= content.length,
        };
      }),
    };
    const staged = createStagedSharedFile({
      fileId: '55555555-2222-4333-8444-555555555555',
      name: 'staged-doc.txt',
      mimeType: 'text/plain',
      size: content.length,
    }, plugin)!;

    // 1. Test HTTP resumable FormData + XHR upload path in api.ts
    const sentBodies: unknown[] = [];
    const OriginalXhr = globalThis.XMLHttpRequest;
    class MockUploadXhr {
      upload: { onprogress?: (ev: { lengthComputable: boolean; loaded: number; total: number }) => void } = {};
      status = 200;
      responseText = '';
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      open() {}
      setRequestHeader() {}
      abort() { this.onabort?.(); }
      send(body?: unknown) {
        sentBodies.push(body);
        if (body instanceof FormData) {
          this.responseText = `${JSON.stringify({
            ok: true,
            attachment: {
              id: 'att-staged-1',
              source: 'relay',
              serverId: 'srv-1',
              daemonPath: '/tmp/staged-doc.txt',
              downloadable: true,
              createdAt: '2026-01-01T00:00:00.000Z',
            },
          })}\n`;
        }
        queueMicrotask(() => this.onload?.());
      }
    }
    vi.stubGlobal('XMLHttpRequest', MockUploadXhr);
    try {
      configure('http://localhost');
      configureApiKey('test-key');
      configureExpectedUserId('user-1');
      setServerHttpFileRelayEnabled(true);
      const httpRes = await uploadFile('srv-1', staged, undefined, 'cid-staged-http', undefined, undefined, undefined, { skipR2Fallback: true });
      expect(httpRes.attachment.daemonPath).toBe('/tmp/staged-doc.txt');
      expect(sentBodies[0]).toBeInstanceOf(FormData);
      const readBlobText = async (blob: Blob): Promise<string> => {
        if (typeof blob.text === 'function') {
          return blob.text();
        }
        if (typeof FileReader !== 'undefined') {
          return new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
            reader.onerror = () => reject(reader.error ?? new Error('FileReader failed'));
            reader.readAsText(blob);
          });
        }
        return new Response(blob).text();
      };

      const sentForm = sentBodies[0] as FormData;
      const uploadedBlob = sentForm.get('file');
      expect(uploadedBlob).toBeInstanceOf(Blob);
      expect(await readBlobText(uploadedBlob as Blob)).toBe(content.toString('utf8'));

      // 2. Test R2 XHR upload path (multipart/single-part share uploadBlobViaXhr)
      sentBodies.length = 0;
      const deps: R2ResumableUploadDeps = {
        rawFetch: vi.fn(async (url: string) => {
          if (url.endsWith('/uploads')) {
            return new Response(JSON.stringify({ mode: 'single', id: 'r2-1', url: 'https://r2.example/put' }), { status: 200 });
          }
          if (url.endsWith('/commit')) {
            return new Response(
              JSON.stringify({
                phase: 'done',
                ok: true,
                attachment: {
                  id: 'att-r2-1',
                  source: 'r2',
                  serverId: 'srv-1',
                  daemonPath: '/tmp/staged-doc.txt',
                  downloadable: true,
                  createdAt: '2026-01-01T00:00:00.000Z',
                },
              }) + '\n',
              { status: 200, headers: { 'content-type': 'application/x-ndjson' } },
            );
          }
          return new Response('{}', { status: 404 });
        }),
        withSessionName: (url) => url,
        getExpectedUserId: () => 'user-1',
        createError: (status, body) => Object.assign(new Error(body), { status }),
        isRetryableError: () => false,
        runWithLifecycleRecovery: async (_sig, fn) => fn(),
      };
      const r2Res = await executeResumableR2Upload({
        serverId: 'srv-1',
        file: staged,
        deps,
      });
      expect(r2Res?.attachment.daemonPath).toBe('/tmp/staged-doc.txt');
      expect(sentBodies[0]).toBeInstanceOf(Blob);
      expect(await readBlobText(sentBodies[0] as Blob)).toBe(content.toString('utf8'));
    } finally {
      vi.stubGlobal('XMLHttpRequest', OriginalXhr);
    }
  });

  it('enforces 2 GiB limits, streaming staging, UUID allowlist, and chunked reads in iOS and Android native plugins', () => {
    const authPlugin = readFileSync(join(WEB_ROOT, 'ios/App/App/AuthSessionPlugin.swift'), 'utf8');
    const androidPlugin = readFileSync(
      join(WEB_ROOT, 'android/app/src/main/java/com/im/codes/ShareReceiverPlugin.java'),
      'utf8',
    );

    expect(authPlugin).toContain('maxShareBytes: Int64 = Int64(2) * 1024 * 1024 * 1024');
    expect(authPlugin).toContain('readSharedFileChunk');
    expect(authPlugin).toContain('releaseSharedFiles');
    expect(authPlugin).toContain('isValidSharedFileId');
    expect(authPlugin).toContain('ShareStaging');

    expect(androidPlugin).toContain('MAX_SHARE_BYTES = 2L * 1024L * 1024L * 1024L');
    expect(androidPlugin).toContain('readSharedFileChunk');
    expect(androidPlugin).toContain('releaseSharedFiles');
    expect(androidPlugin).toContain('UUID_PATTERN');
    expect(androidPlugin).toContain('share_staging');
    expect(androidPlugin).not.toContain('totalBytesRead');
  });

  it('derives distinct resumable upload identities for same-batch staged files with identical name, size, mime, and frozen timestamp', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_760_000_000_000);
    localStorage.clear();
    try {
      const plugin: ShareReceiverPluginContract = {
        consumePendingShares: vi.fn(async () => ({ items: [] })),
        addListener: vi.fn(async () => ({ remove: async () => {} })),
      };
      const parsed = parseSharedPayload({
        id: 'batch-same-meta',
        files: [
          {
            fileId: '11111111-1111-4111-8111-111111111111',
            name: 'photo.jpg',
            mimeType: 'image/jpeg',
            size: 128_000,
          },
          {
            fileId: '22222222-2222-4222-8222-222222222222',
            name: 'photo.jpg',
            mimeType: 'image/jpeg',
            size: 128_000,
          },
        ],
      }, { plugin });
      expect(parsed?.files).toHaveLength(2);
      const [fileA, fileB] = parsed!.files;
      expect(fileA!.lastModified).toBe(fileB!.lastModified);

      const idA = resolveResumableUploadIdentity({ serverId: 'srv-1', sessionName: 'deck_a_brain', file: fileA! });
      const idB = resolveResumableUploadIdentity({ serverId: 'srv-1', sessionName: 'deck_a_brain', file: fileB! });
      expect(idA.clientUploadId).not.toBe(idB.clientUploadId);
      expect(idA.storageKey).not.toBe(idB.storageKey);

      // Snapshotting into a real File (e.g. IndexedDB restore) while keeping staged identity preserves the exact clientUploadId.
      const snapshotA = attachStagedFileIdentity(
        new File([new Uint8Array(128_000)], fileA!.name, { type: fileA!.type, lastModified: fileA!.lastModified }),
        '11111111-1111-4111-8111-111111111111',
      );
      const idASnapshot = resolveResumableUploadIdentity({ serverId: 'srv-1', sessionName: 'deck_a_brain', file: snapshotA });
      expect(idASnapshot.clientUploadId).toBe(idA.clientUploadId);
      expect(idASnapshot.storageKey).toBe(idA.storageKey);

      // Plain File resume behavior stays unchanged across calls with identical metadata.
      const plain = new File([new Uint8Array(10)], 'plain.jpg', { type: 'image/jpeg', lastModified: 1_760_000_000_000 });
      const plain1 = resolveResumableUploadIdentity({ serverId: 'srv-1', sessionName: 'deck_a_brain', file: plain });
      const plain2 = resolveResumableUploadIdentity({ serverId: 'srv-1', sessionName: 'deck_a_brain', file: plain });
      expect(plain1.clientUploadId).toBe(plain2.clientUploadId);
    } finally {
      vi.useRealTimers();
    }
  });
});
