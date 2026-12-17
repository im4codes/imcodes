import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const WEB_ROOT = process.cwd().endsWith('/web') ? process.cwd() : join(process.cwd(), 'web');
const PATCH_PATH = join(WEB_ROOT, 'patches', '@capgo+capacitor-updater+8.43.11.patch');
const PLUGIN_REL_PATH = 'node_modules/@capgo/capacitor-updater/android/src/main/java/ee/forgr/capacitor_updater/CapacitorUpdaterPlugin.java';
const TEST_REL_PATH = 'node_modules/@capgo/capacitor-updater/android/src/test/java/ee/forgr/capacitor_updater/CapacitorUpdaterPluginReloadTest.java';

function extractMethodBody(source: string, signatureStart: string): string {
  const startIdx = source.indexOf(signatureStart);
  if (startIdx < 0) {
    throw new Error(`Signature not found: ${signatureStart}`);
  }
  const openBraceIdx = source.indexOf('{', startIdx);
  if (openBraceIdx < 0) {
    throw new Error(`Opening brace not found for: ${signatureStart}`);
  }
  let depth = 0;
  let inLineComment = false;
  let inBlockComment = false;
  let inString = false;
  let inChar = false;
  for (let i = openBraceIdx; i < source.length; i++) {
    const ch = source[i];
    const next = source[i + 1];
    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (inString) {
      if (ch === '\\') {
        i++;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (inChar) {
      if (ch === '\\') {
        i++;
      } else if (ch === '\'') {
        inChar = false;
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i++;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '\'') {
      inChar = true;
      continue;
    }
    if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) {
        return source.slice(openBraceIdx, i + 1);
      }
    }
  }
  throw new Error(`Unbalanced braces for: ${signatureStart}`);
}

describe('@capgo/capacitor-updater Android OTA reload patch', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('commits web/patches/@capgo+capacitor-updater+8.43.11.patch and applies cleanly over unpatched 8.43.11', () => {
    expect(existsSync(PATCH_PATH)).toBe(true);
    const patchContent = readFileSync(PATCH_PATH, 'utf8');
    expect(patchContent).toContain(`a/${PLUGIN_REL_PATH}`);
    expect(patchContent).toContain(`b/${PLUGIN_REL_PATH}`);

    const workDir = mkdtempSync(join(tmpdir(), 'capgo-patch-test-'));
    tempDirs.push(workDir);

    const stagedPlugin = join(workDir, PLUGIN_REL_PATH);
    mkdirSync(dirname(stagedPlugin), { recursive: true });
    writeFileSync(stagedPlugin, readFileSync(join(WEB_ROOT, PLUGIN_REL_PATH), 'utf8'));

    const stagedTest = join(workDir, TEST_REL_PATH);
    const liveTestFile = join(WEB_ROOT, TEST_REL_PATH);
    expect(existsSync(liveTestFile)).toBe(true);
    mkdirSync(dirname(stagedTest), { recursive: true });
    writeFileSync(stagedTest, readFileSync(liveTestFile, 'utf8'));

    // Reverse-apply to reconstruct exact unpatched upstream 8.43.11 CapacitorUpdaterPlugin.java
    execFileSync('patch', ['-p1', '-R', '--no-backup-if-mismatch', '-i', PATCH_PATH], {
      cwd: workDir,
      stdio: 'pipe',
    });
    expect(existsSync(stagedTest)).toBe(false);

    const unpatchedSource = readFileSync(stagedPlugin, 'utf8');
    const unpatchedSemaphoreWait = extractMethodBody(unpatchedSource, 'private void semaphoreWait(Number waitTime)');
    const unpatchedReload = extractMethodBody(unpatchedSource, 'protected boolean _reload()');

    // Confirm unpatched upstream exhibits the exact deadlock & double-loadUrl bugs
    expect(unpatchedSemaphoreWait).toContain('TimeUnit.SECONDS');
    expect(unpatchedReload).toContain('this.semaphoreUp()');
    expect(unpatchedReload).toContain('this.semaphoreWait(this.appReadyTimeout)');
    expect(unpatchedReload).toContain('this.bridge.getWebView().loadUrl(this.bridge.getAppUrl())');

    // Forward-apply cleanly on unpatched source (simulating fresh npm ci + patch-package)
    execFileSync('patch', ['-p1', '--no-backup-if-mismatch', '-i', PATCH_PATH], {
      cwd: workDir,
      stdio: 'pipe',
    });

    const patchedSource = readFileSync(stagedPlugin, 'utf8');
    expect(patchedSource).toBe(readFileSync(join(WEB_ROOT, PLUGIN_REL_PATH), 'utf8'));
    expect(existsSync(stagedTest)).toBe(true);
    expect(readFileSync(stagedTest, 'utf8')).toBe(readFileSync(liveTestFile, 'utf8'));
  });

  it('removes HandlerThread semaphoreWait deadlock, uses MILLISECONDS, guards Phaser underflow, and avoids duplicate loadUrl', () => {
    const source = readFileSync(join(WEB_ROOT, PLUGIN_REL_PATH), 'utf8');

    const semaphoreWaitBody = extractMethodBody(source, 'private void semaphoreWait(Number waitTime)');
    expect(semaphoreWaitBody).toContain('TimeUnit.MILLISECONDS');
    expect(semaphoreWaitBody).not.toContain('TimeUnit.SECONDS');
    expect(semaphoreWaitBody).toContain('semaphoreReady.isTerminated()');

    const semaphoreUpBody = extractMethodBody(source, 'private void semaphoreUp()');
    const semaphoreDownBody = extractMethodBody(source, 'private void semaphoreDown()');
    expect(semaphoreUpBody).toContain('pendingSemaphoreCount.incrementAndGet()');
    expect(semaphoreDownBody).toContain('pendingSemaphoreCount.get()');
    expect(semaphoreDownBody).toContain('pendingSemaphoreCount.compareAndSet');

    const reloadBody = extractMethodBody(source, 'protected boolean _reload()');
    expect(reloadBody).not.toContain('semaphoreWait(');
    expect(reloadBody).not.toContain('semaphoreUp(');
    expect(reloadBody).not.toContain('loadUrl(this.bridge.getAppUrl())');
    expect(reloadBody).toContain('this.bridge.setServerBasePath(path)');
    expect(reloadBody).toContain('this.bridge.setServerAssetPath(path)');
    expect(reloadBody).toContain('clearHistory()');
    expect(reloadBody).toContain('loadUrl(finalUrl1.toString())');
    expect(reloadBody).toContain('this.bridge == null');
    expect(reloadBody).toContain('webView == null');
    expect(reloadBody).toContain('this.checkAppReady()');
    expect(reloadBody).toContain('this.notifyListeners("appReloaded", new JSObject())');

    // Keep iOS untouched
    const iosPath = join(
      WEB_ROOT,
      'node_modules/@capgo/capacitor-updater/ios/Sources/CapacitorUpdaterPlugin/CapacitorUpdaterPlugin.swift',
    );
    expect(readFileSync(iosPath, 'utf8')).not.toContain('TimeUnit.MILLISECONDS');
  });

  it('gates Android release assembly on the patched Capgo updater Robolectric tests', () => {
    const workflow = readFileSync(join(WEB_ROOT, '..', '.github/workflows/ci.yml'), 'utf8');
    const androidJob = workflow.slice(workflow.indexOf('  android-release:'));
    const speechTest = androidJob.indexOf('./gradlew :imcodes-streaming-speech:testDebugUnitTest');
    const capgoTest = androidJob.indexOf('./gradlew :capgo-capacitor-updater:testDebugUnitTest');
    const assembly = androidJob.indexOf('./gradlew assembleWithFcmRelease');

    expect(speechTest).toBeGreaterThanOrEqual(0);
    expect(capgoTest).toBeGreaterThan(speechTest);
    expect(assembly).toBeGreaterThan(capgoTest);
    expect(androidJob).toMatch(/\.\/gradlew :imcodes-streaming-speech:testDebugUnitTest --no-daemon --stacktrace\s*\n\s*# Gate both release flavors on patched Capgo OTA reload Robolectric tests\.\s*\n\s*\.\.\/\.\.\/scripts\/ci-retry\.sh 2 240 \.\/gradlew :capgo-capacitor-updater:testDebugUnitTest --no-daemon --stacktrace\s*\n/);
  });
});
