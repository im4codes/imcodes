import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const AUTH_PLUGIN_PATH = join(REPO_ROOT, 'web/ios/App/App/AuthSessionPlugin.swift');
const APP_DELEGATE_PATH = join(REPO_ROOT, 'web/ios/App/App/AppDelegate.swift');

let scratchDir = '';
afterEach(async () => {
  if (scratchDir) {
    await rm(scratchDir, { recursive: true, force: true });
    scratchDir = '';
  }
});

describe('iOS NativePasteControlPlugin contract', () => {
  it('defines @available(iOS 16.0, *) UIPasteControl overlay with scope/tap guards, bounded file-only media loading, and AppDelegate registration', () => {
    const pluginSrc = readFileSync(AUTH_PLUGIN_PATH, 'utf8');
    const appDelegateSrc = readFileSync(APP_DELEGATE_PATH, 'utf8');

    expect(pluginSrc).toContain('@objc(NativePasteControlPlugin)');
    expect(pluginSrc).toContain('public let jsName = "NativePasteControl"');
    expect(pluginSrc).toContain('CAPPluginMethod(name: "isSupported"');
    expect(pluginSrc).toContain('CAPPluginMethod(name: "syncOverlay"');
    expect(pluginSrc).toContain('CAPPluginMethod(name: "hideOverlay"');
    expect(pluginSrc).toContain('@available(iOS 16.0, *)');
    expect(pluginSrc).toContain('UIPasteControl');
    expect(pluginSrc).toContain('config.displayMode = .iconOnly');
    expect(pluginSrc).toContain('override func canPaste(_ itemProviders: [NSItemProvider]) -> Bool');
    expect(pluginSrc).toContain('override func paste(itemProviders: [NSItemProvider])');
    expect(pluginSrc).toContain('notifyListeners("nativePaste"');
    expect(pluginSrc).toContain('public static let maxPasteBytes = 50 * 1024 * 1024');
    expect(pluginSrc).toContain('scopeEpoch');
    expect(pluginSrc).toContain('pasteSeq');
    expect(pluginSrc).toContain('stateVersion');
    expect(pluginSrc).toContain('resolveOverlayState(');
    expect(pluginSrc).toContain('invalidatePendingTaps()');
    expect(pluginSrc).toContain('scanTextAt(');
    expect(pluginSrc).toContain('scanMediaAt(');
    expect(pluginSrc).toContain('CGImageSourceCreateThumbnailAtIndex');
    expect(pluginSrc).toContain('NativePasteBoundedReader.loadBoundedFilePayload(');
    expect(pluginSrc).toContain('UIApplication.willResignActiveNotification');
    expect(pluginSrc).toContain('UIApplication.didEnterBackgroundNotification');
    expect(pluginSrc).toContain('UIApplication.didBecomeActiveNotification');
    expect(pluginSrc).toContain('notifyListeners("overlayStateChanged"');
    expect(pluginSrc).toContain('emitReason: "willResignActive"');
    expect(pluginSrc).toContain('emitReason: "didEnterBackground"');
    expect(pluginSrc).toContain('handleDidBecomeActiveOnMain()');
    expect(pluginSrc).toContain('isAppSuspended');
    expect(pluginSrc).toContain('UIApplication.shared.applicationState != .active');
    expect(pluginSrc).toContain('"suspended": true');
    expect(pluginSrc).toContain('preserveInFlight');
    expect(pluginSrc).toContain('inFlightTapGeneration');
    expect(pluginSrc).toContain('hiddenForResignActive');
    const plainTextStart = pluginSrc.indexOf('private static func preferredPlainTextType(');
    const plainTextEnd = pluginSrc.indexOf('private static func preferredMediaType(');
    expect(plainTextStart).toBeGreaterThan(0);
    expect(plainTextEnd).toBeGreaterThan(plainTextStart);
    const plainTextSlice = pluginSrc.slice(plainTextStart, plainTextEnd);
    expect(plainTextSlice).toContain('UTType.utf8PlainText.identifier');
    expect(plainTextSlice).toContain('UTType.plainText.identifier');
    expect(plainTextSlice).toContain('UTType.text.identifier');
    expect(pluginSrc).toContain('private static let minRenderableSide: CGFloat = 36.0');
    expect(pluginSrc).toContain('clipsToBounds = true');
    expect(pluginSrc).toContain('layer.cornerRadius =');
    expect(pluginSrc).toContain('CGAffineTransform(scaleX: scale, y: scale)');
    expect(pluginSrc).toContain('layoutPasteControl()');
    expect(pluginSrc).toContain('hasSupportedPasteboardContent()');
    const emptyGuardStart = pluginSrc.indexOf('private static func hasSupportedPasteboardContent()');
    const emptyGuardEnd = pluginSrc.indexOf('@objc private func handleEmptyFallbackTap()');
    expect(emptyGuardStart).toBeGreaterThan(0);
    expect(emptyGuardEnd).toBeGreaterThan(emptyGuardStart);
    const emptyGuardSlice = pluginSrc.slice(emptyGuardStart, emptyGuardEnd);
    expect(emptyGuardSlice).toContain('pb.numberOfItems');
    expect(emptyGuardSlice).toContain('pb.contains(pasteboardTypes: supportedTypeIdentifiers)');
    expect(emptyGuardSlice).not.toContain('pb.string');
    expect(emptyGuardSlice).not.toContain('pb.items');
    expect(emptyGuardSlice).not.toContain('pb.image');
    const syncStart = pluginSrc.indexOf('@objc func syncOverlay(');
    const hideStart = pluginSrc.indexOf('@objc func hideOverlay(');
    expect(syncStart).toBeGreaterThan(0);
    expect(hideStart).toBeGreaterThan(syncStart);
    const syncSlice = pluginSrc.slice(syncStart, hideStart);
    const setFrameIdx = syncSlice.indexOf('overlay.frame = frameInHost');
    const updateAppIdx = syncSlice.indexOf('overlay.updateAppearance(');
    expect(setFrameIdx).toBeGreaterThan(0);
    expect(updateAppIdx).toBeGreaterThan(setFrameIdx);

    // Bounded media section must never fall back to unbounded memory/image loaders
    const mediaSectionStart = pluginSrc.indexOf('private static func loadBoundedMediaItem(');
    const mediaSectionEnd = pluginSrc.indexOf('private static func buildFileName(');
    expect(mediaSectionStart).toBeGreaterThan(0);
    expect(mediaSectionEnd).toBeGreaterThan(mediaSectionStart);
    const mediaSlice = pluginSrc.slice(mediaSectionStart, mediaSectionEnd);
    expect(mediaSlice).not.toContain('loadDataRepresentation');
    expect(mediaSlice).not.toContain('UIImage.self');
    expect(mediaSlice).not.toContain('Data(contentsOf:');

    expect(appDelegateSrc).toContain('bridge.registerPluginInstance(NativePasteControlPlugin())');
  });

  it.skipIf(process.platform !== 'darwin')(
    'executes Swift NativePasteBoundedReader enforcing pre-read file size, bounded unknown-size reads, and memory-only rejection',
    async () => {
      const pluginSrc = readFileSync(AUTH_PLUGIN_PATH, 'utf8');
      const sliceStart = pluginSrc.indexOf('// MARK: - NativePasteBoundedReader (Foundation-only)');
      const sliceEnd = pluginSrc.indexOf('// MARK: - NativePasteControlPlugin');
      expect(sliceStart).toBeGreaterThan(0);
      expect(sliceEnd).toBeGreaterThan(sliceStart);
      const boundedReaderSlice = pluginSrc.slice(sliceStart, sliceEnd);

      scratchDir = await mkdtemp(join(tmpdir(), 'imcodes-ios-paste-bounded-'));
      const swiftFile = join(scratchDir, 'BoundedPasteCheck.swift');
      const binFile = join(scratchDir, 'bounded-paste-check');

      await writeFile(
        swiftFile,
        `import Foundation
#if canImport(Darwin)
import Darwin
#endif

${boundedReaderSlice}

func require(_ cond: @autoclosure () -> Bool, _ msg: String) {
    if !cond() {
        FileHandle.standardError.write(Data(("FAIL: " + msg + "\\n").utf8))
        exit(1)
    }
}

final class MockSource: NativePasteMediaSource {
    let url: URL?
    var fileRequested = 0
    init(url: URL?) {
        self.url = url
    }
    func loadPasteFileRepresentation(forTypeIdentifier typeIdentifier: String, completion: @escaping (URL?, Error?) -> Void) {
        fileRequested += 1
        completion(url, nil)
    }
}

func runSyncLoad(
    source: NativePasteMediaSource,
    requiresImageTranscode: Bool = false,
    knownSizeOverride: Int? = nil,
    maxBytes: Int
) -> NativePasteMediaDecision {
    let sem = DispatchSemaphore(value: 0)
    var decision: NativePasteMediaDecision = .failed
    NativePasteBoundedReader.loadBoundedFilePayload(
        from: source,
        typeId: "public.png",
        requiresImageTranscode: requiresImageTranscode,
        knownSizeOverride: knownSizeOverride,
        maxBytes: maxBytes
    ) { result in
        decision = result
        sem.signal()
    }
    sem.wait()
    return decision
}

signal(SIGPIPE, SIG_IGN)
let tmpDir = URL(fileURLWithPath: ${JSON.stringify(scratchDir)})

// 1. Memory-only provider (no file representation available) fails safely without loading data or decoding image.
let memoryOnlySource = MockSource(url: nil)
let memoryOnlyDecision = runSyncLoad(source: memoryOnlySource, requiresImageTranscode: true, maxBytes: 4096)
require(memoryOnlySource.fileRequested == 1, "file representation must be attempted once")
require(memoryOnlyDecision == .failed, "memory-only provider without file representation must fail safely")

// 2. Known oversize file fails before reading any bytes.
let largeKnownUrl = tmpDir.appendingPathComponent("known-large.bin")
let largePayload = Data(repeating: 0x41, count: 8192)
try! largePayload.write(to: largeKnownUrl)
let knownDecision = runSyncLoad(source: MockSource(url: largeKnownUrl), maxBytes: 1024)
require(knownDecision == .oversize, "known oversize regular file must fail with .oversize")

// 3. Unknown file size on a real POSIX FIFO streaming 512 KiB stops reading at maxBytes + 1 (never reads full 512 KiB).
let fifoUrl = tmpDir.appendingPathComponent("unknown-size.fifo")
require(mkfifo(fifoUrl.path, 0o600) == 0, "mkfifo must succeed")
var bytesWrittenToPipe = 0
let writeDone = DispatchSemaphore(value: 0)
DispatchQueue.global().async {
    let fd = open(fifoUrl.path, O_WRONLY)
    if fd >= 0 {
        let chunk = [UInt8](repeating: 0x5A, count: 4096)
        for _ in 0..<128 {
            let n = chunk.withUnsafeBytes { rawPtr in
                write(fd, rawPtr.baseAddress!, rawPtr.count)
            }
            if n <= 0 { break }
            bytesWrittenToPipe += n
        }
        close(fd)
    }
    writeDone.signal()
}
let fifoDecision = runSyncLoad(source: MockSource(url: fifoUrl), maxBytes: 1024)
writeDone.wait()
require(fifoDecision == .oversize, "unknown-size stream exceeding maxBytes must fail with .oversize")
require(bytesWrittenToPipe < 512 * 1024, "bounded reader must stop reading early instead of draining full 512 KiB stream (wrote \\(bytesWrittenToPipe))")

// 4. Unknown-size oversize non-direct image stops before transcodeImageFile is ever reached.
let fifoImageUrl = tmpDir.appendingPathComponent("unknown-size-img.fifo")
require(mkfifo(fifoImageUrl.path, 0o600) == 0, "mkfifo for image must succeed")
let imgWriteDone = DispatchSemaphore(value: 0)
DispatchQueue.global().async {
    let fd = open(fifoImageUrl.path, O_WRONLY)
    if fd >= 0 {
        let chunk = [UInt8](repeating: 0x33, count: 4096)
        for _ in 0..<128 {
            let n = chunk.withUnsafeBytes { rawPtr in
                write(fd, rawPtr.baseAddress!, rawPtr.count)
            }
            if n <= 0 { break }
        }
        close(fd)
    }
    imgWriteDone.signal()
}
let fifoImageDecision = runSyncLoad(source: MockSource(url: fifoImageUrl), requiresImageTranscode: true, maxBytes: 1024)
imgWriteDone.wait()
require(fifoImageDecision == .oversize, "unknown-size oversize image must abort before image decode/transcode")

// 5. Within-budget file returns exact bytes; exact maxBytes succeeds, maxBytes - 1 rejects, empty fails.
let validUrl = tmpDir.appendingPathComponent("valid-small.bin")
let validPayload = Data([1, 2, 3, 4, 5, 6, 7, 8])
try! validPayload.write(to: validUrl)
let validDecision = runSyncLoad(source: MockSource(url: validUrl), maxBytes: 1024)
require(validDecision == .loadedFile(rawByteCount: 8, data: validPayload), "within-budget file must load exact bytes")
let exactDecision = runSyncLoad(source: MockSource(url: validUrl), maxBytes: 8)
require(exactDecision == .loadedFile(rawByteCount: 8, data: validPayload), "exact-budget file must succeed")
let oneOverDecision = runSyncLoad(source: MockSource(url: validUrl), knownSizeOverride: nil, maxBytes: 7)
require(oneOverDecision == .oversize, "one byte over budget must fail with .oversize")
let emptyUrl = tmpDir.appendingPathComponent("empty.bin")
try! Data().write(to: emptyUrl)
let emptyDecision = runSyncLoad(source: MockSource(url: emptyUrl), maxBytes: 1024)
require(emptyDecision == .failed, "empty file must fail cleanly")

print("ALL_BOUNDED_PASTE_CHECKS_OK")
`,
        'utf8',
      );

      await execFileAsync('swiftc', ['-O', swiftFile, '-o', binFile]);
      const { stdout } = await execFileAsync(binFile);
      expect(stdout.trim()).toBe('ALL_BOUNDED_PASTE_CHECKS_OK');
    },
  );
});
