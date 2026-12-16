import { NATIVE_COMPILE_TEST_TIMEOUT_MS, runNative } from './support/native-exec.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readSource } from '../helpers/read-source.js';

const ROOT = resolve(__dirname, '..', '..');

function read(path: string): string {
  return readSource(resolve(ROOT, path));
}

describe('macOS ScreenCaptureKit adapter', () => {
  const header = read('native/macos-remote-desktop/screen_capture_kit_adapter.h');
  const implementation = read('native/macos-remote-desktop/screen_capture_kit_adapter.mm');
  const build = read('native/macos-remote-desktop/BUILD.gn');

  it('keeps Apple SDK and Objective-C types behind a PImpl boundary', async () => {
    expect(header).toContain('class Impl;');
    expect(header).toContain('std::unique_ptr<Impl> impl_');
    expect(header).not.toMatch(/#import|SCStream|SCDisplay|CVPixelBuffer|CMSampleBuffer/);
    expect(implementation).toContain('#import <ScreenCaptureKit/ScreenCaptureKit.h>');
  });

  it('probes Screen Recording permission without requesting or coercing it', async () => {
    expect(implementation).toContain('CGPreflightScreenCaptureAccess()');
    expect(implementation).not.toMatch(/\bCGRequestScreenCaptureAccess\s*\(/);
    expect(implementation).not.toMatch(/loginwindow|AuthorizationExecuteWithPrivileges/);
    expect(implementation).toContain('SCStreamOutputTypeAudio');
    expect(implementation).toContain('capturesAudio');
    expect(implementation).toContain('@available(macOS 13.0, *)');
    expect(implementation).toContain('#if defined(__MAC_13_0)');
    expect(implementation).toContain('PushCoreAudioPcmToLoopbackBufferIfAllowed');
    expect(implementation).toContain('PushFloat32InterleavedGuarded');
    expect(implementation).toContain('kAudioControlQueueKey');
    expect(implementation).toContain('audio_control_queue');
    expect(implementation).toContain('audio_gate');
    expect(implementation).not.toContain('dispatch_semaphore_wait(semaphore, Deadline(2\'000))');
  });

  it('restricts system audio buffer and transport toggles to Aqua sessions', () => {
    const worker = read('native/macos-remote-desktop/macos_remote_desktop_worker_main.mm');
    const loginWindowCapture = read('native/macos-remote-desktop/macos_login_window_capture.cc');
    expect(loginWindowCapture).toContain('profile.system_audio = true;');
    expect(worker).toContain('session_profile.system_audio');
    expect(worker).toContain('allow_audio ? backend_view->AudioBuffer() : nullptr');
  });

  it('uses bounded enumeration, queue and teardown contracts', async () => {
    expect(header).toContain("enumeration_timeout_ms = 3'000");
    expect(header).toContain("first_frame_timeout_ms = 3'000");
    expect(header).toContain('WaitForFirstFrame');
    expect(header).toContain('max_pending_frames = 2');
    expect(implementation).toContain('dropped_backpressure_frames');
    expect(implementation).toContain('ignored_late_frames');
    expect(implementation).toContain('CVPixelBufferRetain');
    expect(implementation).toContain('CVPixelBufferRelease');
    expect(implementation).toContain('CVPixelBufferGetBytesPerRow');
    expect(implementation).toContain('PixelFormat::kBgra8888');
    expect(implementation).toContain('CMSampleBufferGetPresentationTimeStamp');
    expect(implementation).toContain('SCStreamFrameInfoStatus');
    expect(implementation).toContain('start_requested_ = true');
    expect(implementation).toContain('if (!start_requested_)');
    expect(implementation).toContain('ScreenCaptureKit first frame timed out');
    expect(implementation).toContain('kNativeHandleTagCoreVideoPixelBuffer');
    expect(implementation).toContain('AcquireNativeHandle');
    expect(implementation).toContain('stream_configuration.queueDepth');
    expect(header).toContain('bool show_cursor = false;');
    expect(implementation).toContain('constexpr bool kEmbedRemoteCursorInVideo = false;');
    expect(implementation).toContain('.show_cursor = kEmbedRemoteCursorInVideo');
    expect(implementation).toContain('show_cursor = kEmbedRemoteCursorInVideo;');
    expect(implementation).toContain('stream_configuration.showsCursor = configuration.show_cursor;');
    const loginWindowCapture = read('native/macos-remote-desktop/macos_login_window_capture.cc');
    expect(loginWindowCapture).toContain('configuration.show_cursor = false;');
    const cgDisplayStream = read('native/macos-remote-desktop/cg_display_stream_backend.mm');
    expect(cgDisplayStream).toContain('kCGDisplayStreamShowCursor');
    expect(cgDisplayStream).toContain('config.show_cursor ? kCFBooleanTrue : kCFBooleanFalse');
  });

  it('links the production adapter against only the required Apple capture frameworks', async () => {
    expect(build).toContain('source_set("screen_capture_kit_adapter")');
    for (const framework of [
      'CoreGraphics.framework',
      'CoreMedia.framework',
      'CoreVideo.framework',
      'Foundation.framework',
      'ScreenCaptureKit.framework',
    ]) {
      expect(build).toContain(`"${framework}"`);
    }
    expect(build).toContain('"-fobjc-arc"');
    expect(build).toContain('"-Werror=unguarded-availability-new"');
  });

  it('compiles, links and runs the injected native topology/backpressure fake', async () => {
    if (process.platform !== 'darwin') return;

    const directory = mkdtempSync(resolve(tmpdir(), 'imcodes-macos-capture-test-'));
    const executable = resolve(directory, 'capture-test');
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
        resolve(ROOT, 'test/spec/macos-remote-desktop-capture-test.mm'),
        resolve(ROOT, 'native/macos-remote-desktop/screen_capture_kit_adapter.mm'),
        // ScreenCaptureKitLimits::IsValid lives here now so the LoginWindow
        // capture supervisor can share the same bounds without ScreenCaptureKit.
        resolve(ROOT, 'native/macos-remote-desktop/screen_capture_kit_limits.cc'),
        resolve(ROOT, 'native/remote-desktop-common/value_types.cc'),
        '-framework', 'CoreGraphics',
        '-framework', 'CoreMedia',
        '-framework', 'CoreVideo',
        '-framework', 'Foundation',
        '-framework', 'ScreenCaptureKit',
        '-o', executable,
      ], { encoding: 'utf8' });
      expect(compile.status, `${compile.stdout}\n${compile.stderr}`).toBe(0);

      const run = await runNative(executable, [], { encoding: 'utf8' });
      expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, NATIVE_COMPILE_TEST_TIMEOUT_MS);

  it('compiles the production ScreenCaptureKit adapter for both release architectures without RTTI', async () => {
    if (process.platform !== 'darwin') return;

    const directory = mkdtempSync(resolve(tmpdir(), 'imcodes-macos-capture-arch-'));
    try {
      for (const architecture of ['arm64', 'x86_64'] as const) {
        const output = resolve(directory, `${architecture}.o`);
        const compile = await runNative('xcrun', [
          'clang++',
          '-std=c++20',
          '-fobjc-arc',
          '-fblocks',
          '-fno-rtti',
          '-Wall',
          '-Wextra',
          '-Werror',
          '-Wunguarded-availability-new',
          '-mmacosx-version-min=12.3',
          '-arch', architecture,
          '-I', resolve(ROOT, 'native/macos-remote-desktop'),
          '-I', resolve(ROOT, 'native/remote-desktop-common'),
          '-c', resolve(ROOT, 'native/macos-remote-desktop/screen_capture_kit_adapter.mm'),
          '-o', output,
        ], { cwd: dirname(output) });
        expect(compile.status, `${architecture}\n${compile.stdout}\n${compile.stderr}`).toBe(0);
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, NATIVE_COMPILE_TEST_TIMEOUT_MS);
});
