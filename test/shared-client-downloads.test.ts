import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { isAndroidApkUpdateAvailable } from '../shared/client-downloads.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

describe('shared client-downloads Android update helpers', () => {
  it('prefers positive integer versionCode comparison when both values are present', () => {
    expect(isAndroidApkUpdateAvailable({
      currentVersionCode: 2,
      currentVersionName: '1.1',
      remoteVersionCode: 3,
      remoteVersionName: '1.1',
    })).toBe(true);

    expect(isAndroidApkUpdateAvailable({
      currentVersionCode: 2,
      currentVersionName: '1.1',
      remoteVersionCode: 1001,
      remoteVersionName: '1.1.1001',
    })).toBe(true);

    expect(isAndroidApkUpdateAvailable({
      currentVersionCode: 1001,
      currentVersionName: '1.1.1001',
      remoteVersionCode: 1001,
      remoteVersionName: '1.1.1001',
    })).toBe(false);

    expect(isAndroidApkUpdateAvailable({
      currentVersionCode: 3,
      currentVersionName: '1.1',
      remoteVersionCode: 3,
      remoteVersionName: '9.9.9',
    })).toBe(false);

    expect(isAndroidApkUpdateAvailable({
      currentVersionCode: 4,
      currentVersionName: '1.1',
      remoteVersionCode: 3,
      remoteVersionName: '2.0',
    })).toBe(false);
  });

  it('falls back to dotted-numeric / semver versionName comparison when remote versionCode is absent', () => {
    expect(isAndroidApkUpdateAvailable({
      currentVersionCode: 2,
      currentVersionName: '1.1',
      remoteVersionName: '1.2',
    })).toBe(true);

    expect(isAndroidApkUpdateAvailable({
      currentVersionCode: 2,
      currentVersionName: '1.2',
      remoteVersionName: '1.10',
    })).toBe(true);

    expect(isAndroidApkUpdateAvailable({
      currentVersionCode: 2,
      currentVersionName: '1.2',
      remoteVersionName: 'v1.2.0',
    })).toBe(false);

    expect(isAndroidApkUpdateAvailable({
      currentVersionCode: 2,
      currentVersionName: '1.2.0',
      remoteVersionName: '1.2.0-dev.5',
    })).toBe(false);

    expect(isAndroidApkUpdateAvailable({
      currentVersionCode: 2,
      currentVersionName: '1.2.0-dev.4',
      remoteVersionName: '1.2.0-dev.5',
    })).toBe(true);

    expect(isAndroidApkUpdateAvailable({
      currentVersionCode: 2,
      currentVersionName: '1.2.0-dev.5',
      remoteVersionName: '1.2.0',
    })).toBe(true);

    expect(isAndroidApkUpdateAvailable({
      currentVersionCode: 2,
      currentVersionName: '1.1',
      remoteVersionName: 'android-dev-abc123',
    })).toBe(false);
  });

  it('matches the CI build.gradle parsing contract and Gradle property overrides for versionName and versionCode', () => {
    const buildGradle = readFileSync(resolve(repoRoot, 'web/android/app/build.gradle'), 'utf8');
    const versionLine = buildGradle.split('\n').find((l) => /\bversionName\b|\bdefaultVersionName\b/.test(l)) || '';
    const versionMatch = versionLine.match(/"([^"]+)"/);
    const versionCodeLine = buildGradle.split('\n').find((l) => /\bversionCode\s+\d+|\bdefaultVersionCode\s*=\s*\d+/.test(l)) || '';
    const codeMatch = versionCodeLine.match(/(?:\bversionCode\s+|\bdefaultVersionCode\s*=\s*)(\d+)/);

    expect(versionMatch?.[1]).toMatch(/^\d+(?:\.\d+)+/);
    expect(Number(codeMatch?.[1])).toBe(2);
    expect(buildGradle).toContain("findProperty('androidVersionCode')");
    expect(buildGradle).toContain("findProperty('androidVersionName')");
    expect(buildGradle).toContain('versionCode resolvedVersionCode');
    expect(buildGradle).toContain('versionName resolvedVersionName');
    expect(buildGradle).toContain('2100000000');

    const ciRaw = readFileSync(resolve(repoRoot, '.github/workflows/ci.yml'), 'utf8');
    expect(ciRaw).toContain('versionCodeLine');
    expect(ciRaw).toContain('parsedVersionCode');

    const workflow = parseYaml(ciRaw) as {
      jobs: Record<string, {
        steps?: Array<{ id?: string; name?: string; run?: string; env?: Record<string, string> }>;
      }>;
    };
    const androidSteps = workflow.jobs['android-release']?.steps ?? [];
    const resolveStep = androidSteps.find((s) => s.id === 'android_version');
    expect(resolveStep?.run).toContain('ANDROID_VERSION_CODE=$(( 1000 + RUN_NUM ))');
    expect(resolveStep?.run).toContain('ANDROID_VERSION_NAME="1.1.${ANDROID_VERSION_CODE}"');

    const withFcmStep = androidSteps.find((s) => s.name?.includes('assemble withFcmRelease'));
    const withoutFcmStep = androidSteps.find((s) => s.name?.includes('assemble withoutFcmRelease'));
    expect(withFcmStep?.run).toContain('-PandroidVersionCode="${ANDROID_VERSION_CODE}" -PandroidVersionName="${ANDROID_VERSION_NAME}"');
    expect(withoutFcmStep?.run).toContain('-PandroidVersionCode="${ANDROID_VERSION_CODE}" -PandroidVersionName="${ANDROID_VERSION_NAME}"');

    const verifyApkStep = androidSteps.find((s) => s.name === 'Verify built APK version metadata');
    expect(verifyApkStep?.run).toContain('aapt2');
    expect(verifyApkStep?.run).toContain("versionCode='${ANDROID_VERSION_CODE}'");
    expect(verifyApkStep?.run).toContain("versionName='${ANDROID_VERSION_NAME}'");

    const getVersionStep = androidSteps.find((s) => s.id === 'version');
    expect(getVersionStep?.env?.ANDROID_VERSION_NAME).toContain('steps.android_version.outputs.version_name');
    expect(getVersionStep?.run).not.toContain('grep versionName web/android/app/build.gradle');
  });
});
