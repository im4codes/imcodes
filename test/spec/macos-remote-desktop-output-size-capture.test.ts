import { NATIVE_COMPILE_TEST_TIMEOUT_MS, runNative } from './support/native-exec.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readSource } from '../helpers/read-source.js';

const ROOT = resolve(__dirname, '..', '..');

function read(path: string): string {
  return readSource(resolve(ROOT, path));
}

describe('macOS output-size capture (CGDisplayStream scales in WindowServer)', () => {
  const common = read('native/remote-desktop-common/platform_interfaces.h');
  const header = read('native/macos-remote-desktop/screen_capture_kit_adapter.h');
  const adapter = read('native/macos-remote-desktop/screen_capture_kit_adapter.mm');
  const cg = read('native/macos-remote-desktop/cg_display_stream_backend.mm');
  const session = read('native/macos-remote-desktop/macos_remote_desktop_session.mm');

  it('defaults every capture to "native size only", so Windows, Linux and ScreenCaptureKit are unchanged', () => {
    const base = common.slice(common.indexOf('class CaptureAdapter'), common.indexOf('struct EncoderConfiguration'));
    expect(base).toMatch(/virtual bool SupportsOutputSize\(\) const noexcept \{\s*return false;/);
    expect(base).toMatch(/virtual bool SetOutputSize\(PixelSize size\) \{[\s\S]{0,40}return false;/);
    expect(base).toMatch(/virtual std::optional<PixelSize> OutputSize\(\) const noexcept \{\s*return std::nullopt;/);
    // The backend seam has the same default.
    expect(header).toMatch(/virtual bool SupportsOutputSize\(\) const noexcept \{\s*return false;/);
  });

  it('only the CGDisplayStream backend opts in; the ScreenCaptureKit backend does not', () => {
    expect(cg).toMatch(/bool SupportsOutputSize\(\) const noexcept override \{ return true; \}/);
    const sck = adapter.slice(adapter.indexOf('class AppleScreenCaptureKitBackend'), adapter.indexOf('struct DeliveryState'));
    expect(sck.length).toBeGreaterThan(500);
    expect(sck).not.toContain('SupportsOutputSize');
  });

  it('switches make-before-break: the new stream delivers a frame before the old one stops', () => {
    const retarget = adapter.slice(adapter.indexOf('void Retarget('));
    const start = retarget.indexOf('fresh->Start(');
    const firstFrame = retarget.indexOf('fresh->WaitForFirstFrame(');
    const oldStop = retarget.indexOf('previous->Stop(');
    expect(start).toBeGreaterThan(0);
    expect(firstFrame).toBeGreaterThan(start);
    expect(oldStop).toBeGreaterThan(firstFrame);
    // A failed switch keeps the running stream.
    expect(retarget).toMatch(/if \(fresh\) fresh->Stop\([^)]*\);[\s\S]{0,200}if \(generation == run_generation[\s\S]{0,160}\{\s*requested_size = current_size;\s*requested_frame_rate = current_frame_rate;\s*\}\s*return;/);
  });

  it('warms the new stream up without holding the stream mutex, so Stop()/Start() never wait for it', () => {
    const retarget = adapter.slice(adapter.indexOf('void Retarget('), adapter.indexOf('const common::WorkerGeneration worker_generation;'));
    const warm = retarget.indexOf('fresh->WaitForFirstFrame(');
    const lock = retarget.indexOf('std::lock_guard stream_lock(stream_mutex);');
    expect(warm).toBeGreaterThan(0);
    expect(lock).toBeGreaterThan(warm);
    // Only the swap runs under the lock, and it re-checks the capture is still the one it was started for.
    expect(retarget).toMatch(/still_running = running && generation == run_generation;/);
    // A stream that lost the race is stopped outside the lock.
    expect(retarget.slice(retarget.indexOf('// Whichever stream lost'))).toContain('fresh->Stop(');
  });

  it('keeps a size requested before the capture runs and applies it when Start() finishes', () => {
    expect(adapter).toMatch(/if \(!running\) \{[\s\S]{0,260}pending_request = size;\s*return false;/);
    expect(adapter).toContain('early = pending_request;');
    expect(adapter).toContain('if (early.has_value()) (void)SetOutputSize(*early);');
    // Start() must not forget it; only Stop() does.
    expect(adapter).toContain('StopLocked(/*forget_pending_request=*/false);');
    expect(adapter).toContain('StopLocked(/*forget_pending_request=*/true);');
  });

  it('a stream only delivers or fails under the delivery mutex for the active stream token and un-terminated candidate', () => {
    expect(adapter).toContain('FrameSinkFor(generation, stream_token),');
    expect(adapter).toContain('ErrorSinkFor(generation, stream_token), &create_error');
    expect(adapter).toContain('FrameSinkFor(generation, fresh_token),');
    expect(adapter).toContain('ErrorSinkFor(generation, fresh_token), &create_error');

    const deliverySection = adapter.slice(
      adapter.indexOf('struct DeliveryState'),
      adapter.indexOf('class ScreenCaptureKitAdapter::Impl'),
    );
    const deliverFn = deliverySection.slice(deliverySection.indexOf('void Deliver('));
    const errorFn = deliverySection.slice(deliverySection.indexOf('void HandleStreamError('));
    expect(deliverFn).toContain('std::lock_guard lock(mutex);');
    expect(deliverFn).toContain('active_generation != generation');
    expect(deliverFn).toContain('active_stream_token != stream_token');
    expect(errorFn).toContain('std::lock_guard lock(mutex);');
    expect(errorFn).toContain('candidate_generation == generation &&');
    expect(errorFn).toContain('candidate_stream_token == stream_token');
    expect(errorFn).toContain('candidate_terminal_failed = true;');
    expect(errorFn).toContain('active_generation != generation');
    expect(errorFn).toContain('active_stream_token != stream_token');

    const waitFn = adapter.slice(
      adapter.indexOf('bool WaitForFirstFrame('),
      adapter.indexOf('bool SupportsAudio('),
    );
    expect(waitFn.indexOf('state_->terminal_error_seen.load(std::memory_order_acquire)')).toBeLessThan(
      waitFn.indexOf('if (!state_->first_frame_seen.load(std::memory_order_acquire))'),
    );
    expect(waitFn).toContain('state_->terminal_error_seen.load(std::memory_order_acquire) ||');

    const retarget = adapter.slice(
      adapter.indexOf('void Retarget('),
      adapter.indexOf('const common::WorkerGeneration worker_generation;'),
    );
    const beginCandidate = retarget.indexOf('delivery->BeginCandidate(generation, fresh_token);');
    const tryCommit = retarget.indexOf('delivery->TryCommitRetargetCandidate(generation, fresh_token);');
    const previousStop = retarget.indexOf('previous->Stop(');
    expect(beginCandidate).toBeGreaterThan(0);
    expect(tryCommit).toBeGreaterThan(beginCandidate);
    expect(previousStop).toBeGreaterThan(tryCommit);

    const stopLocked = adapter.slice(adapter.indexOf('void StopLocked('));
    const stopAccepting = stopLocked.indexOf('delivery->StopAccepting();');
    const clearAudio = stopLocked.indexOf('stop_audio_buf->Clear();');
    const cancelWaiters = stopLocked.indexOf('for (auto& cb : cancel_waiters)');
    const stopStream = stopLocked.indexOf('stream->Stop(');
    expect(stopAccepting).toBeGreaterThan(0);
    expect(clearAudio).toBeGreaterThan(stopAccepting);
    expect(cancelWaiters).toBeGreaterThan(clearAudio);
    expect(stopStream).toBeGreaterThan(cancelWaiters);
  });

  it('disarms SCStream handlers and atomic stop gate before stopCaptureWithCompletionHandler without capturing this', () => {
    const streamSection = adapter.slice(
      adapter.indexOf('struct AppleScreenCaptureKitStreamState'),
      adapter.indexOf('class AppleScreenCaptureKitBackend'),
    );
    expect(streamSection).toContain('void MarkStoppedAndClearSinks() noexcept');
    expect(streamSection).toContain('if (state->stopped.load(std::memory_order_acquire))');
    expect(streamSection).not.toContain('[this]');
    expect(streamSection).not.toContain('first_frame_seen_');
    expect(streamSection).not.toContain('terminal_error_seen_');
    const stopMethod = streamSection.slice(streamSection.indexOf('void Stop(std::uint32_t timeout_ms)'));
    const markStopped = stopMethod.indexOf('state_->MarkStoppedAndClearSinks();');
    const clearErrorHandler = stopMethod.indexOf('output_.errorHandler = nil;');
    const scStop = stopMethod.indexOf('[stream_ stopCaptureWithCompletionHandler:');
    expect(markStopped).toBeGreaterThan(0);
    expect(clearErrorHandler).toBeGreaterThan(markStopped);
    expect(scStop).toBeGreaterThan(clearErrorHandler);
    expect(adapter).not.toMatch(/\btry\s*\{|\bcatch\s*\(|\bthrow\b/);
  });

  it('never blocks the caller of SetOutputSize and never upscales', () => {
    const setSize = adapter.slice(adapter.indexOf('bool SetOutputSize('), adapter.indexOf('std::optional<common::PixelSize> OutputSize() const noexcept {'));
    expect(setSize).toContain('dispatch_async(retarget_queue');
    expect(setSize).toContain('std::min(size.width, native_size.width)');
    expect(setSize).toContain('std::min(size.height, native_size.height)');
    // The per-frame read is lock-free.
    expect(adapter).toMatch(/std::atomic<std::uint64_t> output_size\{0\}/);
    expect(adapter).toContain('output_size.load(std::memory_order_acquire)');
  });

  it('the session expects the capture\'s current output size and falls back to the display size', () => {
    expect(session).toContain('dependencies_.adapters.capture.OutputSize()');
    expect(session).toMatch(/capture_size\.has_value\(\)\s*\?\s*\*capture_size/);
    expect(session).toContain('display->encoded_pixels');
  });

  it('retargets the capture to the encoder size only when the capture supports it', () => {
    const retargetCapture = session.slice(
      session.indexOf('void RetargetCaptureToEncoder()'),
      session.indexOf('ScreenCaptureKitAdapter capture_;'),
    );
    expect(retargetCapture).toMatch(/capture_\.SetFrameRate\(configuration->frame_rate\);/);
    expect(retargetCapture).toMatch(/if \(capture_\.SupportsOutputSize\(\)\) \{\s*(?:\(void\))?capture_\.SetOutputSize\(configuration->encoded_pixels\);\s*\}/);
  });

  it('copies a captured surface without zero-filling it first', () => {
    expect(cg).toContain('std::unique_ptr<std::byte[]> bytes(new std::byte[byte_count]);');
    expect(cg).not.toMatch(/std::vector<std::byte> bytes\(row_bytes \* height\)/);
  });

  it('isolates CGDisplayStream callback lifetime from CgDisplayStreamHandle without raw this capture', () => {
    expect(cg).toContain('struct CgDisplayStreamCallbackState');
    expect(cg).toContain('struct PendingDecrementGuard');
    expect(cg).toContain('static void RunNoThrow(');
    expect(cg).toContain('std::shared_ptr<CgDisplayStreamCallbackState> state = state_;');
    expect(cg).toContain('dispatch_queue_set_specific(queue_, &kCgDisplayStreamQueueKey');
    expect(cg).toContain('dispatch_get_specific(&kCgDisplayStreamQueueKey)');
    expect(cg).toContain('state->HandleFrame(status, surface);');
    expect(cg).toContain('state->RepeatLastFrame();');
    expect(cg).not.toContain('^{ RepeatLastFrame(); }');
    expect(cg).not.toMatch(/CGDisplayStreamCreateWithDispatchQueue\([\s\S]*?[^>]HandleFrame\(/);
    const deliverFrame = cg.slice(
      cg.indexOf('void DeliverFrame('),
      cg.indexOf('void Fail('),
    );
    const failFn = cg.slice(
      cg.indexOf('void Fail('),
      cg.indexOf('std::uint32_t max_pending_ = '),
    );
    expect(deliverFrame).toContain('RunNoThrow([');
    expect(deliverFrame).toContain('PendingDecrementGuard guard{pending_};');
    expect(failFn).toContain('RunNoThrow([');
  });

  it('compiles, links and runs the injected-backend switching fake (darwin only)', async () => {
    if (process.platform !== 'darwin') return;
    const directory = mkdtempSync(resolve(tmpdir(), 'imcodes-macos-output-size-test-'));
    const executable = resolve(directory, 'output-size-test');
    try {
      const compile = await runNative('xcrun', [
        'clang++',
        '-std=c++20',
        '-fobjc-arc',
        '-fblocks',
        '-Wall',
        '-Wextra',
        '-Werror',
        '-Wunguarded-availability-new',
        '-fsanitize=address,undefined',
        '-fno-omit-frame-pointer',
        '-mmacosx-version-min=12.3',
        '-I', resolve(ROOT, 'native/macos-remote-desktop'),
        '-I', resolve(ROOT, 'native/remote-desktop-common'),
        resolve(ROOT, 'test/spec/macos-remote-desktop-output-size-capture-test.mm'),
        resolve(ROOT, 'native/macos-remote-desktop/cg_display_stream_backend.mm'),
        resolve(ROOT, 'native/macos-remote-desktop/screen_capture_kit_adapter.mm'),
        resolve(ROOT, 'native/macos-remote-desktop/screen_capture_kit_limits.cc'),
        resolve(ROOT, 'native/remote-desktop-common/value_types.cc'),
        '-framework', 'CoreGraphics',
        '-framework', 'CoreMedia',
        '-framework', 'CoreVideo',
        '-framework', 'Foundation',
        '-framework', 'IOSurface',
        '-framework', 'ScreenCaptureKit',
        '-o', executable,
      ], { encoding: 'utf8' });
      expect(compile.status, `${compile.stdout}\n${compile.stderr}`).toBe(0);
      const run = await runNative(executable, [], { encoding: 'utf8' });
      expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
      expect(run.stdout).toContain('macos output-size capture counterfactuals passed');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, NATIVE_COMPILE_TEST_TIMEOUT_MS);

  it('compiles cg_display_stream_backend.mm and its test under -fobjc-exceptions -fno-cxx-exceptions (darwin only)', async () => {
    if (process.platform !== 'darwin') return;
    const sources = [
      resolve(ROOT, 'native/macos-remote-desktop/cg_display_stream_backend.mm'),
      resolve(ROOT, 'native/macos-remote-desktop/screen_capture_kit_adapter.mm'),
      resolve(ROOT, 'test/spec/macos-remote-desktop-output-size-capture-test.mm'),
    ];
    for (const source of sources) {
      const compile = await runNative('xcrun', [
        'clang++',
        '-fsyntax-only',
        '-std=c++20',
        '-fobjc-arc',
        '-fblocks',
        '-fobjc-exceptions',
        '-fno-cxx-exceptions',
        '-Wall',
        '-Wextra',
        '-Werror',
        '-Wunguarded-availability-new',
        '-mmacosx-version-min=12.3',
        '-I', resolve(ROOT, 'native/macos-remote-desktop'),
        '-I', resolve(ROOT, 'native/remote-desktop-common'),
        source,
      ], { encoding: 'utf8' });
      expect(compile.status, `${source}\n${compile.stdout}\n${compile.stderr}`).toBe(0);
    }
  }, NATIVE_COMPILE_TEST_TIMEOUT_MS);
});
