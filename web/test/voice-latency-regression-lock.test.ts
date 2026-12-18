import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (file: string) => readFileSync(new URL('../../' + file, import.meta.url), 'utf8');
const plugin = 'web/plugins/streaming-speech';
const ios = read(plugin + '/ios/Sources/StreamingSpeechPlugin/StreamingSpeechPlugin.swift');
const android = read(plugin + '/android/src/main/java/com/imcodes/speech/StreamingSpeechPlugin.java');

describe('native voice latency and CI regression locks', () => {
  it('advertises native no-prompt methods and requires permission before preempting capture', () => {
    for (const method of ['startWithoutPrompt', 'startRawPcmCaptureWithoutPrompt']) {
      expect(ios).toContain('CAPPluginMethod(name: "' + method + '"');
      expect(android).toMatch(new RegExp('@PluginMethod\\s+public void ' + method + '\\(PluginCall call\\)'));
    }
    expect(ios).toMatch(/func startWithoutPrompt[^\n]*\{\s*startSpeech\(call, requireGrantedPermission: true\)/);
    expect(ios).toMatch(/func startRawPcmCaptureWithoutPrompt[^\n]*\{\s*startRawPcmCapture\(call, allowPrompt: false\)/);
    expect(ios).toMatch(/if requireGrantedPermission && AVAudioSession\.sharedInstance\(\)\.recordPermission != \.granted \{\s*call\.reject\("Microphone permission denied"\); return/);
    expect(ios).toMatch(/if !allowPrompt && AVAudioSession\.sharedInstance\(\)\.recordPermission != \.granted \{\s*call\.reject\("Microphone permission denied"\); return/);
    expect(ios).toMatch(/if allowPrompt && permission == \.undetermined \{\s*self\.requestRecordPermission/);

    expect(android).toMatch(/void startWithoutPrompt\(PluginCall call\)\s*\{\s*start\(call, false\)/);
    expect(android).toMatch(/void startRawPcmCaptureWithoutPrompt\(PluginCall call\)\s*\{\s*startRawPcmCapture\(call, false\)/);
    expect(android).toMatch(/if \(!allowPrompt && !granted\)\s*\{\s*reject\.run\(\);\s*return;/);
    for (const [method, ownedStart] of [['start', 'beginSpeech'], ['startRawPcmCapture', 'beginRawPcm']]) {
      const start = android.indexOf('private void ' + method + '(PluginCall call, boolean allowPrompt)');
      const end = android.indexOf('@PermissionCallback', start);
      const body = android.slice(start, end);
      expect(start).toBeGreaterThan(-1);
      expect(body).toMatch(/getPermissionState\("speechRecognition"\) == PermissionState\.GRANTED/);
      expect(body).toContain('dispatchCaptureStart(');
      expect(body).toMatch(new RegExp('dispatchCaptureStart\\(\\s*allowPrompt,\\s*granted,\\s*\\(\\) -> ownership\\.' + ownedStart));
    }
  });

  it('keeps the warm audio path and the quiet/short onset path intact', () => {
    expect(ios).toMatch(/if self\.audioSessionActive \{\s*self\.coordinator\.preserveFirstSamples\(owner: owner\)\s*\} else \{\s*try session\.setActive\(true\)/);
    expect(ios).toMatch(/func preserveFirstSamples\(owner: UInt64\)[\s\S]*?if inboxOwner == owner \{\s*inbox\.preserveFirstSamples\(\)/);
    expect(ios).toMatch(/mutating func preserveFirstSamples\(\) \{\s*warmupRemaining = 0/);
    expect(ios).toMatch(/static let onsetClearSilenceSamples = sampleRate \/ 5\b/);
    expect(ios).toMatch(/static let shortOnsetMinVoicedSamples = sampleRate \* 75 \/ 1000\b/);
    const finish = ios.slice(ios.indexOf('mutating func finish('), ios.indexOf('private mutating func splitAtLowestEnergy'));
    expect(finish).toMatch(/pendingOnsetActiveSamples >= Self\.shortOnsetMinVoicedSamples/);
    expect(finish).toContain('pendingOnsetSamples.dropLast(pendingOnsetSilenceSamples)');
    expect(finish).toContain('decodedSampleCount: samples.count');
  });

  it('runs Android native unit tests before release assembly with a bounded, fail-closed retry', () => {
    const workflow = read('.github/workflows/ci.yml');
    const androidJob = workflow.slice(workflow.indexOf('  android-release:'));
    const sync = androidJob.indexOf('npx cap sync android');
    const unit = androidJob.indexOf('./gradlew :imcodes-streaming-speech:testDebugUnitTest');
    const assembly = androidJob.indexOf('./gradlew assembleWithFcmRelease');
    expect(sync).toBeGreaterThanOrEqual(0);
    expect(unit).toBeGreaterThan(sync);
    expect(assembly).toBeGreaterThan(unit);
    expect(androidJob).toMatch(/set -euo pipefail[\s\S]*?scripts\/ci-retry\.sh [1-3] \d+ \.\/gradlew :imcodes-streaming-speech:testDebugUnitTest --no-daemon --stacktrace\s*\n/);
  });

  it('runs the Swift package XCTest target on a dynamically discovered simulator and requires actual passing tests', () => {
    const workflow = read('.github/workflows/mobile-speech.yml');
    const run = workflow.slice(workflow.indexOf('- name: Run StreamingSpeechPluginTests'), workflow.indexOf('- name: Verify iOS app bundle'));
    expect(workflow).toContain(
      `runs-on: \${{ (github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name != github.repository) && 'macos-15' || fromJSON('["self-hosted","macOS","ARM64"]') }}`,
    );
    expect(run).toContain('working-directory: web/plugins/streaming-speech');
    expect(run).toContain('set -euo pipefail');
    expect(run).toContain('xcrun simctl list devices available --json');
    expect(run).toContain('xcodebuild -list -json');
    expect(run).toContain('xcodebuild test -scheme "$scheme"');
    expect(run).toContain('-destination "platform=iOS Simulator,id=$simulator_id"');
    expect(run).toContain('-only-testing:StreamingSpeechPluginTests');
    expect(run).toContain('xcresulttool get test-results summary');
    expect(run).toContain('summary["passedTests"] == 0');
    expect(run).toContain('summary["failedTests"]');
    expect(run).toContain('summary["skippedTests"]');
    expect(run).not.toMatch(/\|\|\s*true|continue-on-error:\s*true/);
    expect(read(plugin + '/Package.swift')).toMatch(/\.testTarget\(\s*name: "StreamingSpeechPluginTests"/);
  });
});
