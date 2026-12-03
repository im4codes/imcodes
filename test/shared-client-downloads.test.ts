import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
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

  it('matches the CI build.gradle parsing contract for versionName and versionCode', () => {
    const buildGradle = readFileSync(resolve(repoRoot, 'web/android/app/build.gradle'), 'utf8');
    const versionLine = buildGradle.split('\n').find((l) => l.includes('versionName')) || '';
    const versionMatch = versionLine.match(/"([^"]+)"/);
    const versionCodeLine = buildGradle.split('\n').find((l) => /\bversionCode\s+\d+/.test(l)) || '';
    const codeMatch = versionCodeLine.match(/\bversionCode\s+(\d+)/);

    expect(versionMatch?.[1]).toMatch(/^\d+(?:\.\d+)+/);
    expect(Number(codeMatch?.[1])).toBeGreaterThan(0);

    const ciWorkflow = readFileSync(resolve(repoRoot, '.github/workflows/ci.yml'), 'utf8');
    expect(ciWorkflow).toContain('versionCodeLine');
    expect(ciWorkflow).toContain('parsedVersionCode');
  });
});
