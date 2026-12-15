import { NATIVE_COMPILE_TEST_TIMEOUT_MS, runNative } from './support/native-exec.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { cpus, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readSource } from '../helpers/read-source.js';

const ROOT = resolve(import.meta.dirname, '../..');
const NATIVE = resolve(ROOT, 'native/macos-remote-desktop');
const COMMON = resolve(ROOT, 'native/remote-desktop-common');

function read(relative: string): string {
  return readSource(resolve(ROOT, relative));
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

describe('macOS SessionCore composition', () => {
  it('owns a concrete adapter composition without inventing transport', async () => {
    const header = read(
      'native/macos-remote-desktop/macos_remote_desktop_session.h',
    );
    const source = read(
      'native/macos-remote-desktop/macos_remote_desktop_session.mm',
    );
    for (const seam of [
      'common::SessionCore core_',
      'common::TransportSessionCore transport_core_',
      'ScreenCaptureKitAdapter capture_',
      'VideoToolboxH264Encoder encoder_',
      'CGEventInputAdapter input_',
      'NSPasteboardClipboardAdapter clipboard_',
      'MacosLocalDisclosureAdapter local_disclosure_',
      'common::DisclosureAdapter& disclosure_',
      'MacosSessionMonitor monitor_',
      'MacosPermissionReadiness permissions_',
      'H264SenderBridge bridge_',
    ]) {
      expect(source).toContain(seam);
    }
    expect(header).toContain('CreateWithPinnedLibwebrtcSender');
    expect(header).toContain('CreatePinnedLibwebrtcH264Sender()');
    expect(header).toContain('common::TransportSessionAdapter* transport');
    expect(header).toContain('common::DisclosureAdapter* disclosure');
    expect(header).toContain('MacosDisclosureBeginGeneration begin_disclosure');
    expect(header).toContain('RenewRouteAuthority');
    expect(header).toContain('RecordRouteActivity');
    expect(header).toContain('TickTransport');
    expect(`${header}\n${source}`).not.toMatch(
      /CreatePeerConnection|RTCPeerConnection|RtpPacket|UdpSocket|TurnClient/,
    );

    // Media callbacks execute on ScreenCaptureKit / CGDisplayStream / VideoToolbox
    // compressionQueue; synchronous TerminateLocked there self-deadlocks Stop().
    const onCapturedFrame = source.slice(
      source.indexOf('void OnCapturedFrame('),
      source.indexOf('void OnAccessUnit('),
    );
    const onAccessUnit = source.slice(
      source.indexOf('void OnAccessUnit('),
      source.indexOf('void DispatchLifecycleEvent('),
    );
    expect(onCapturedFrame).not.toContain('TerminateLocked(');
    expect(onAccessUnit).not.toContain('TerminateLocked(');
    expect(onCapturedFrame).toContain('ScheduleTerminateFromCallbackLocked(');
    expect(onAccessUnit).toContain('ScheduleTerminateFromCallbackLocked(');
    expect(onCapturedFrame).toContain('if (frame.capture_time_us <= last_captured_timestamp_us_)');
    expect(onAccessUnit).toContain('force_next_keyframe_ = true');
    const encodeHelper = source.slice(
      source.indexOf('bool EncodeFrameLocked('),
      source.indexOf('void ForceImmediateKeyframeLocked('),
    );
    expect(encodeHelper).toContain('force_next_keyframe_ = false;');
    expect(encodeHelper.indexOf('force_next_keyframe_ = false;')).toBeLessThan(
      encodeHelper.indexOf('dependencies_.adapters.encoder.Encode('),
    );
    expect(encodeHelper).toContain('if (request_keyframe) {\n      force_next_keyframe_ = true;');

    const build = read('native/macos-remote-desktop/BUILD.gn');
    const targetStart = build.indexOf('source_set("macos_remote_desktop_session")');
    expect(targetStart).toBeGreaterThanOrEqual(0);
    const target = build.slice(targetStart);
    for (const dependency of [
      ':cg_event_input_adapter',
      ':macos_local_disclosure',
      ':macos_permission_readiness',
      ':macos_session_monitor',
      ':ns_pasteboard_clipboard_adapter',
      ':pinned_libwebrtc_h264_sender_bridge',
      ':screen_capture_kit_adapter',
      ':video_toolbox_h264_encoder',
      ':macos_login_window_capture',
      '../remote-desktop-common:remote_desktop_common',
    ]) {
      expect(target).toContain(`"${dependency}"`);
    }
  });

  it.skipIf(process.platform !== 'darwin')(
    'compiles and runs the fake-seam lifecycle matrix on the native Mac',
    async () => {
      const directory = mkdtempSync(join(tmpdir(), 'imcodes-macos-session-'));
      const executable = join(directory, 'macos-session-test');
      try {
        const sources = [
          'test/spec/macos-remote-desktop-session-test.mm',
          'native/macos-remote-desktop/macos_remote_desktop_session.mm',
          'native/macos-remote-desktop/screen_capture_kit_adapter.mm',
          'native/macos-remote-desktop/screen_capture_kit_limits.cc',
          'native/macos-remote-desktop/macos_virtual_display_adapter.cc',
          'native/macos-remote-desktop/apple_virtual_display_backend.mm',
          'native/macos-remote-desktop/video_toolbox_h264_encoder.mm',
          'native/macos-remote-desktop/codec_encoder_adapters.cc',
          'native/macos-remote-desktop/h264_sender_bridge.cc',
          'native/macos-remote-desktop/cg_event_input_adapter.mm',
          'native/macos-remote-desktop/ns_pasteboard_clipboard_adapter.mm',
          'native/macos-remote-desktop/macos_local_disclosure.mm',
          'native/macos-remote-desktop/macos_session_monitor.mm',
          'native/macos-remote-desktop/macos_permission_readiness.mm',
          // The session derives its capability profile from the authenticated
          // session type rather than from an Aqua probe.
          'native/macos-remote-desktop/macos_login_window_capture.cc',
          'native/remote-desktop-common/session_core.cc',
          'native/remote-desktop-common/transport_session_core.cc',
          'native/remote-desktop-common/input_ledger.cc',
          'native/remote-desktop-common/value_types.cc',
          'native/remote-desktop-common/quality_ladder.cc',
        ].map((path) => resolve(ROOT, path));
        const objects = sources.map((_, index) => join(directory, `${index}.o`));
        const compileArgs = [
          '-std=c++20',
          '-fblocks',
          '-Wall',
          '-Wextra',
          '-Werror',
          '-Werror=unguarded-availability-new',
          '-fsanitize=address,undefined',
          '-fno-omit-frame-pointer',
          '-mmacosx-version-min=12.3',
          '-I', NATIVE,
          '-I', COMMON,
        ];
        const concurrency = Math.max(2, Math.min(4, cpus().length));
        await runWithConcurrency(sources, concurrency, async (src, index) => {
          const obj = objects[index];
          const isObjC = src.endsWith('.mm');
          const compile = await runNative('xcrun', [
            'clang++',
            ...compileArgs,
            ...(isObjC ? ['-fobjc-arc'] : []),
            '-c',
            src,
            '-o',
            obj,
          ], { cwd: ROOT });
          expect(compile.status, `Failed compiling ${src}:\n${compile.stdout}\n${compile.stderr}`).toBe(0);
        });

        const link = await runNative('xcrun', [
          'clang++',
          '-fsanitize=address,undefined',
          '-fno-omit-frame-pointer',
          '-mmacosx-version-min=12.3',
          ...objects,
          '-framework', 'AppKit',
          '-framework', 'ApplicationServices',
          '-framework', 'CoreGraphics',
          '-framework', 'CoreMedia',
          '-framework', 'CoreVideo',
          '-framework', 'Foundation',
          '-framework', 'ScreenCaptureKit',
          '-framework', 'VideoToolbox',
          '-o', executable,
        ], { cwd: ROOT });
        expect(link.status, `Link failed:\n${link.stdout}\n${link.stderr}`).toBe(0);

        const run = await runNative(executable, [], {
          cwd: ROOT,
        });
        expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
        expect(run.stdout).toBe('');
        // The only stderr allowed is the session's own one-line diagnostics for
        // dropped or refused frames, which the transient-failure case provokes.
        const unexpected = run.stderr.split('\n').filter((line) => line !== ''
          && !/^macos_remote_desktop_session_(frame_dropped|encode_refused|submit_refused)\b/.test(line));
        expect(unexpected).toEqual([]);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
    // ~19s alone. The session's compile closure grew with the login-window
    // capture supervisor, and under full-suite parallelism several native
    // compiles contend for the same cores, so 30s was overrun by scheduling
    // rather than by the work itself.
    NATIVE_COMPILE_TEST_TIMEOUT_MS,
  );
});
