import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const APP_DELEGATE_PATH = join(REPO_ROOT, 'web/ios/App/App/AppDelegate.swift');

function extractSwiftBlock(source: string, headerPattern: RegExp): string {
  const match = headerPattern.exec(source);
  if (!match || match.index === undefined) {
    throw new Error(`Could not locate Swift declaration matching ${headerPattern}`);
  }
  const start = match.index;
  const openBrace = source.indexOf('{', start);
  if (openBrace < 0) {
    throw new Error(`Missing opening brace for ${headerPattern}`);
  }
  let depth = 0;
  let i = openBrace;
  while (i < source.length) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return source.slice(start, i + 1);
      }
    }
    i += 1;
  }
  throw new Error(`Unterminated Swift block for ${headerPattern}`);
}

describe('iOS foreground resume snapshot bridge', () => {
  it('defines ResumeSnapshotCoverView using layer.contents without UIImageView subviews and wires lifecycle cleanup', () => {
    const appDelegate = readFileSync(APP_DELEGATE_PATH, 'utf8');

    const coverViewBlock = extractSwiftBlock(appDelegate, /private final class ResumeSnapshotCoverView:\s*UIView/);
    expect(coverViewBlock).toContain('isUserInteractionEnabled = false');
    expect(coverViewBlock).toContain('isOpaque = true');
    expect(coverViewBlock).toContain('layer.contents = cgImage');
    expect(coverViewBlock).toContain('layer.contentsScale = scale');
    expect(coverViewBlock).toContain('layer.contentsGravity = .resizeAspectFill');
    expect(coverViewBlock).toContain('layer.contents = nil');
    // Crucial cross-module invariant: never contain UIImageView so Pro splash lookup cannot overwrite it
    expect(coverViewBlock).not.toContain('UIImageView');
    expect(coverViewBlock).not.toContain('addSubview');

    // Capture runs before imcodes:background-trim and inserts above webView inside vc.view (below window privacy lock)
    const enterBgBlock = extractSwiftBlock(appDelegate, /func handleSceneDidEnterBackground\(\)/);
    expect(enterBgBlock.indexOf('captureResumeSnapshotIfNeeded()')).toBeGreaterThan(-1);
    expect(enterBgBlock.indexOf('captureResumeSnapshotIfNeeded()')).toBeLessThan(
      enterBgBlock.indexOf('imcodes:background-trim'),
    );
    expect(enterBgBlock).toContain('beginBackgroundTask(withName: "imcodes.backgroundTrim")');
    expect(enterBgBlock).toContain('URLCache.shared.removeAllCachedResponses()');
    expect(enterBgBlock).toContain('WKWebsiteDataTypeMemoryCache');
    expect(appDelegate).toContain('private func endBackgroundTrimTask(');
    expect(appDelegate).toContain('UIApplication.shared.endBackgroundTask(taskId)');
    expect(appDelegate).toContain('vc.view.insertSubview(coverView, aboveSubview: webView)');
    expect(appDelegate).toContain('UIGraphicsImageRenderer(bounds: bounds, format: format)');
    expect(appDelegate).toContain('drawComplete = webView.drawHierarchy(in: bounds, afterScreenUpdates: false)');
    expect(appDelegate).toContain('ResumeSnapshotBridgePolicy.shouldInstallCapturedSnapshot(');

    // First-paint double-rAF dismissal + safety timeout + non-duplicated becomeActive work
    const becomeActiveBlock = extractSwiftBlock(
      appDelegate,
      /func handleSceneDidBecomeActive\(window sceneWindow: UIWindow\? = nil\)/,
    );
    expect(becomeActiveBlock).toContain('registerLocalPluginsIfNeeded(refreshHostSignalIfConfigured: isMacDesktop)');
    expect(becomeActiveBlock).toContain('scheduleResumeSnapshotDismissalOnFirstPaint()');
    expect(becomeActiveBlock.split('flushToWebView()').length - 1).toBe(1);
    expect(becomeActiveBlock.split('registerLocalPluginsIfNeeded(').length - 1).toBe(1);

    const dismissBlock = extractSwiftBlock(appDelegate, /private func scheduleResumeSnapshotDismissalOnFirstPaint\(\)/);
    expect(dismissBlock).toContain('Self.resumeSnapshotTimeoutSeconds');
    expect(dismissBlock).toContain('callAsyncJavaScript(');
    expect(dismissBlock).toContain('requestAnimationFrame');
    expect(dismissBlock).toContain('case .success(let value):');
    expect(dismissBlock).toContain('case .failure:');
    expect(dismissBlock).toContain('ResumeSnapshotBridgePolicy.shouldDismissOnPaintProbe(');

    // Memory warning, geometry change, WebContent termination, WebView replacement all clear the cover
    const memWarningBlock = extractSwiftBlock(appDelegate, /private func handleMemoryWarning\(\)/);
    expect(memWarningBlock).toContain('clearResumeSnapshotCover(reason: .memoryWarning)');
    const geometryBlock = extractSwiftBlock(
      appDelegate,
      /func handleSceneGeometryDidUpdate\(window sceneWindow: UIWindow\? = nil\)/,
    );
    expect(geometryBlock).toContain('clearResumeSnapshotCover(reason: .geometryChange)');
    const proxyBlock = extractSwiftBlock(
      appDelegate,
      /private final class WebContentNavigationProxy:\s*NSObject,\s*WKNavigationDelegate/,
    );
    expect(proxyBlock).toContain('onProcessTerminated?()');
    expect(appDelegate).toContain('clearResumeSnapshotCover(reason: .webProcessTerminated)');
    expect(appDelegate).toContain('clearResumeSnapshotCover(reason: .webViewChanged)');

    // Unified chrome background (#080d16) applies on both iPhone and Mac hosts
    const appearanceBlock = extractSwiftBlock(
      appDelegate,
      /private func configureMacHostAppearance\(webView: WKWebView\? = nil\)/,
    );
    expect(appearanceBlock).not.toContain('ProcessInfo.processInfo.isiOSAppOnMac');
    expect(appearanceBlock).toContain('Self.macHostBackgroundColor');
    expect(appearanceBlock).toContain('targetWebView.underPageBackgroundColor = bg');
  });

  it.skipIf(process.platform !== 'darwin')(
    'executes Swift ResumeSnapshotBridgePolicy & ResumeSnapshotBridgeState covering generation races, reuse, scaling, and clears',
    async () => {
      const appDelegate = readFileSync(APP_DELEGATE_PATH, 'utf8');
      const reasonBlock = extractSwiftBlock(appDelegate, /enum ResumeSnapshotClearReason:\s*String,\s*Equatable/);
      const probeBlock = extractSwiftBlock(appDelegate, /enum ResumeSnapshotPaintProbeResult:\s*Equatable/);
      const policyBlock = extractSwiftBlock(appDelegate, /struct ResumeSnapshotBridgePolicy/);
      const trimStateBlock = extractSwiftBlock(appDelegate, /final class BackgroundTrimTaskState/);
      const stateBlock = extractSwiftBlock(appDelegate, /final class ResumeSnapshotBridgeState/);

      const tmpDir = mkdtempSync(join(tmpdir(), 'imcodes-resume-snap-'));
      try {
        const swiftFile = join(tmpDir, 'main.swift');
        const binFile = join(tmpDir, 'resume-snap-test');
        writeFileSync(
          swiftFile,
          `import Foundation

struct UIBackgroundTaskIdentifier: Equatable {
    let rawValue: Int
    static let invalid = UIBackgroundTaskIdentifier(rawValue: -1)
}

${reasonBlock}

${probeBlock}

${policyBlock}

${trimStateBlock}

${stateBlock}

func require(_ condition: Bool, _ message: String) {
    if !condition {
        fputs("ASSERTION FAILED: \\(message)\\n", stderr)
        exit(1)
    }
}

// 1. Capture eligibility & scale capping
require(ResumeSnapshotBridgePolicy.shouldCaptureSnapshot(isMacDesktop: false, width: 390, height: 844), "valid iPhone bounds must capture")
require(!ResumeSnapshotBridgePolicy.shouldCaptureSnapshot(isMacDesktop: true, width: 390, height: 844), "Mac host must skip snapshot capture")
require(!ResumeSnapshotBridgePolicy.shouldCaptureSnapshot(isMacDesktop: false, width: 0, height: 844), "zero width must skip")
require(!ResumeSnapshotBridgePolicy.shouldCaptureSnapshot(isMacDesktop: false, width: 390, height: 0), "zero height must skip")
require(!ResumeSnapshotBridgePolicy.shouldCaptureSnapshot(isMacDesktop: false, width: .nan, height: 844), "NaN bounds must skip")
require(ResumeSnapshotBridgePolicy.cappedSnapshotScale(3.0) == 2.0, "3x scale must cap at 2.0")
require(ResumeSnapshotBridgePolicy.cappedSnapshotScale(2.0) == 2.0, "2x scale stays 2.0")
require(ResumeSnapshotBridgePolicy.cappedSnapshotScale(0.5) == 1.0, "sub-1x scale clamps to 1.0")
require(!ResumeSnapshotBridgePolicy.shouldInjectHostSignalOnBecomeActive(isMacDesktop: false, alreadyConfiguredForCurrentWebView: true), "iPhone already-configured webView skips redundant host signal")
require(ResumeSnapshotBridgePolicy.shouldInjectHostSignalOnBecomeActive(isMacDesktop: false, alreadyConfiguredForCurrentWebView: false), "iPhone unconfigured webView still injects")
require(ResumeSnapshotBridgePolicy.shouldInjectHostSignalOnBecomeActive(isMacDesktop: true, alreadyConfiguredForCurrentWebView: true), "Mac host always refreshes host signal")

// 2. Generation guard & rapid background->foreground->background cover reuse
let state = ResumeSnapshotBridgeState()
guard let cap1 = state.beginOrRetainCapture(webViewKey: 101, width: 390, height: 844, isMacDesktop: false) else {
    require(false, "first capture should succeed")
    fatalError()
}
require(cap1.generation == 1 && !cap1.reuseExisting && state.hasActiveCover, "initial capture activates cover at gen 1")

// Rapid re-background before first paint completes: must reuse existing cover and bump generation so stale gen 1 callback is ignored
guard let cap2 = state.beginOrRetainCapture(webViewKey: 101, width: 390, height: 844, isMacDesktop: false) else {
    require(false, "rapid re-background capture should reuse cover")
    fatalError()
}
require(cap2.generation == 2 && cap2.reuseExisting, "rapid re-background reuses existing cover with bumped generation")
require(!state.dismissIfCurrent(generation: cap1.generation, reason: .painted), "stale generation 1 callback must NOT dismiss newer cover")
require(state.hasActiveCover, "cover stays active after stale callback rejection")
require(state.dismissIfCurrent(generation: cap2.generation, reason: .painted), "current generation 2 callback dismisses cover")
require(!state.hasActiveCover && state.lastClearReason == .painted, "cover cleared with .painted reason")

// 3. Memory warning, geometry change, and process termination force-clears invalidate pending callbacks
guard let cap3 = state.beginOrRetainCapture(webViewKey: 101, width: 390, height: 844, isMacDesktop: false) else {
    require(false, "third capture should succeed")
    fatalError()
}
require(state.forceClear(reason: .memoryWarning) && !state.hasActiveCover, "memory warning immediately clears active cover")
require(!state.dismissIfCurrent(generation: cap3.generation, reason: .timeout), "delayed timeout cannot touch already-cleared generation")
require(state.lastClearReason == .memoryWarning, "lastClearReason stays .memoryWarning")

// 4. WebView instance change replaces cover cleanly
_ = state.beginOrRetainCapture(webViewKey: 101, width: 390, height: 844, isMacDesktop: false)
guard let cap4 = state.beginOrRetainCapture(webViewKey: 202, width: 390, height: 844, isMacDesktop: false) else {
    require(false, "new webView capture must succeed")
    fatalError()
}
require(!cap4.reuseExisting && state.activeWebViewKey == 202, "changed webView must re-capture rather than reusing old cover")

// 5. Incomplete drawHierarchy or missing CGImage must not install an opaque cover
require(ResumeSnapshotBridgePolicy.shouldInstallCapturedSnapshot(drawComplete: true, hasCGImage: true), "complete drawHierarchy with CGImage may install cover")
require(!ResumeSnapshotBridgePolicy.shouldInstallCapturedSnapshot(drawComplete: false, hasCGImage: true), "incomplete drawHierarchy must reject installing cover even if renderer returned a bitmap")
require(!ResumeSnapshotBridgePolicy.shouldInstallCapturedSnapshot(drawComplete: true, hasCGImage: false), "missing CGImage must reject installing cover")

// 6. callAsyncJavaScript failure / non-confirmed result must keep cover until timeout/explicit clear, and stale callbacks must not touch newer generations
guard let cap5 = state.beginOrRetainCapture(webViewKey: 303, width: 390, height: 844, isMacDesktop: false) else {
    require(false, "cap5 must succeed")
    fatalError()
}
require(!state.dismissOnPaintProbeIfCurrent(generation: cap5.generation, probe: .failure), "JS probe failure must NOT dismiss cover as painted")
require(state.hasActiveCover && state.lastClearReason == nil, "cover stays active on JS failure awaiting timeout/explicit clear")
require(!state.dismissOnPaintProbeIfCurrent(generation: cap5.generation, probe: .success(false)), "non-true JS probe result must NOT dismiss cover")
require(state.hasActiveCover, "cover stays active when JS probe returns false")
require(state.dismissIfCurrent(generation: cap5.generation, reason: .timeout), "timeout fallback still dismisses active cover after JS failure")
require(!state.hasActiveCover && state.lastClearReason == .timeout, "cover clears with .timeout after JS failure")

// Explicit clear after JS failure still clears immediately, and stale JS callbacks (success or failure) for cap6 cannot touch cap7
guard let cap6 = state.beginOrRetainCapture(webViewKey: 303, width: 390, height: 844, isMacDesktop: false) else {
    require(false, "cap6 must succeed")
    fatalError()
}
require(!state.dismissOnPaintProbeIfCurrent(generation: cap6.generation, probe: .failure), "cap6 JS failure keeps cover")
require(state.forceClear(reason: .memoryWarning) && !state.hasActiveCover, "explicit memoryWarning clears immediately even after JS failure")

guard let cap7 = state.beginOrRetainCapture(webViewKey: 303, width: 390, height: 844, isMacDesktop: false) else {
    require(false, "cap7 must succeed")
    fatalError()
}
require(!state.dismissOnPaintProbeIfCurrent(generation: cap6.generation, probe: .success(true)), "stale cap6 success callback must NOT dismiss cap7")
require(!state.dismissOnPaintProbeIfCurrent(generation: cap6.generation, probe: .failure), "stale cap6 failure callback must NOT dismiss cap7")
require(state.hasActiveCover && state.activeGeneration == cap7.generation, "cap7 remains active after stale cap6 callbacks")
require(state.dismissOnPaintProbeIfCurrent(generation: cap7.generation, probe: .success(true)), "current cap7 confirmed true probe dismisses cover")
require(!state.hasActiveCover && state.lastClearReason == .painted, "cap7 clears as .painted")

require(ResumeSnapshotBridgePolicy.dismissTimeoutSeconds(awaitingContentAfterTermination: false, baseTimeout: 1.2, reloadTimeout: 4.0) == 1.2, "normal resume keeps fast 1.2s cap")
require(ResumeSnapshotBridgePolicy.dismissTimeoutSeconds(awaitingContentAfterTermination: true, baseTimeout: 1.2, reloadTimeout: 4.0) == 4.0, "post-termination reload extends cover timeout to 4.0s")
require(ResumeSnapshotBridgePolicy.shouldClearCoverOnProcessTermination(isBackgrounded: false), "foreground crash clears stale cover")
require(!ResumeSnapshotBridgePolicy.shouldClearCoverOnProcessTermination(isBackgrounded: true), "background Jetsam kill preserves cover for seamless reload")
require(!ResumeSnapshotBridgePolicy.isReloadContentReady(explicitFirstContentReady: false, hasVisibleContentNode: false, hasShellOnly: true), "empty shell container alone must NOT dismiss post-termination cover")
require(ResumeSnapshotBridgePolicy.isReloadContentReady(explicitFirstContentReady: false, hasVisibleContentNode: true, hasShellOnly: false), "visible content node dismisses post-termination cover")
require(ResumeSnapshotBridgePolicy.isReloadContentReady(explicitFirstContentReady: true, hasVisibleContentNode: false, hasShellOnly: false), "explicit first-content-ready signal dismisses post-termination cover")

// 7. BackgroundTrimTaskState generation isolation across consecutive background rounds
let trimState = BackgroundTrimTaskState()
let gen1 = trimState.nextGeneration()
trimState.bind(generation: gen1, taskId: UIBackgroundTaskIdentifier(rawValue: 101))
let gen2 = trimState.nextGeneration()
trimState.bind(generation: gen2, taskId: UIBackgroundTaskIdentifier(rawValue: 202))
require(trimState.end(expectedGeneration: gen1) == nil, "stale gen1 callback must NOT end gen2 background task")
require(trimState.taskId == UIBackgroundTaskIdentifier(rawValue: 202), "gen2 background task stays active after stale gen1 callback")
require(trimState.end(expectedGeneration: gen2) == UIBackgroundTaskIdentifier(rawValue: 202), "current gen2 callback ends its own taskId")
require(trimState.end(expectedGeneration: gen2) == nil, "duplicate gen2 end must be a no-op")
require(trimState.taskId == .invalid, "active taskId resets to invalid after end")

print("ALL_IOS_RESUME_SNAPSHOT_CHECKS_OK")
`,
        );

        await execFileAsync('swiftc', ['-O', swiftFile, '-o', binFile]);
        const { stdout } = await execFileAsync(binFile);
        expect(stdout.trim()).toBe('ALL_IOS_RESUME_SNAPSHOT_CHECKS_OK');
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );
});
