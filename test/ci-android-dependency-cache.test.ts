import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const mirror = 'https://maven-central.storage-download.googleapis.com/maven2/';

describe('Android CI dependency recovery', () => {
  it('prefers the Google mirror with Maven Central fallback in both repositories', () => {
    const gradle = readFileSync('web/android/build.gradle', 'utf8');
    const repositories = [...gradle.matchAll(/repositories\s*\{([\s\S]*?)\n    \}/g)];
    expect(repositories).toHaveLength(2);
    for (const [, body] of repositories) {
      expect(body).toMatch(new RegExp(`google\\(\\)[\\s\\S]*${mirror}[\\s\\S]*mavenCentral\\(\\)`));
    }
    expect(gradle).toContain("systemProperty 'robolectric.dependency.repo.url', robolectricRepo");
  });

  it('restores and saves dependency caches even after failure and configures both test JVMs', () => {
    const workflow = parse(readFileSync('.github/workflows/ci.yml', 'utf8'));
    const job = workflow.jobs['android-release'];
    const cache = job.steps.find((step: { id?: string }) => step.id === 'android-gradle-cache');
    const save = job.steps.find((step: { uses?: string }) => step.uses === 'actions/cache/save@v4');
    expect(cache.with['save-always']).toBe(true);
    expect(save.if).toContain('always()');
    expect(save.with.key).toBe(cache.with.key);
    for (const path of ['~/.gradle/caches', '~/.gradle/wrapper', '~/.m2/repository']) {
      expect(cache.with.path).toContain(path);
      expect(save.with.path).toContain(path);
    }
    expect(cache.with.key).toContain('github.run_attempt');
    expect(cache.with['restore-keys']).toContain('imcodes-android-gradle-');
    const build = job.steps.find((step: { name?: string }) => step.name === 'Build web (with FCM) + sync + assemble withFcmRelease');
    expect(build.env.GRADLE_OPTS).toContain(`-Drobolectric.dependency.repo.url=${mirror}`);
    for (const task of ['imcodes-streaming-speech', 'capgo-capacitor-updater']) {
      expect(build.run).toContain(`./gradlew :${task}:testDebugUnitTest`);
    }
  });
});
