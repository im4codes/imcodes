import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { NATIVE_COMPILE_TEST_TIMEOUT_MS } from './support/native-exec.js';

import {
  AIDESK_AGENT_FRAMEWORKS,
  AIDESK_AGENT_WEAK_FRAMEWORKS,
  AIDESK_AGENT_SOURCES,
  AIDESK_APP_NAME,
  AIDESK_ARCHITECTURES,
  AIDESK_BUNDLE_ID,
  AIDESK_COMPUTER_USE_EXECUTABLE,
  AIDESK_COMPUTER_USE_LEGACY_EXECUTABLE,
  AIDESK_THIRD_PARTY_LICENSE,
  AIDESK_MAIN_EXECUTABLE,
  AIDESK_LOCAL_UI_EXECUTABLE,
  aideskAgentCompileArgs,
  aideskSigningOrder,
  buildAideskAgent,
  buildAideskDmg,
  buildAideskInfoPlist,
  machoMinimumSystemVersion,
  resolveAideskMinimumSystemVersion,
} from '../../scripts/build-aidesk-app.mjs';
import { compareMacosVersions, loadUpstreamLock } from '../../scripts/build-macos-legacy-open-computer-use.mjs';
import { macosArtifactSupportsStapling } from '../../scripts/macos-release-signing.mjs';
import {
  MACOS_FS_DELEGATE_APP_OPS,
  MACOS_FS_DELEGATE_INFO_PLIST_OPS_KEY,
  MACOS_FS_DELEGATE_INFO_PLIST_VERSION_KEY,
  MACOS_FS_DELEGATE_PROTOCOL_VERSION,
} from '../../shared/macos-fs-delegate.js';
import { readMacosFsDelegateCapabilityFromInfoPlist } from '../../src/node/macos-fs-delegate-client.js';

import {
  MACOS_AIDESK_APP_NAME,
  MACOS_AIDESK_BUNDLE_ID,
  MACOS_AIDESK_TEAM_ID,
} from '../../src/node/macos-computer-use.js';
import { readSource } from '../helpers/read-source.js';

/**
 * The bundle exists so that macOS attributes Screen Recording and
 * Accessibility to one application the person actually chose, instead of to
 * whichever process happened to launch a helper. Everything here guards a
 * property that, if it broke, would show up as "permissions keep being asked
 * for" rather than as a failure anyone could trace.
 */
describe('aiDesk application bundle', () => {
  it('is named and identified exactly as the runtime looks for it', () => {
    // The runtime finds the bundle by name and accepts it by identifier. A
    // rename on either side silently stops the app being recognised, and the
    // symptom is a permission prompt that never sticks.
    expect(AIDESK_APP_NAME).toBe(MACOS_AIDESK_APP_NAME);
    expect(AIDESK_BUNDLE_ID).toBe(MACOS_AIDESK_BUNDLE_ID);
  });

  it('declares the identifier the signed bundle must carry', () => {
    const plist = buildAideskInfoPlist({ version: '2026.9.1', minimumSystemVersion: '12.3' });
    expect(plist).toContain(`<string>${MACOS_AIDESK_BUNDLE_ID}</string>`);
    expect(plist).toContain(`<string>${AIDESK_MAIN_EXECUTABLE}</string>`);
    // Helper/probe instances must start hidden, before any Objective-C code
    // can run. The user-facing role explicitly promotes itself to Regular.
    expect(plist).toContain('<key>LSUIElement</key>\n  <true/>');
  });

  it('advertises the filesystem delegation capability the node looks for (an app without it is an older app)', () => {
    const plist = buildAideskInfoPlist({ version: '2026.9.1', minimumSystemVersion: '12.3' });
    expect(plist).toContain(`<key>${MACOS_FS_DELEGATE_INFO_PLIST_VERSION_KEY}</key>\n  <integer>${MACOS_FS_DELEGATE_PROTOCOL_VERSION}</integer>`);
    expect(plist).toContain(`<key>${MACOS_FS_DELEGATE_INFO_PLIST_OPS_KEY}</key>\n  <string>${MACOS_FS_DELEGATE_APP_OPS.join(' ')}</string>`);
    // and the node's own reader of those keys agrees with what the packaging wrote
    expect(readMacosFsDelegateCapabilityFromInfoPlist(plist)).toEqual([...MACOS_FS_DELEGATE_APP_OPS]);
  });

  it('refuses a version or system floor it cannot describe', () => {
    // A malformed Info.plist produces a bundle that signs and then fails to
    // launch, so it is refused while the message can still be useful.
    expect(() => buildAideskInfoPlist({ version: '', minimumSystemVersion: '12.3' }))
      .toThrow(/version string/u);
    expect(() => buildAideskInfoPlist({ version: '1.0', minimumSystemVersion: 'twelve' }))
      .toThrow(/minimum system version/u);
  });

  it('signs inside out, bundle last, and finds helpers where the dispatcher looks', () => {
    // Two properties in one list. The order: a signature covers everything
    // nested under it, so signing the bundle first leaves a seal describing
    // helpers that are then replaced.
    //
    // And the path: `ExecAiDeskProductHelper` builds `Contents/Helpers/<name>`
    // and nothing else. A helper beside the main executable produces a bundle
    // that signs, notarizes and installs perfectly, and then answers every
    // dispatch with `aidesk_product_helper_exec_failed` -- which is exactly
    // what running it did before this was fixed.
    const order = aideskSigningOrder('/build/aiDesk.app');
    expect(order).toEqual([
      '/build/aiDesk.app/Contents/Helpers/OpenComputerUse',
      '/build/aiDesk.app/Contents/MacOS/aidesk-agent',
      '/build/aiDesk.app',
    ]);
    expect(order[order.length - 1]).toBe('/build/aiDesk.app');
  });

  it('puts helpers at the exact path the native dispatcher builds', () => {
    // Read from the source of truth rather than restated here, so a change on
    // either side has to be made on both.
    const dispatcher = readSource('native/macos-remote-desktop/macos_permission_onboarding.mm');
    expect(dispatcher).toContain('Contents/Helpers/%s');
    expect(aideskSigningOrder('/x')[0]).toContain('/Contents/Helpers/');
  });

  it('signs the optional native local UI and legacy OpenComputerUse helper before sealing the containing app', () => {
    const directory = mkdtempSync(join(tmpdir(), 'imcodes-aidesk-ui-signing-'));
    const bundle = join(directory, AIDESK_APP_NAME);
    const helpers = join(bundle, 'Contents', 'Helpers');
    try {
      mkdirSync(helpers, { recursive: true });
      writeFileSync(join(helpers, AIDESK_LOCAL_UI_EXECUTABLE), 'fixture');
      writeFileSync(join(helpers, AIDESK_COMPUTER_USE_LEGACY_EXECUTABLE), 'legacy-fixture');
      const order = aideskSigningOrder(bundle);
      const officialIdx = order.indexOf(join(helpers, AIDESK_COMPUTER_USE_EXECUTABLE));
      const legacyIdx = order.indexOf(join(helpers, AIDESK_COMPUTER_USE_LEGACY_EXECUTABLE));
      const uiIdx = order.indexOf(join(helpers, AIDESK_LOCAL_UI_EXECUTABLE));
      const agentIdx = order.indexOf(join(bundle, 'Contents', 'MacOS', AIDESK_MAIN_EXECUTABLE));
      expect(officialIdx).toBeGreaterThan(-1);
      expect(legacyIdx).toBeGreaterThan(officialIdx);
      expect(uiIdx).toBeGreaterThan(legacyIdx);
      expect(agentIdx).toBeGreaterThan(uiIdx);
      expect(order.at(-1)).toBe(bundle);

      const source = readSource('scripts/build-aidesk-app.mjs');
      expect(source).toContain("assertUniversalBinaryCompat({ binaryPath: legacyBinary, maxMinos: '12.0' })");
      expect(source).toContain('IMCODES_REQUIRE_MACOS_LEGACY_OCU');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('ships one binary that runs on both architectures', () => {
    // Apple silicon and Intel Macs install the same artifact; a thin slice
    // would fail on half the fleet at launch.
    expect([...AIDESK_ARCHITECTURES]).toEqual(['arm64', 'x86_64']);
  });

  it('takes its macOS floor from the lowest bundled helper requirement (12.0 for legacy OCU while RD keeps 12.3)', async () => {
    const identity = JSON.parse(
      readSource('native/macos-remote-desktop/code-identity.json'),
    ) as { minimumMacosVersion: string };
    const legacyLock = loadUpstreamLock();
    const resolvedFloor = await resolveAideskMinimumSystemVersion();
    expect(identity.minimumMacosVersion).toBe('12.3');
    expect(legacyLock.minMacosVersion).toBe('12.0');
    expect(resolvedFloor).toBe(legacyLock.minMacosVersion);
    expect(compareMacosVersions(resolvedFloor, identity.minimumMacosVersion)).toBeLessThanOrEqual(0);
    expect(buildAideskInfoPlist({ version: '2026.9.1', minimumSystemVersion: resolvedFloor }))
      .toContain('<key>LSMinimumSystemVersion</key>\n  <string>12.0</string>');
    await expect(resolveAideskMinimumSystemVersion('13.0')).resolves.toBe('13.0');
    await expect(resolveAideskMinimumSystemVersion('latest')).rejects.toThrow();
  });

  it('builds the agent for the macOS floor it declares, on both architectures', async () => {
    // Node pro.example.com (macOS 12.7.6): the agent was built without a
    // deployment target, announced macOS 15 while Info.plist said 12.3, and
    // LaunchServices refused to start it -- remote desktop never became ready.
    if (process.platform !== 'darwin') return;
    const floor = await resolveAideskMinimumSystemVersion();
    const directory = mkdtempSync(join(tmpdir(), 'imcodes-aidesk-agent-test-'));
    try {
      const agent = join(directory, AIDESK_MAIN_EXECUTABLE);
      buildAideskAgent(agent, floor);
      for (const arch of AIDESK_ARCHITECTURES) {
        const slice = join(directory, `slice-${arch}`);
        execFileSync('lipo', [agent, '-thin', arch, '-output', slice]);
        expect(machoMinimumSystemVersion(slice), arch).toBe(floor);
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, NATIVE_COMPILE_TEST_TIMEOUT_MS);

  it('carries the Computer Use executable, never the upstream bundle', () => {
    const source = readSource('scripts/build-aidesk-app.mjs');
    expect(AIDESK_COMPUTER_USE_EXECUTABLE).toBe('OpenComputerUse');
    // Nesting the upstream .app would put a second application, with its own
    // identifier and its own grants, inside ours -- the exact thing one
    // authorisation is meant to avoid.
    expect(source).toContain('Contents/MacOS');
    expect(source).toMatch(/expected exactly one \.app/u);
  });

  it('keeps the daemon out of the bundle', () => {
    // The daemon replaces its own executable on every self-upgrade. Inside a
    // signed bundle that breaks the seal, and the permissions granted to the
    // bundle can go with it -- so upgrades would cost the user their grants,
    // several times a day.
    const source = readSource('scripts/build-aidesk-app.mjs');
    expect(source).not.toContain('imcodes-node-macos');
  });

  it('pins the signing identity by fingerprint and hardens the runtime', () => {
    const source = readSource('scripts/build-aidesk-app.mjs');
    expect(source).toContain("'--options', 'runtime'");
    expect(source).toContain('must be a SHA-1 fingerprint');
    // Verified with `--deep`, or the nested signatures the order above exists
    // to protect would never be checked.
    expect(source).toContain("'--deep'");
    // A developer with no release identity must still get a runnable app.
    expect(source).toContain("args.push('--sign', '-')");
  });

  it('ships the bundled helper licence with the binary it covers', () => {
    // Open Computer Use is MIT, which allows everything done here -- copying,
    // re-signing under our certificate, redistributing -- on the single
    // condition that its copyright and permission notice accompany every copy.
    // The upstream .app carries no licence file, so extracting just the
    // executable would drop the notice; this is what puts it back.
    const source = readSource('scripts/build-aidesk-app.mjs');
    expect(AIDESK_THIRD_PARTY_LICENSE).toBe('LICENSE-open-computer-use.txt');
    expect(source).toContain("join(root, 'node_modules', 'open-computer-use', 'LICENSE')");
    // Read from the pinned package, never transcribed, so the notice always
    // belongs to the exact version being shipped.
    expect(source).not.toContain('MIT License\\n\\nCopyright');
    // And refused loudly rather than shipped without it.
    expect(source).toMatch(/must ship with the binary/u);
  });

  it('credits the upstream project where a reader will look', () => {
    const readme = readSource('README.md');
    expect(readme).toContain('open-codex-computer-use');
    expect(readme).toContain('MIT');
  });

  it('expects the team the runtime verifier demands', () => {
    // `verifyMacosComputerUseAppBundle` accepts the bundle only when the
    // signature names this team and a Developer ID authority.
    expect(MACOS_AIDESK_TEAM_ID).toBe('M675E26Q67');
  });
});

/**
 * The disk image is what the download button hands out. Everything asserted
 * here is a property a user would experience directly: whether the window can
 * be dragged from, and whether a first launch needs the network.
 */
describe('aiDesk disk image', () => {
  const source = readSource('scripts/build-aidesk-app.mjs');

  function withDmgPaths(check: (paths: { appPath: string; outPath: string }) => void) {
    const dir = mkdtempSync(join(tmpdir(), 'imcodes-test-aidesk-dmg-'));
    try {
      const appPath = join(dir, AIDESK_APP_NAME);
      mkdirSync(appPath);
      check({ appPath, outPath: join(dir, 'Resource busy.dmg') });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('removes partial images and retries resource-busy failures from hdiutil diagnostics', () => {
    withDmgPaths(({ appPath, outPath }) => {
      const busy = 'hdiutil: create failed - Resource busy';
      const failures = [
        Object.assign(new Error('command failed'), { stderr: Buffer.from(busy) }),
        Object.assign(new Error('command failed'), { stdout: busy }),
        new Error(busy),
      ];
      let attempts = 0;
      const sleep = vi.fn((_ms: number) => expect(existsSync(outPath)).toBe(false));
      const runCommand = (file: string) => {
        if (file !== '/usr/bin/hdiutil') return;
        expect(existsSync(outPath)).toBe(false);
        const failure = failures[attempts];
        attempts += 1;
        writeFileSync(outPath, failure ? 'partial' : 'complete');
        if (failure) throw failure;
      };

      expect(buildAideskDmg({ appPath, outPath }, { runCommand, sleep })).toBe(outPath);
      expect(attempts).toBe(4);
      expect(sleep.mock.calls).toEqual([[2000], [4000], [6000]]);
      expect(readFileSync(outPath)).toEqual(Buffer.from('complete'));
    });
  });

  it('rethrows the last resource-busy failure after four attempts', () => {
    withDmgPaths(({ appPath, outPath }) => {
      const sleep = vi.fn();
      let attempts = 0;
      const runCommand = (file: string) => {
        if (file !== '/usr/bin/hdiutil') return;
        attempts += 1;
        throw new Error(`Attempt ${attempts}\nhdiutil: create failed - Resource busy`);
      };

      expect(() => buildAideskDmg({ appPath, outPath }, { runCommand, sleep })).toThrow('Attempt 4');
      expect(attempts).toBe(4);
      expect(sleep).toHaveBeenCalledTimes(3);
    });
  });

  it('rethrows non-transient hdiutil failures without waiting', () => {
    withDmgPaths(({ appPath, outPath }) => {
      const sleep = vi.fn();
      const error = new Error(`Command failed: hdiutil create ${outPath}\nhdiutil: create failed - Permission denied`);
      const runCommand = vi.fn((file: string) => {
        if (file === '/usr/bin/hdiutil') throw error;
      });

      expect(() => buildAideskDmg({ appPath, outPath }, { runCommand, sleep })).toThrow(error);
      expect(runCommand.mock.calls.filter(([file]) => file === '/usr/bin/hdiutil')).toHaveLength(1);
      expect(sleep).not.toHaveBeenCalled();
    });
  });

  it('is a format that can carry its notarization ticket', () => {
    // UDZO is a UDIF image, which `stapler` accepts. A sparse or raw image
    // would notarize and then refuse the ticket, and the failure would be a
    // first launch that needs the network -- invisible until someone is
    // offline.
    expect(source).toContain("'-format', 'UDZO'");
    expect(macosArtifactSupportsStapling('/build/aiDesk.to-2026.9.1.dmg')).toBe(true);
  });

  it('gives the window something to drag into', () => {
    // Without the symlink the image is a puzzle: a lone app icon and nowhere
    // obvious to put it.
    expect(source).toContain("'/Applications'");
  });

  it('copies the app verbatim rather than resolving its symlinks', () => {
    // Dereferencing a symlink inside a signed bundle rewrites its contents,
    // and the seal then describes a bundle that no longer exists.
    expect(source).toContain('verbatimSymlinks: true');
  });

  it('signs the image itself, not only the app inside it', () => {
    // So a tampered download is refused before anything is mounted, rather
    // than at the moment the app is first launched.
    expect(source).toContain('export function signAideskDmg');
    expect(source).toContain('must be a SHA-1 fingerprint');
  });

  it('refuses to build an image around an app that is not there', () => {
    expect(source).toMatch(/app bundle not found/u);
  });
});

/**
 * The agent is compiled in more than one place (the release build, and the macOS tests that build and run the real agent). A source
 * added to the agent that one of them does not know about fails only at link time, and only on a Mac: `aidesk_fs_delegate.cc` once
 * broke the macOS CI job that way while every Linux run was green. These checks are platform independent.
 */
describe('the aiDesk agent has one list of sources', () => {
  const nativeDirectory = join('native', 'macos-remote-desktop');
  const IMPLEMENTATION_EXTENSIONS = ['.cc', '.mm', '.cpp', '.c', '.m'];
  const localIncludes = (file: string): string[] => [...readSource(file).matchAll(/^\s*#\s*include\s+"([^"]+)"/gmu)]
    .map((match) => join(dirname(file), match[1]!));

  it('lists existing files, and the compile arguments carry every one of them and every framework', () => {
    expect(AIDESK_AGENT_SOURCES.length).toBeGreaterThan(0);
    const args = aideskAgentCompileArgs({ arch: 'arm64', minimumSystemVersion: '12.3', outPath: '/out/agent' });
    for (const source of AIDESK_AGENT_SOURCES) {
      expect(existsSync(join(nativeDirectory, source)), source).toBe(true);
      expect(args.some((arg) => arg.endsWith(`/${source}`) || arg === join(nativeDirectory, source)), source).toBe(true);
    }
    for (const framework of AIDESK_AGENT_FRAMEWORKS) {
      expect(args.slice(args.indexOf('-framework')).join(' ')).toContain(`-framework ${framework}`);
    }
    for (const weakFramework of AIDESK_AGENT_WEAK_FRAMEWORKS) {
      expect(args.join(' ')).toContain(`-weak_framework ${weakFramework}`);
      expect(args.join(' ')).not.toContain(`-framework ${weakFramework}`);
    }
    expect(AIDESK_AGENT_FRAMEWORKS).toContain('ImageIO');
    expect(AIDESK_AGENT_WEAK_FRAMEWORKS).toContain('ScreenCaptureKit');
    expect(args.slice(-2)).toEqual(['-o', '/out/agent']);
  });

  it('lists the implementation of every header a listed source includes directly (a header with a .cc/.mm beside it is not header-only)', () => {
    // Direct includes only: a header reached through another header may declare things this agent never calls (value_types.h has a
    // .cc the agent does not link and does not need), so it cannot be told from a missing source without linking. The link itself
    // (the macOS status-client test) is the backstop for those.
    const listed = new Set(AIDESK_AGENT_SOURCES.map((source) => resolve(nativeDirectory, source)));
    const missing: string[] = [];
    for (const source of AIDESK_AGENT_SOURCES) {
      for (const included of localIncludes(join(nativeDirectory, source))) {
        if (!existsSync(included)) continue;
        const stem = included.replace(/\.[^./]+$/u, '');
        for (const extension of IMPLEMENTATION_EXTENSIONS) {
          const implementation = resolve(`${stem}${extension}`);
          if (existsSync(implementation) && !listed.has(implementation)) missing.push(`${source} includes ${included}, implemented in ${implementation}`);
        }
      }
    }
    expect(missing, 'add these to native/macos-remote-desktop/aidesk-agent-build.json').toEqual([]);
  });

  it('the tests that compile the agent use the release build\'s arguments, not a list of their own', () => {
    const source = readSource('test/node/macos-aidesk-status-client.test.ts');
    expect(source).toContain('aideskAgentCompileArgs(');
    expect(source).not.toMatch(/\.(?:mm|cc)['"]/u);
  });
});
