import { join, resolve } from 'node:path';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:net';
import { PassThrough, Writable } from 'node:stream';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { deflateSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { TIMELINE_HISTORY_ERROR_REASONS } from '../../shared/timeline-history-errors.js';
import { resolveLinuxDesktopSessionEnv } from '../../src/node/linux-desktop-session.js';
import {
  verifyMacosComputerUseExecutable,
} from '../../src/node/macos-computer-use.js';
import {
  browserExecutableCandidatesForTest,
  firstExistingBrowserForTest,
  browserAutomationEndpointForTest,
  browserAttachEndpointForTest,
  browserLaunchArgsForTest,
  buildLinuxKeyboardCommandArgsForTest,
  expandLinuxKeyboardSegmentsForTest,
  splitXdotoolTextByDelayTierForTest,
  xdotoolDelayMsForTextForTest,
  buildLinuxSmoothMouseMoveStepsForTest,
  buildLinuxXdotoolClickArgsForTest,
  buildWindowsFastPointerLaunchSpecForTest,
  buildMacosBrowserLaunchCommandForTest,
  browserCdpExceptionMessageForTest,
  browserSelectorScriptForTest,
  browserSnapshotPayloadForTest,
  boundComputerUseStateTextForTest,
  captureBrowserViewportForTest,
  checkX11WindowOcclusionForTest,
  compressImageBase64WithWindowsDrawingForTest,
  DirectInputFailure,
  evaluateBrowserExpressionForTest,
  getWindowsFastPointerScriptForTest,
  isFastWindowsCoordinatePointerActionForTest,
  isLinuxSnapBrowserWrapperForTest,
  isSoleMemberPrivateGroupForTest,
  linuxLocaleIsUtf8ForTest,
  macosDisclaimedTrampolineCandidatesForTest,
  normalizeBrowserUserAgent,
  normalizeComputerUseErrorForTest,
  normalizeOpenComputerUseParsedResult,
  openComputerUseCallArgs,
  openComputerUseBinaryIdentityForTest,
  openComputerUseCandidateBinariesForTest,
  openComputerUseEnv,
  parseFastWindowsPointerResponseForTest,
  parseMacosLsappinfoForegroundForTest,
  parseX11ClientListStackingForTest,
  parseXdotoolWindowGeometryShellForTest,
  resolveLinuxDesktopProtocolForTest,
  resolveLinuxUtf8LocaleOverrideForTest,
  resolveOpenComputerUseBinaryForCurrentProcessForTest,
  resolveOpenComputerUseBinaryForTest,
  resolveWindowRelativeClickForTest,
  runDirectLinuxClickForTest,
  runDirectLinuxTypeTextForTest,
  runFastWindowsPointerTypeTextViaSpawnForTest,
  selectLinuxKeyboardBackendForTest,
  selectOpenComputerUseBinaryForTest,
  setDirectClickPlatformOverrideForTest,
  setDirectCoordinateClickForTest,
  setDirectKeyboardTypeTextForTest,
  setLinuxExecRunnerOverrideForTest,
  setOcuMcpCallHookForTest,
  setWindowsFastPointerSpawnOverrideForTest,
  shouldUseDirectCoordinateClickForPlatformForTest,
  verifyMacosBrowserBinaryForTest,
  verifyOpenComputerUseBinaryForLaunchForTest,
  verifyTrustedMacosInputBinaryForTest,
} from '../../src/node/computer-use-runner.js';
import {
  buildBrowserUserAgentMetadata,
  findTrustedMacosBrowserSpec,
} from '../../shared/browser-cdp-config.js';
import {
  CONTROLLED_NODE_MACOS_APP_EXECUTABLE_PATH,
} from '../../shared/controlled-node-macos-app.js';
import {
  TIMELINE_HISTORY_ERROR_REASONS,
} from '../../shared/timeline-history-errors.js';

describe('computer use runner open-computer-use CLI', () => {
  it('bounds accessibility state by default and reports the exact omitted node count', () => {
    const tree = Array.from({ length: 260 }, (_, index) => `[${index}] button node ${index}`).join('\n');
    expect(boundComputerUseStateTextForTest(tree, {})).toEqual({
      text: `${Array.from({ length: 200 }, (_, index) => `[${index}] button node ${index}`).join('\n')}\ntruncated: 60 nodes omitted`,
      truncated: true,
      omittedNodes: 60,
    });
  });

  it('honors a smaller maxNodes state scope and preserves a complete untruncated tree', () => {
    expect(boundComputerUseStateTextForTest('one\ntwo\nthree', { maxNodes: 2 })).toEqual({
      text: 'one\ntwo\ntruncated: 1 nodes omitted',
      truncated: true,
      omittedNodes: 1,
    });
    expect(boundComputerUseStateTextForTest('one\ntwo', { maxNodes: 2 })).toEqual({
      text: 'one\ntwo', truncated: false, omittedNodes: 0,
    });
    const oversizedNode = boundComputerUseStateTextForTest('x'.repeat(64 * 1024), {});
    expect(oversizedNode).toMatchObject({ truncated: true, omittedNodes: 1 });
    expect(Buffer.byteLength(oversizedNode.text, 'utf8')).toBeLessThanOrEqual(48 * 1024);
    expect(oversizedNode.text).toContain('truncated: 1 nodes omitted');
  });

  it('applies state bounds to get_app_state and action includeState results', async () => {
    const tree = Array.from({ length: 205 }, (_, index) => `[${index}] item`).join('\n');
    const state = await normalizeOpenComputerUseParsedResult('get_app_state', { app: 'chrome' }, {
      content: [{ type: 'text', text: tree }],
    });
    expect(state.truncated).toBe(true);
    expect(state.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('truncated: 5 nodes omitted') });

    const click = await normalizeOpenComputerUseParsedResult('click', {
      app: 'chrome', element_index: '1', includeState: true, maxNodes: 3,
    }, { content: [{ type: 'text', text: 'one\ntwo\nthree\nfour' }] });
    expect(click).toMatchObject({
      truncated: true,
      content: [{ type: 'text', text: 'one\ntwo\nthree\ntruncated: 1 nodes omitted' }],
    });

    const splitTree = await normalizeOpenComputerUseParsedResult('get_app_state', { app: 'chrome' }, {
      content: [
        { type: 'text', text: Array.from({ length: 150 }, (_, index) => `first-${index}`).join('\n') },
        { type: 'text', text: Array.from({ length: 100 }, (_, index) => `second-${index}`).join('\n') },
      ],
    });
    expect(splitTree.content).toHaveLength(1);
    expect(splitTree.content[0]).toMatchObject({
      type: 'text', text: expect.stringContaining('truncated: 50 nodes omitted'),
    });
  });

  it('forwards bounded get_app_state collection controls without leaking wrapper-only keys', () => {
    expect(openComputerUseCallArgs('get_app_state', '{"app":"chrome"}'))
      .toEqual(['call', 'get_app_state', '--args', JSON.stringify({
        app: 'chrome', text_limit: 1_000, max_tree_nodes: 200, max_tree_depth: 64,
      })]);
    expect(openComputerUseCallArgs('get_app_state', '{"app":"chrome","maxNodes":25,"maxDepth":4}'))
      .toEqual(['call', 'get_app_state', '--args', JSON.stringify({
        app: 'chrome', text_limit: 1_000, max_tree_nodes: 25, max_tree_depth: 4,
      })]);
  });

  it('maps the explicit accessibility_tree verb to the signed helper tree API', () => {
    expect(openComputerUseCallArgs('accessibility_tree', '{"app":"Finder","maxNodes":25,"maxDepth":4}'))
      .toEqual(['call', 'get_app_state', '--args', JSON.stringify({
        app: 'Finder', text_limit: 1_000, max_tree_nodes: 25, max_tree_depth: 4,
      })]);
  });

  it('normalizes accessibility_tree content with the same bounded tree protection', async () => {
    const tree = Array.from({ length: 205 }, (_, index) => `[${index}] button item`).join('\n');
    const state = await normalizeOpenComputerUseParsedResult('accessibility_tree', { app: 'Finder' }, {
      content: [{ type: 'text', text: tree }],
    });
    expect(state.isError).toBe(false);
    expect(state.truncated).toBe(true);
    expect(state.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('truncated: 5 nodes omitted') });
  });

  it('invalidates the long-lived MCP helper when the sidecar bytes are replaced in place', () => {
    const path = 'C:\\ProgramData\\imcodes-node\\computer-use-helper\\open-computer-use.exe';
    const before = openComputerUseBinaryIdentityForTest(path, { size: 10, mtimeMs: 100, ino: 1 });
    const after = openComputerUseBinaryIdentityForTest(path, { size: 11, mtimeMs: 101, ino: 1 });
    expect(after).not.toBe(before);
    expect(openComputerUseBinaryIdentityForTest(path, null)).toBe(path);
  });

  it('uses the supported JSON argument form without unsupported timeout flags', () => {
    expect(openComputerUseCallArgs('list_apps', '{}')).toEqual(['call', 'list_apps', '--args', '{}']);
  });

  it('preflights coordinate GUI actions but does not forward internal return options', () => {
    expect(openComputerUseCallArgs('click', '{"app":"explorer","x":225,"y":385,"clicks":2,"includeImage":true,"includeState":true,"imageQuality":40}')).toEqual([
      'call',
      '--calls',
      JSON.stringify([
        { tool: 'get_app_state', args: { app: 'explorer', text_limit: 1_000, max_tree_nodes: 1_500, max_tree_depth: 80 } },
        { tool: 'click', args: { app: 'explorer', x: 225, y: 385, clicks: 2 } },
      ]),
    ]);
  });

  it('keeps drag duration internal to the Windows pointer wrapper', () => {
    expect(openComputerUseCallArgs('drag', '{"app":"explorer","from_x":10,"from_y":20,"to_x":30,"to_y":40,"duration_ms":4000}')).toEqual([
      'call',
      '--calls',
      JSON.stringify([
        { tool: 'get_app_state', args: { app: 'explorer', text_limit: 1_000, max_tree_nodes: 1_500, max_tree_depth: 80 } },
        { tool: 'drag', args: { app: 'explorer', from_x: 10, from_y: 20, to_x: 30, to_y: 40 } },
      ]),
    ]);
  });

  it('preflights element-index GUI actions in one process so element indexes are valid', () => {
    expect(openComputerUseCallArgs('set_value', '{"app":"msedge","element_index":"18","value":"about:blank"}')).toEqual([
      'call',
      '--calls',
      JSON.stringify([
        { tool: 'get_app_state', args: { app: 'msedge', text_limit: 1_000, max_tree_nodes: 1_500, max_tree_depth: 80 } },
        { tool: 'set_value', args: { app: 'msedge', element_index: '18', value: 'about:blank' } },
      ]),
    ]);
  });


  it('omits action state and image content by default while keeping a concise success result', async () => {
    const result = await normalizeOpenComputerUseParsedResult('click', { app: 'chrome', x: 1, y: 2 }, {
      content: [
        { type: 'text', text: 'App=chrome\\nvery large accessibility tree' },
        { type: 'image', data: 'ZmFrZQ==', mimeType: 'image/png' },
      ],
    });
    expect(result).toMatchObject({
      isError: false,
      content: [{ type: 'text', text: 'click completed' }],
    });
  });

  it('returns action state only when explicitly requested', async () => {
    const result = await normalizeOpenComputerUseParsedResult('click', { app: 'chrome', x: 1, y: 2, includeState: true }, {
      content: [{ type: 'text', text: 'App=chrome\\nstate tree' }],
    });
    expect(result).toMatchObject({
      isError: false,
      content: [{ type: 'text', text: 'App=chrome\\nstate tree' }],
    });
  });



  it('searches packaged daemon and sidecar helper locations before PATH fallback', () => {
    const previousExe = process.env.IMCODES_COMPUTER_USE_EXE;
    const previousDir = process.env.IMCODES_COMPUTER_USE_HELPER_DIR;
    delete process.env.IMCODES_COMPUTER_USE_EXE;
    const fakeHelperDir = resolve('/tmp/imcodes-helper-env');
    process.env.IMCODES_COMPUTER_USE_HELPER_DIR = fakeHelperDir;
    try {
      const fakeModulePath = resolve('/tmp/imcodes-fixture/dist/src/node/computer-use-runner.js');
      const fakeDistRoot = resolve('/tmp/imcodes-fixture/dist');
      const candidates = openComputerUseCandidateBinariesForTest(fakeModulePath);
      expect(candidates[0]).toContain(fakeHelperDir);
      expect(candidates.some((candidate) => candidate.startsWith(resolve(fakeDistRoot, 'computer-use-helper')))).toBe(true);
      expect(candidates.some((candidate) => candidate === 'open-computer-use' || candidate === 'open-computer-use.exe')).toBe(true);
    } finally {
      if (previousExe === undefined) delete process.env.IMCODES_COMPUTER_USE_EXE;
      else process.env.IMCODES_COMPUTER_USE_EXE = previousExe;
      if (previousDir === undefined) delete process.env.IMCODES_COMPUTER_USE_HELPER_DIR;
      else process.env.IMCODES_COMPUTER_USE_HELPER_DIR = previousDir;
    }
  });

  it('resolves the signed packaged macOS app from the module layout when PATH has no helper', async () => {
    const packaged = resolve('/tmp/imcodes-fixture/dist/computer-use-helper/darwin-arm64/Open Computer Use.app/Contents/MacOS/OpenComputerUse');
    const verify = vi.fn(async (candidate: string) => candidate === packaged);

    await expect(resolveOpenComputerUseBinaryForTest({
      platform: 'darwin',
      arch: 'arm64',
      moduleFilePath: resolve('/tmp/imcodes-fixture/dist/src/node/computer-use-runner.js'),
      entryFilePath: resolve('/tmp/unrelated/imcodes'),
      env: { PATH: '/usr/bin:/bin' },
      cwd: '/tmp/unrelated',
      fileExists: async (candidate) => candidate === packaged,
      verifyTrustedArtifact: verify,
    })).resolves.toBe(packaged);
    expect(verify).toHaveBeenCalledWith(packaged);
  });

  it('wires the running entry location into production resolution instead of relying on cwd or PATH', async () => {
    const packaged = resolve('dist/computer-use-helper/darwin-arm64/Open Computer Use.app/Contents/MacOS/OpenComputerUse');
    const exists = vi.fn(async (candidate: string) => candidate === packaged);
    const verify = vi.fn(async (candidate: string) => exists(candidate));

    const selected = await resolveOpenComputerUseBinaryForCurrentProcessForTest({
      platform: 'darwin',
      arch: 'arm64',
      entryFilePath: resolve('dist/src/index.js'),
      env: { PATH: '/usr/bin:/bin' },
      cwd: '/tmp/unrelated',
      fileExists: exists,
      verifyTrustedArtifact: verify,
    });
    expect(selected).toBe(packaged);
  });

  it('resolves the signed Windows sidecar in a CJS/SEA build where import.meta.url is unavailable', async () => {
    const packaged = 'C:\\ProgramData\\imcodes-node\\computer-use-helper\\open-computer-use.exe';
    const selected = await resolveOpenComputerUseBinaryForCurrentProcessForTest({
      platform: 'win32',
      arch: 'x64',
      entryFilePath: 'C:\\Program Files\\imcodes-node\\imcodes-node.exe',
      env: { PATH: 'C:\\Windows\\System32' },
      cwd: 'C:\\Program Files\\imcodes-node',
      fileExists: async (candidate) => candidate === packaged,
      verifyTrustedArtifact: async (candidate) => candidate === packaged,
    });
    expect(selected).toBe(packaged);
  });

  it('uses the verified persistent macOS runtime after restart without PATH fallback', async () => {
    const runtime = '/Library/Application Support/imcodes-node-computer-use/Open Computer Use.app/Contents/MacOS/OpenComputerUse';
    const verify = vi.fn(async (candidate: string) => candidate === runtime);
    const options = {
      platform: 'darwin' as const,
      arch: 'arm64',
      moduleFilePath: resolve('/tmp/missing/dist/src/node/computer-use-runner.js'),
      entryFilePath: resolve('/tmp/missing/imcodes'),
      env: { PATH: '/usr/bin:/bin' },
      cwd: '/tmp/missing',
      fileExists: async (candidate: string) => candidate === runtime,
      verifyTrustedArtifact: verify,
    };

    await expect(resolveOpenComputerUseBinaryForTest(options)).resolves.toBe(runtime);
    await expect(resolveOpenComputerUseBinaryForTest(options)).resolves.toBe(runtime);
    expect(verify).toHaveBeenCalledTimes(2);
  });

  it('fails with a typed actionable macOS error when packaged candidates are missing or corrupt', async () => {
    const app = resolve('/tmp/imcodes-fixture/dist/computer-use-helper/darwin-arm64/Open Computer Use.app/Contents/MacOS/OpenComputerUse');
    const base = {
      platform: 'darwin' as const,
      arch: 'arm64',
      moduleFilePath: resolve('/tmp/imcodes-fixture/dist/src/node/computer-use-runner.js'),
      entryFilePath: resolve('/tmp/unrelated/imcodes'),
      env: { PATH: '/usr/bin:/bin' },
      cwd: '/tmp/unrelated',
    };
    await expect(resolveOpenComputerUseBinaryForTest({
      ...base,
      fileExists: async () => false,
      verifyTrustedArtifact: async () => true,
    })).rejects.toThrow('signed_macos_open_computer_use_helper_unavailable');
    await expect(resolveOpenComputerUseBinaryForTest({
      ...base,
      fileExists: async (candidate) => candidate === app,
      verifyTrustedArtifact: async () => false,
    })).rejects.toThrow('signed_macos_open_computer_use_helper_unavailable');
  });

  it('re-verifies the selected macOS app at every helper process start', async () => {
    const binary = '/signed/Open Computer Use.app/Contents/MacOS/OpenComputerUse';
    const verify = vi.fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('signature changed'));

    await expect(verifyOpenComputerUseBinaryForLaunchForTest(binary, 'darwin', verify))
      .resolves.toBeUndefined();
    await expect(verifyOpenComputerUseBinaryForLaunchForTest(binary, 'darwin', verify))
      .rejects.toThrow('signature changed');
    expect(verify).toHaveBeenCalledTimes(2);
  });

  it('rejects IMCODES_COMPUTER_USE_EXE direct Contents/Helpers bypasses and wrong-OS overrides while keeping aidesk-agent and Darwin >= 23 standalone app', async () => {
    const root = mkdtempSync(join(tmpdir(), 'imcodes-ocu-runner-override-'));
    try {
      const aiDeskApp = join(root, 'aiDesk.to by IM.codes.app');
      const aiDeskAgent = join(aiDeskApp, 'Contents', 'MacOS', 'aidesk-agent');
      const helperOfficial = join(aiDeskApp, 'Contents', 'Helpers', 'OpenComputerUse');
      const helperLegacy = join(aiDeskApp, 'Contents', 'Helpers', 'OpenComputerUseLegacy');
      const standaloneApp = join(root, 'Open Computer Use.app');
      const standaloneBin = join(standaloneApp, 'Contents', 'MacOS', 'OpenComputerUse');
      for (const dir of [join(aiDeskApp, 'Contents', 'MacOS'), join(aiDeskApp, 'Contents', 'Helpers'), join(standaloneApp, 'Contents', 'MacOS')]) {
        mkdirSync(dir, { recursive: true });
      }
      for (const file of [aiDeskAgent, helperOfficial, helperLegacy, standaloneBin]) {
        writeFileSync(file, 'bin');
      }

      const verifyForRelease = (darwinRelease: string) => async (candidate: string) => {
        try {
          await verifyMacosComputerUseExecutable(candidate, async () => {}, darwinRelease);
          return true;
        } catch {
          return false;
        }
      };
      const common = {
        platform: 'darwin' as const,
        arch: 'arm64',
        moduleFilePath: join(root, 'missing', 'computer-use-runner.js'),
        entryFilePath: join(root, 'missing', 'imcodes'),
        cwd: root,
        fileExists: async (candidate: string) => candidate.startsWith(root) && existsSync(candidate),
      };

      // Direct Contents/Helpers/* overrides are rejected on both Darwin 21 and Darwin 23
      await expect(resolveOpenComputerUseBinaryForTest({
        ...common,
        env: { IMCODES_COMPUTER_USE_EXE: helperOfficial, PATH: '/usr/bin' },
        verifyTrustedArtifact: verifyForRelease('21.6.0'),
      })).rejects.toThrow('signed_macos_open_computer_use_helper_unavailable');
      await expect(resolveOpenComputerUseBinaryForTest({
        ...common,
        env: { IMCODES_COMPUTER_USE_EXE: helperLegacy, PATH: '/usr/bin' },
        verifyTrustedArtifact: verifyForRelease('23.0.0'),
      })).rejects.toThrow('signed_macos_open_computer_use_helper_unavailable');

      // Standalone Open Computer Use.app is rejected on Darwin 21 but accepted on Darwin >= 23
      await expect(resolveOpenComputerUseBinaryForTest({
        ...common,
        env: { IMCODES_COMPUTER_USE_EXE: standaloneBin, PATH: '/usr/bin' },
        verifyTrustedArtifact: verifyForRelease('21.6.0'),
      })).rejects.toThrow('signed_macos_open_computer_use_helper_unavailable');
      await expect(resolveOpenComputerUseBinaryForTest({
        ...common,
        env: { IMCODES_COMPUTER_USE_EXE: standaloneBin, PATH: '/usr/bin' },
        verifyTrustedArtifact: verifyForRelease('23.0.0'),
      })).resolves.toBe(standaloneBin);

      // Canonical aidesk-agent dispatcher succeeds on both Darwin 21 and Darwin 23
      await expect(resolveOpenComputerUseBinaryForTest({
        ...common,
        env: { IMCODES_COMPUTER_USE_EXE: aiDeskAgent, PATH: '/usr/bin' },
        verifyTrustedArtifact: verifyForRelease('21.6.0'),
      })).resolves.toBe(aiDeskAgent);
      await expect(resolveOpenComputerUseBinaryForTest({
        ...common,
        env: { IMCODES_COMPUTER_USE_EXE: aiDeskAgent, PATH: '/usr/bin' },
        verifyTrustedArtifact: verifyForRelease('23.0.0'),
      })).resolves.toBe(aiDeskAgent);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('production Windows selection rejects PATH and unsigned helpers before choosing the anchored candidate', async () => {
    const exists = vi.fn(async (path: string) => path !== 'C:\\missing.exe');
    const verify = vi.fn(async (path: string) => path === 'C:\\signed.exe');
    await expect(selectOpenComputerUseBinaryForTest([
      'open-computer-use.exe',
      'C:\\missing.exe',
      'C:\\tampered.exe',
      'C:\\signed.exe',
    ], {
      requireReleaseSignature: true,
      fileExists: exists,
      verifySignature: verify,
    })).resolves.toBe('C:\\signed.exe');
    expect(verify).toHaveBeenCalledWith('C:\\tampered.exe');
    expect(verify).toHaveBeenCalledWith('C:\\signed.exe');
    expect(verify).not.toHaveBeenCalledWith('open-computer-use.exe');
  });

  it('production Windows selection fails closed when no helper has the release signer', async () => {
    await expect(selectOpenComputerUseBinaryForTest(['C:\\tampered.exe', 'open-computer-use.exe'], {
      requireReleaseSignature: true,
      fileExists: async () => true,
      verifySignature: async () => false,
    })).rejects.toThrow('signed_open_computer_use_helper_unavailable');
  });

  it('enables the Windows text fallback only for type_text on Windows', () => {
    expect(openComputerUseEnv('type_text', { PATH: 'x' }, 'win32')).toMatchObject({
      PATH: 'x',
      OPEN_COMPUTER_USE_WINDOWS_ALLOW_UIA_TEXT_FALLBACK: '1',
    });
    expect(openComputerUseEnv('click', { PATH: 'x' }, 'win32')).toBeUndefined();
    expect(openComputerUseEnv('type_text', { PATH: 'x' }, 'darwin')).toBeUndefined();
  });

  it('turns the typed macOS helper failure into an actionable unavailable state', () => {
    expect(normalizeComputerUseErrorForTest(
      'list_apps',
      'signed_macos_open_computer_use_helper_unavailable',
      'darwin',
    ).error).toContain('signed Open Computer Use app is unavailable');
  });

  it('turns a missing Linux Open Computer Use helper into an actionable desktop-only state', () => {
    const result = normalizeComputerUseErrorForTest('list_apps', 'spawn open-computer-use ENOENT', 'linux');
    expect(result.error).toContain('Open Computer Use helper is not installed');
    expect(result.error).toContain('browser_* tools');
    expect(result.error).not.toContain('ENOENT');
  });

  it('turns missing Linux active desktop session into an actionable accessibility error', () => {
    const errorText = 'Traceback (most recent call last):\n  File "runtime.py", line 66, in require_desktop_session\nRuntimeError: Linux runtime requires an active desktop session; missing XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS';
    const result = normalizeComputerUseErrorForTest('list_apps', errorText, 'linux');
    expect(result.error).toContain('missing AT-SPI accessibility support or a graphical desktop session');
    expect(result.error).toContain('browser_* tool');
    expect(result.error).not.toContain('RuntimeError');
  });

  it('dereferences symlinks in entryFilePath candidate binary discovery', () => {
    const tempDir = realpathSync(mkdtempSync(join(tmpdir(), 'symlink-candidate-test-')));
    try {
      const realDir = join(tempDir, 'lib', 'dist', 'src');
      mkdirSync(realDir, { recursive: true });
      const targetScript = join(realDir, 'index.js');
      writeFileSync(targetScript, '');
      const symlinkScript = join(tempDir, 'imcodes-symlink');
      symlinkSync(targetScript, symlinkScript);

      const candidates = openComputerUseCandidateBinariesForTest(undefined, symlinkScript, 'linux', 'x64');
      const expectedHelper = resolve(tempDir, 'lib', 'dist', 'computer-use-helper', 'linux-x64', 'open-computer-use');
      expect(candidates).toContain(expectedHelper);
      expect(candidates).toContain('/opt/imcodes/computer-use-helper/open-computer-use');
      expect(candidates).toContain('/opt/imcodes/computer-use-helper/linux-x64/open-computer-use');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('makes Windows fast coordinate pointer actions per-monitor DPI-aware before geometry calls', () => {
    const source = readFileSync('src/node/computer-use-runner.ts', 'utf8');
    const setAwareness = source.indexOf('[void][ImcodesFastPointer]::SetProcessDpiAwareness(2)');
    const ready = source.indexOf('[Console]::Out.WriteLine(\'{"ready":true}\')');
    const windowRectUse = source.indexOf('[ImcodesFastPointer]::GetWindowRect($p.MainWindowHandle');

    expect(source).toContain('[DllImport("shcore.dll")] public static extern int SetProcessDpiAwareness(int awareness);');
    expect(setAwareness).toBeGreaterThan(-1);
    expect(setAwareness).toBeLessThan(ready);
    expect(setAwareness).toBeLessThan(windowRectUse);
    expect(source).toContain("action: 'drag'");
    expect(source).toContain("if ([string]$payload.action -eq 'drag')");
    expect(source).toContain('[ImcodesFastPointer]::SetCursorPos($x, $y)');
    expect(source).toContain('[ImcodesFastPointer]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)');
    expect(source).toContain('$stepDelayMs = [int][Math]::Max(1, [Math]::Round($durationMs / $steps))');
    expect(isFastWindowsCoordinatePointerActionForTest('drag', {
      app: 'TabFlow64',
      from_x: 500,
      from_y: 437,
      to_x: 500,
      to_y: 395,
      duration_ms: 4000,
    }, 'win32')).toBe(true);
    expect(isFastWindowsCoordinatePointerActionForTest('drag', {
      app: 'TabFlow64',
      from_x: 500,
      from_y: 437,
      to_x: 500,
      to_y: 395,
      includeState: true,
    }, 'win32')).toBe(true);
  });

  it('selects browser executables across Windows, macOS, and Linux with channel filtering', () => {
    expect(browserExecutableCandidatesForTest({}, 'win32').join('\n')).toContain('msedge.exe');
    expect(browserExecutableCandidatesForTest({}, 'darwin').join('\n')).toContain('Google Chrome.app');
    expect(browserExecutableCandidatesForTest({}, 'linux')).toEqual(expect.arrayContaining(['google-chrome', 'chromium', 'microsoft-edge']));
    expect(browserExecutableCandidatesForTest({ channel: 'chromium' }, 'linux')).toEqual(expect.arrayContaining(['chromium-browser', 'chromium']));
    expect(browserExecutableCandidatesForTest({ channel: 'chromium' }, 'linux')).not.toContain('google-chrome');
  });

  it('falls back to trusted same-UID Playwright Chromium on Linux and rejects untrusted caches and Snap wrappers', async () => {
    const sandbox = mkdtempSync(join(tmpdir(), 'imcodes-pw-browser-'));
    try {
      const pwHome = join(sandbox, 'dev-home', '.cache', 'ms-playwright');
      const customPw = join(sandbox, 'custom-pw');
      const otherAccountPw = join(sandbox, 'other-account', '.cache', 'ms-playwright');

      const rev999 = join(pwHome, 'chromium-999', 'chrome-linux64', 'chrome');
      const rev1243Legacy = join(pwHome, 'chromium-1243', 'chrome-linux', 'chrome');
      const rev1255 = join(pwHome, 'chromium-1255', 'chrome-linux64', 'chrome');
      const rev1300NonExec = join(customPw, 'chromium-1300', 'chrome-linux64', 'chrome');
      const rev1350EmptyDir = join(customPw, 'chromium-1350', 'chrome-linux64');
      const rev1999OtherAccount = join(otherAccountPw, 'chromium-1999', 'chrome-linux64', 'chrome');

      for (const file of [rev999, rev1243Legacy, rev1255, rev1300NonExec, rev1999OtherAccount]) {
        mkdirSync(join(file, '..'), { recursive: true });
        writeFileSync(file, '#!/bin/sh\nexit 0\n');
      }
      mkdirSync(rev1350EmptyDir, { recursive: true });
      chmodSync(rev999, 0o755);
      chmodSync(rev1243Legacy, 0o755);
      chmodSync(rev1255, 0o755);
      chmodSync(rev1300NonExec, 0o644); // Incomplete/non-executable must be skipped.
      chmodSync(rev1999OtherAccount, 0o755);

      const sysBinDir = join(sandbox, 'sys-bin');
      mkdirSync(sysBinDir, { recursive: true });
      const validNativeChrome = join(sysBinDir, 'google-chrome');
      writeFileSync(validNativeChrome, '#!/bin/sh\nexit 0\n');
      chmodSync(validNativeChrome, 0o755);
      const nonExecChrome = join(sysBinDir, 'non-exec-chrome');
      writeFileSync(nonExecChrome, '#!/bin/sh\nexit 0\n');
      chmodSync(nonExecChrome, 0o644);
      const dirAsBrowser = join(sysBinDir, 'dir-chrome');
      mkdirSync(dirAsBrowser, { recursive: true });
      const snapWrapper = join(sysBinDir, 'chromium-browser');
      writeFileSync(snapWrapper, '#!/bin/sh\necho "Requires the chromium snap" >&2\nexec /snap/bin/chromium "$@"\n');
      chmodSync(snapWrapper, 0o755);
      const snapSymlink = join(sysBinDir, 'chromium-snap-link');
      symlinkSync('/usr/bin/snap', snapSymlink);

      // Hermetic in-sandbox executable Snap fixtures that run on both macOS and Linux:
      // 1) single-hop symlink to an executable named `snap` (even without script markers),
      // 2) multi-hop relative symlink passing through `snap` to a final binary whose basename is NOT `snap`.
      const snapBinDir = join(sandbox, 'snap-bin');
      const realSnapdDir = join(sandbox, 'real-bin');
      mkdirSync(snapBinDir, { recursive: true });
      mkdirSync(realSnapdDir, { recursive: true });
      const standaloneSnapExe = join(realSnapdDir, 'snap');
      writeFileSync(standaloneSnapExe, Buffer.alloc(40 * 1024, 0x41));
      chmodSync(standaloneSnapExe, 0o755);
      const singleHopSnapLink = join(sysBinDir, 'chromium-sandbox-snap-link');
      symlinkSync(standaloneSnapExe, singleHopSnapLink);

      const renamedSnapdTarget = join(realSnapdDir, 'renamed-snapd-bin');
      writeFileSync(renamedSnapdTarget, Buffer.alloc(40 * 1024, 0x42));
      chmodSync(renamedSnapdTarget, 0o755);
      const intermediateSnapHop = join(snapBinDir, 'snap');
      symlinkSync('../real-bin/renamed-snapd-bin', intermediateSnapHop);
      const chainedSnapLink = join(sysBinDir, 'chromium-chained-snap-link');
      symlinkSync('../snap-bin/snap', chainedSnapLink);

      // Non-Snap browser reached via symlink (`opt/google/chrome/chrome`) must remain usable.
      const realChromeDir = join(sandbox, 'opt', 'google', 'chrome');
      mkdirSync(realChromeDir, { recursive: true });
      const realChromeExe = join(realChromeDir, 'chrome');
      writeFileSync(realChromeExe, '#!/bin/sh\nexit 0\n');
      chmodSync(realChromeExe, 0o755);
      const symlinkedRealChrome = join(sysBinDir, 'google-chrome-link');
      symlinkSync('../opt/google/chrome/chrome', symlinkedRealChrome);

      // Dangling symlink must be rejected cleanly without blocking fallback.
      const danglingChrome = join(sysBinDir, 'dangling-chrome');
      symlinkSync(join(sandbox, 'missing-chrome'), danglingChrome);

      // Directory symlink alias + relative `../` target must resolve against the real parent directory:
      // `bin -> pkg/bin`; `pkg/bin/chromium -> ../wrappers/chromium`; `pkg/wrappers/chromium -> snap -> renamed-binary`.
      const pkgDir = join(sandbox, 'pkg');
      const pkgBinDir = join(pkgDir, 'bin');
      const pkgWrappersDir = join(pkgDir, 'wrappers');
      mkdirSync(pkgBinDir, { recursive: true });
      mkdirSync(pkgWrappersDir, { recursive: true });
      const pkgRenamedBinary = join(pkgWrappersDir, 'renamed-binary');
      writeFileSync(pkgRenamedBinary, Buffer.alloc(40 * 1024, 0x43));
      chmodSync(pkgRenamedBinary, 0o755);
      symlinkSync('renamed-binary', join(pkgWrappersDir, 'snap'));
      symlinkSync('snap', join(pkgWrappersDir, 'chromium'));
      const directPkgChromium = join(pkgBinDir, 'chromium');
      symlinkSync('../wrappers/chromium', directPkgChromium);
      const aliasedBinDir = join(sandbox, 'bin');
      symlinkSync('pkg/bin', aliasedBinDir);
      const aliasedPkgChromium = join(aliasedBinDir, 'chromium');

      // Positive counterpart: directory alias + `../` target to a real non-Snap browser remains usable.
      const pkgRealChrome = join(pkgWrappersDir, 'real-chrome');
      writeFileSync(pkgRealChrome, '#!/bin/sh\nexit 0\n');
      chmodSync(pkgRealChrome, 0o755);
      symlinkSync('../wrappers/real-chrome', join(pkgBinDir, 'google-chrome'));
      const aliasedRealChrome = join(aliasedBinDir, 'google-chrome');

      // Internal directory symlink + `..` inside readlink target (and start path):
      // `current-bin -> pkg/bin`; `via-internal-alias -> current-bin/../wrappers/chromium` -> `snap -> renamed-binary`.
      symlinkSync('pkg/bin', join(sandbox, 'current-bin'));
      const internalAliasSnapChromium = join(sandbox, 'via-internal-alias-chromium');
      symlinkSync('current-bin/../wrappers/chromium', internalAliasSnapChromium);
      const internalAliasStartPath = `${sandbox}/current-bin/../wrappers/chromium`;
      const internalAliasRealChrome = join(sandbox, 'via-internal-alias-chrome');
      symlinkSync('current-bin/../wrappers/real-chrome', internalAliasRealChrome);

      const noSystem = {
        platform: 'linux' as const,
        homeDir: join(sandbox, 'dev-home'),
        env: { PLAYWRIGHT_BROWSERS_PATH: customPw },
        pathExists: async () => false,
        whichCommand: async () => null,
      };

      // 1. Numeric revision comparison picks same-UID 1255 over 1243, 999, non-exec 1300, and empty 1350.
      //    Unconfigured other-account /home/* dirs are never scanned or preferred even at higher revision 1999.
      await expect(firstExistingBrowserForTest({}, noSystem)).resolves.toBe(realpathSync(rev1255));
      await expect(firstExistingBrowserForTest({ channel: 'chromium' }, noSystem)).resolves.toBe(realpathSync(rev1255));

      // Older chrome-linux/chrome layout is supported when chrome-linux64 is absent.
      rmSync(join(pwHome, 'chromium-1255'), { recursive: true, force: true });
      await expect(firstExistingBrowserForTest({}, noSystem)).resolves.toBe(realpathSync(rev1243Legacy));

      // 2. Trust boundary checks: other-UID process (e.g. root UID 0) must reject files owned by current non-root UID.
      if (process.getuid && process.getuid() !== 0) {
        await expect(firstExistingBrowserForTest({}, {
          ...noSystem,
          uid: 0,
        })).rejects.toThrow('browser_executable_not_found');
        await expect(firstExistingBrowserForTest({}, {
          ...noSystem,
          uid: process.getuid() + 1,
        })).rejects.toThrow('browser_executable_not_found');
      }

      // Writable ancestor / writable dir / escaping symlink in higher revision must be rejected in favor of valid lower revision.
      const writableParent = join(sandbox, 'writable-parent');
      const writableRoot = join(writableParent, 'ms-playwright');
      const writableRev1500 = join(writableRoot, 'chromium-1500', 'chrome-linux64', 'chrome');
      mkdirSync(join(writableRev1500, '..'), { recursive: true });
      writeFileSync(writableRev1500, '#!/bin/sh\nexit 0\n');
      chmodSync(writableRev1500, 0o755);
      chmodSync(writableParent, 0o777);
      try {
        await expect(firstExistingBrowserForTest({}, {
          ...noSystem,
          env: { PLAYWRIGHT_BROWSERS_PATH: writableRoot },
        })).resolves.toBe(realpathSync(rev1243Legacy));

        chmodSync(writableParent, 0o755);
        await expect(firstExistingBrowserForTest({}, {
          ...noSystem,
          env: { PLAYWRIGHT_BROWSERS_PATH: writableRoot },
        })).resolves.toBe(realpathSync(writableRev1500));

        chmodSync(writableRev1500, 0o777);
        await expect(firstExistingBrowserForTest({}, {
          ...noSystem,
          env: { PLAYWRIGHT_BROWSERS_PATH: writableRoot },
        })).resolves.toBe(realpathSync(rev1243Legacy));
      } finally {
        chmodSync(writableParent, 0o755);
      }

      // Escaping symlink inside Playwright cache must be rejected.
      const outsideExe = join(sandbox, 'outside-chrome');
      writeFileSync(outsideExe, '#!/bin/sh\nexit 0\n');
      chmodSync(outsideExe, 0o755);
      const escapeDir = join(customPw, 'chromium-1600', 'chrome-linux64');
      mkdirSync(escapeDir, { recursive: true });
      symlinkSync(outsideExe, join(escapeDir, 'chrome'));
      await expect(firstExistingBrowserForTest({}, noSystem)).resolves.toBe(realpathSync(rev1243Legacy));

      // Cache root symlink alias returns the verified canonical realpath (not unverified alias), and enforces trust on both.
      const managedCache = join(sandbox, 'managed-cache');
      const managedRev1700 = join(managedCache, 'chromium-1700', 'chrome-linux64', 'chrome');
      mkdirSync(join(managedRev1700, '..'), { recursive: true });
      writeFileSync(managedRev1700, '#!/bin/sh\nexit 0\n');
      chmodSync(managedRev1700, 0o755);
      const cacheLink = join(sandbox, 'cache-link');
      symlinkSync(managedCache, cacheLink);
      const canonicalManagedExe = realpathSync(managedRev1700);
      await expect(firstExistingBrowserForTest({}, {
        ...noSystem,
        env: { PLAYWRIGHT_BROWSERS_PATH: cacheLink },
      })).resolves.toBe(canonicalManagedExe);

      // Relative PLAYWRIGHT_BROWSERS_PATH (e.g. ./managed-cache or ../untrusted) resolves against cwd and stays trust-checked.
      await expect(firstExistingBrowserForTest({}, {
        ...noSystem,
        cwd: sandbox,
        env: { PLAYWRIGHT_BROWSERS_PATH: './managed-cache' },
      })).resolves.toBe(canonicalManagedExe);
      const untrustedRelRoot = join(sandbox, 'untrusted-rel');
      const untrustedRelExe = join(untrustedRelRoot, 'chromium-1800', 'chrome-linux64', 'chrome');
      mkdirSync(join(untrustedRelExe, '..'), { recursive: true });
      writeFileSync(untrustedRelExe, '#!/bin/sh\nexit 0\n');
      chmodSync(untrustedRelExe, 0o755);
      chmodSync(untrustedRelRoot, 0o777);
      try {
        await expect(firstExistingBrowserForTest({}, {
          ...noSystem,
          cwd: managedCache,
          env: { PLAYWRIGHT_BROWSERS_PATH: '../untrusted-rel' },
        })).resolves.toBe(realpathSync(rev1243Legacy));
      } finally {
        chmodSync(untrustedRelRoot, 0o755);
      }
      // Relative XDG_CACHE_HOME remains rejected (absolute only).
      await expect(firstExistingBrowserForTest({}, {
        ...noSystem,
        cwd: sandbox,
        env: { XDG_CACHE_HOME: './rel-xdg' },
      })).resolves.toBe(realpathSync(rev1243Legacy));

      // 3. Invalid system browser candidates (Snap wrapper, host/sandbox snap symlinks, chained snap symlink, non-executable, directory, dangling) must NOT block Playwright fallback.
      await expect(isLinuxSnapBrowserWrapperForTest(singleHopSnapLink)).resolves.toBe(true);
      await expect(isLinuxSnapBrowserWrapperForTest(chainedSnapLink)).resolves.toBe(true);
      await expect(firstExistingBrowserForTest({}, {
        ...noSystem,
        whichCommand: async (cmd) => {
          if (cmd === 'google-chrome') return nonExecChrome;
          if (cmd === 'google-chrome-stable') return dirAsBrowser;
          if (cmd === 'chromium-browser') return snapWrapper;
          if (cmd === 'chromium') return snapSymlink;
          if (cmd === 'microsoft-edge') return chainedSnapLink;
          if (cmd === 'microsoft-edge-stable') return danglingChrome;
          return null;
        },
      })).resolves.toBe(realpathSync(rev1243Legacy));

      await expect(firstExistingBrowserForTest({}, {
        ...noSystem,
        whichCommand: async (cmd) => (cmd === 'chromium' ? singleHopSnapLink : null),
      })).resolves.toBe(realpathSync(rev1243Legacy));

      await expect(isLinuxSnapBrowserWrapperForTest(directPkgChromium)).resolves.toBe(true);
      await expect(isLinuxSnapBrowserWrapperForTest(aliasedPkgChromium)).resolves.toBe(true);
      await expect(isLinuxSnapBrowserWrapperForTest(internalAliasSnapChromium)).resolves.toBe(true);
      await expect(isLinuxSnapBrowserWrapperForTest(internalAliasStartPath)).resolves.toBe(true);
      await expect(firstExistingBrowserForTest({}, {
        ...noSystem,
        whichCommand: async (cmd) => (cmd === 'chromium' ? directPkgChromium : null),
      })).resolves.toBe(realpathSync(rev1243Legacy));
      await expect(firstExistingBrowserForTest({}, {
        ...noSystem,
        whichCommand: async (cmd) => (cmd === 'chromium' ? aliasedPkgChromium : null),
      })).resolves.toBe(realpathSync(rev1243Legacy));
      await expect(firstExistingBrowserForTest({}, {
        ...noSystem,
        whichCommand: async (cmd) => (cmd === 'chromium' ? internalAliasSnapChromium : null),
      })).resolves.toBe(realpathSync(rev1243Legacy));

      // 4. Real non-Snap native system browser (direct, symlinked, or via dir alias) wins over Playwright fallback.
      await expect(isLinuxSnapBrowserWrapperForTest(symlinkedRealChrome)).resolves.toBe(false);
      await expect(isLinuxSnapBrowserWrapperForTest(aliasedRealChrome)).resolves.toBe(false);
      await expect(isLinuxSnapBrowserWrapperForTest(internalAliasRealChrome)).resolves.toBe(false);
      await expect(firstExistingBrowserForTest({}, {
        ...noSystem,
        whichCommand: async (cmd) => (cmd === 'google-chrome' ? aliasedRealChrome : null),
      })).resolves.toBe(aliasedRealChrome);
      await expect(firstExistingBrowserForTest({}, {
        ...noSystem,
        whichCommand: async (cmd) => (cmd === 'google-chrome' ? internalAliasRealChrome : null),
      })).resolves.toBe(internalAliasRealChrome);
      await expect(firstExistingBrowserForTest({}, {
        ...noSystem,
        whichCommand: async (cmd) => {
          if (cmd === 'chromium-browser') return snapWrapper;
          if (cmd === 'google-chrome') return validNativeChrome;
          return null;
        },
      })).resolves.toBe(validNativeChrome);

      await expect(firstExistingBrowserForTest({}, {
        ...noSystem,
        whichCommand: async (cmd) => {
          if (cmd === 'chromium-browser') return chainedSnapLink;
          if (cmd === 'google-chrome') return symlinkedRealChrome;
          return null;
        },
      })).resolves.toBe(symlinkedRealChrome);

      // 5. Boundary checks for Snap symlink detector: loops, deep chains (>16 hops), and non-Snap names terminate cleanly.
      const loopA = join(sysBinDir, 'loop-a');
      const loopB = join(sysBinDir, 'loop-b');
      symlinkSync('loop-b', loopA);
      symlinkSync('loop-a', loopB);
      await expect(isLinuxSnapBrowserWrapperForTest(loopA)).resolves.toBe(false);
      await expect(firstExistingBrowserForTest({}, {
        ...noSystem,
        whichCommand: async (cmd) => (cmd === 'google-chrome' ? loopA : null),
      })).resolves.toBe(realpathSync(rev1243Legacy));

      const chainDir = join(sandbox, 'deep-chain');
      mkdirSync(chainDir, { recursive: true });
      let prevTarget = realChromeExe;
      for (let i = 18; i >= 1; i -= 1) {
        const hop = join(chainDir, `hop-${i}`);
        symlinkSync(prevTarget, hop);
        prevTarget = hop;
      }
      await expect(isLinuxSnapBrowserWrapperForTest(prevTarget)).resolves.toBe(false);

      for (const nonSnapName of ['chrome', 'google-chrome', 'chromium', 'msedge']) {
        const aliasPath = join(sysBinDir, `alias-${nonSnapName}`);
        const targetPath = join(realChromeDir, nonSnapName);
        writeFileSync(targetPath, '#!/bin/sh\nexit 0\n');
        chmodSync(targetPath, 0o755);
        symlinkSync(targetPath, aliasPath);
        await expect(isLinuxSnapBrowserWrapperForTest(aliasPath)).resolves.toBe(false);
      }

      // 5. Explicit executablePath / IMCODES_BROWSER_EXE and channel filtering stay preserved.
      await expect(firstExistingBrowserForTest({ executablePath: '/opt/custom/chrome' }, {
        ...noSystem,
        pathExists: async (p) => p === '/opt/custom/chrome',
      })).resolves.toBe('/opt/custom/chrome');
      await expect(firstExistingBrowserForTest({ executablePath: '/opt/missing/chrome' }, noSystem))
        .rejects.toThrow('browser_executable_not_found');
      await expect(firstExistingBrowserForTest({}, {
        ...noSystem,
        env: { ...noSystem.env, IMCODES_BROWSER_EXE: '/opt/missing/env-chrome' },
      })).rejects.toThrow('browser_executable_not_found');
      await expect(firstExistingBrowserForTest({ channel: 'chrome' }, {
        ...noSystem,
        whichCommand: async (cmd) => (cmd === 'chromium-browser' ? snapWrapper : null),
      })).rejects.toThrow('browser_executable_not_found');
      await expect(firstExistingBrowserForTest({ channel: 'msedge' }, noSystem))
        .rejects.toThrow('browser_executable_not_found');
      await expect(firstExistingBrowserForTest({}, { ...noSystem, platform: 'darwin' }))
        .rejects.toThrow('browser_executable_not_found');
      await expect(firstExistingBrowserForTest({}, { ...noSystem, platform: 'win32' }))
        .rejects.toThrow('browser_executable_not_found');

      // PLAYWRIGHT_BROWSERS_PATH='0' is ignored; valid custom PLAYWRIGHT_BROWSERS_PATH works when safe.
      const rev1400 = join(customPw, 'chromium-1400', 'chrome-linux64', 'chrome');
      mkdirSync(join(rev1400, '..'), { recursive: true });
      writeFileSync(rev1400, '#!/bin/sh\nexit 0\n');
      chmodSync(rev1400, 0o755);
      await expect(firstExistingBrowserForTest({}, noSystem)).resolves.toBe(realpathSync(rev1400));
      await expect(firstExistingBrowserForTest({}, {
        ...noSystem,
        env: { PLAYWRIGHT_BROWSERS_PATH: '0' },
      })).resolves.toBe(realpathSync(rev1243Legacy));
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it('accepts Ubuntu 0775 sole-member private-group Playwright caches while rejecting shared-group 0775, 0777, and root 0775', async () => {
    const sandbox = mkdtempSync(join(tmpdir(), 'imcodes-pw-upg-'));
    try {
      const homeDir = join(sandbox, 'home-k');
      const cacheRoot = join(homeDir, '.cache', 'ms-playwright');
      const versionDir = join(cacheRoot, 'chromium-1234');
      const archDir = join(versionDir, 'chrome-linux64');
      const exePath = join(archDir, 'chrome');
      mkdirSync(archDir, { recursive: true });
      writeFileSync(exePath, '#!/bin/sh\nexit 0\n');

      chmodSync(sandbox, 0o755);
      chmodSync(homeDir, 0o700);
      chmodSync(join(homeDir, '.cache'), 0o700);
      chmodSync(cacheRoot, 0o775);
      chmodSync(versionDir, 0o775);
      chmodSync(archDir, 0o775);
      chmodSync(exePath, 0o755);

      const baseDeps = {
        platform: 'linux' as const,
        homeDir,
        env: {},
        pathExists: async () => false,
        whichCommand: async () => null,
      };

      // Accepted when group is a sole-member private group
      await expect(firstExistingBrowserForTest({}, {
        ...baseDeps,
        isPrivateGroup: () => true,
      })).resolves.toBe(realpathSync(exePath));

      // Rejected when group is shared / unverified
      await expect(firstExistingBrowserForTest({}, {
        ...baseDeps,
        isPrivateGroup: () => false,
      })).rejects.toThrow('browser_executable_not_found');

      // Rejected when world-writable (0777) even if isPrivateGroup returns true
      chmodSync(cacheRoot, 0o777);
      try {
        await expect(firstExistingBrowserForTest({}, {
          ...baseDeps,
          isPrivateGroup: () => true,
        })).rejects.toThrow('browser_executable_not_found');
      } finally {
        chmodSync(cacheRoot, 0o775);
      }

      // Rejected when uid is 0 (root) even if isPrivateGroup returns true
      if (process.getuid && process.getuid() !== 0) {
        await expect(firstExistingBrowserForTest({}, {
          ...baseDeps,
          uid: 0,
          isPrivateGroup: () => true,
        })).rejects.toThrow('browser_executable_not_found');
      }

      // Unit coverage for nsswitch (including initgroups) + static/runtime systemd userdb + passwd/group private-group rules
      const nssFiles = 'passwd: files\ngroup: files\n';
      const nssUbuntu = 'passwd: files systemd\ngroup: files systemd\n';
      const nssUbuntuInitgroups = 'passwd: files systemd\ngroup: files systemd\ninitgroups: files [SUCCESS=merge] systemd\n';
      const nssHybridSss = 'passwd: files sss\ngroup: files systemd\n';
      const nssHybridLdap = 'passwd: files\ngroup: files ldap\n';
      const nssHybridInitgroups = 'passwd: files systemd\ngroup: files systemd\ninitgroups: files sss\n';
      const nssCompat = 'passwd: compat\ngroup: compat\n';
      const passwdOk = 'root:x:0:0:root:/root:/bin/bash\nk:x:1000:1000::/home/k:/bin/bash\n';
      const passwdMismatchGid = 'root:x:0:0:root:/root:/bin/bash\nk:x:1000:1001::/home/k:/bin/bash\n';
      const passwdSharedGid = `${passwdOk}alice:x:1001:1000::/home/alice:/bin/bash\n`;

      await expect(isSoleMemberPrivateGroupForTest(1000, 1000, passwdOk, 'k:x:1000:\n', nssFiles, [], [])).resolves.toBe(true);
      await expect(isSoleMemberPrivateGroupForTest(1000, 1000, passwdOk, 'k:x:1000:k\n', nssUbuntu, ['io.systemd.DynamicUser'], [])).resolves.toBe(true);
      await expect(isSoleMemberPrivateGroupForTest(1000, 1000, passwdOk, 'k:x:1000:\n', nssUbuntuInitgroups, ['io.systemd.DynamicUser'], [])).resolves.toBe(true);
      // Hybrid NSS / independent initgroups / systemd-homed active / static userdb records MUST fail closed
      await expect(isSoleMemberPrivateGroupForTest(1000, 1000, passwdOk, 'k:x:1000:\n', nssHybridSss, ['io.systemd.DynamicUser'], [])).resolves.toBe(false);
      await expect(isSoleMemberPrivateGroupForTest(1000, 1000, passwdOk, 'k:x:1000:\n', nssHybridLdap, [], [])).resolves.toBe(false);
      await expect(isSoleMemberPrivateGroupForTest(1000, 1000, passwdOk, 'k:x:1000:\n', nssHybridInitgroups, ['io.systemd.DynamicUser'], [])).resolves.toBe(false);
      await expect(isSoleMemberPrivateGroupForTest(1000, 1000, passwdOk, 'k:x:1000:\n', nssCompat, [], [])).resolves.toBe(false);
      await expect(isSoleMemberPrivateGroupForTest(1000, 1000, passwdOk, 'k:x:1000:\n', nssUbuntu, ['io.systemd.DynamicUser', 'io.systemd.Home'], [])).resolves.toBe(false);
      await expect(isSoleMemberPrivateGroupForTest(1000, 1000, passwdOk, 'k:x:1000:\n', nssUbuntu, ['io.systemd.DynamicUser'], ['1000-k.membership'])).resolves.toBe(false);
      await expect(isSoleMemberPrivateGroupForTest(1000, 1000, passwdOk, 'k:x:1000:\n', nssUbuntu, ['io.systemd.DynamicUser'], null)).resolves.toBe(false);
      // uid != gid MUST fail closed
      await expect(isSoleMemberPrivateGroupForTest(1000, 1001, passwdMismatchGid, 'k:x:1001:\n', nssFiles, [], [])).resolves.toBe(false);
      // Shared group / extra passwd user / root MUST fail closed
      await expect(isSoleMemberPrivateGroupForTest(1000, 1000, passwdOk, 'k:x:1000:k,alice\n', nssFiles, [], [])).resolves.toBe(false);
      await expect(isSoleMemberPrivateGroupForTest(1000, 1000, passwdSharedGid, 'k:x:1000:\n', nssFiles, [], [])).resolves.toBe(false);
      await expect(isSoleMemberPrivateGroupForTest(0, 0, passwdOk, 'root:x:0:\n', nssFiles, [], [])).resolves.toBe(false);

      // Real Ubuntu UPG acceptance without injected isPrivateGroup mock
      if (process.getuid && process.getgid && process.getuid() > 0 && process.getuid() === process.getgid()) {
        await expect(firstExistingBrowserForTest({}, baseDeps)).resolves.toBe(realpathSync(exePath));
      }
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it('turns a missing browser executable into an actionable install prompt without mentioning OCU', () => {
    const result = normalizeComputerUseErrorForTest('browser_open', 'browser_executable_not_found', 'linux');
    expect(result).toEqual({
      error: 'No supported browser is installed on this machine. Install Google Chrome, Chromium, or Microsoft Edge, then retry the browser request.',
      truncated: false,
    });
    expect(result.error).not.toMatch(/OCU|Open Computer Use|AT-SPI/i);
  });

  it('hides Linux AT-SPI tracebacks behind a desktop-specific prerequisite message', () => {
    const result = normalizeComputerUseErrorForTest(
      'list_apps',
      'Linux runtime failed:\nTraceback...\nValueError: Namespace Atspi not available',
      'linux',
    );
    expect(result.error).toContain('Desktop app control is unavailable');
    expect(result.error).toContain('Browser automation is separate');
    expect(result.error).toContain('install Google Chrome, Chromium, or Microsoft Edge');
    expect(result.error).not.toContain('Traceback');
  });

  it('uses Linux-safe headless browser launch defaults without forcing headless on desktop platforms', () => {
    expect(browserLaunchArgsForTest('/tmp/profile', {}, 'linux', {})).toEqual(expect.arrayContaining([
      '--headless=new',
      '--no-sandbox',
      '--disable-dev-shm-usage',
    ]));
    expect(browserLaunchArgsForTest('/tmp/profile', { noSandbox: false }, 'linux', {})).not.toContain('--no-sandbox');
    expect(browserLaunchArgsForTest('/tmp/profile', {}, 'darwin', {})).not.toContain('--headless=new');
    expect(browserLaunchArgsForTest('/tmp/profile', { headless: true }, 'win32', {})).toContain('--headless=new');
  });

  it('pins the CDP port instead of relying on the DevToolsActivePort handshake', () => {
    // `--remote-debugging-port=0` reports the chosen port ONLY through
    // `<user-data-dir>/DevToolsActivePort`, which a confined browser (snap,
    // flatpak, container) writes into its own private /tmp namespace — the
    // launcher then polls a host path that never appears. Pinning a real port
    // removes that dependency, so the arg must never be 0 again.
    const args = browserLaunchArgsForTest('/tmp/profile', {}, 'linux', {}, 45123);
    expect(args).toContain('--remote-debugging-port=45123');
    expect(args).toContain('--remote-debugging-address=127.0.0.1');
    expect(args).not.toContain('--remote-debugging-port=0');
  });

  it('publishes a loopback CDP endpoint that external scripts can reuse', () => {
    expect(browserAutomationEndpointForTest('http://127.0.0.1:45123')).toEqual({
      cdpEndpoint: 'http://127.0.0.1:45123',
      cdpHost: '127.0.0.1',
      cdpPort: 45123,
    });
    expect(browserAutomationEndpointForTest(null)).toBeUndefined();
    expect(browserAutomationEndpointForTest('http://127.0.0.1')).toBeUndefined();
    expect(browserSnapshotPayloadForTest(
      { url: 'https://example.com', title: 'Example' },
      'http://127.0.0.1:45123',
    )).toEqual({
      url: 'https://example.com',
      title: 'Example',
      automation: {
        cdpEndpoint: 'http://127.0.0.1:45123',
        cdpHost: '127.0.0.1',
        cdpPort: 45123,
      },
    });
  });

  it('converts the HTTP snapshot CDP base into a page-target attach', () => {
    expect(browserAttachEndpointForTest('http://127.0.0.1:43833')).toEqual({
      base: 'http://127.0.0.1:43833',
      endpoint: 'http://127.0.0.1:43833/',
      needsPageTarget: true,
    });
    expect(browserAttachEndpointForTest('ws://127.0.0.1:43833/devtools/browser/abc')).toEqual({
      base: 'http://127.0.0.1:43833',
      endpoint: 'ws://127.0.0.1:43833/devtools/browser/abc',
      needsPageTarget: true,
    });
    expect(browserAttachEndpointForTest('ws://127.0.0.1:43833/devtools/page/abc').needsPageTarget).toBe(false);
    expect(() => browserAttachEndpointForTest('127.0.0.1:43833')).toThrow('browser_cdp_endpoint_invalid');
  });

  it('captures a bounded model-visible browser viewport image when requested', async () => {
    const call = vi.fn(async (method: string) => {
      if (method === 'Page.getLayoutMetrics') {
        return { cssVisualViewport: { pageX: 2, pageY: 3, clientWidth: 1600, clientHeight: 900 } };
      }
      if (method === 'Page.captureScreenshot') return { data: 'aW1hZ2U=' };
      throw new Error(`unexpected method: ${method}`);
    });

    await expect(captureBrowserViewportForTest({ call }, { includeImage: true }, 5_000)).resolves.toEqual({
      item: { type: 'image', data: 'aW1hZ2U=', mimeType: 'image/jpeg' },
      truncated: false,
    });
    expect(call).toHaveBeenNthCalledWith(2, 'Page.captureScreenshot', expect.objectContaining({
      format: 'jpeg',
      quality: 60,
      captureBeyondViewport: false,
      clip: { x: 2, y: 3, width: 1600, height: 900, scale: 0.8 },
    }), expect.any(Number));
    const screenshotTimeout = call.mock.calls[1]?.[2] as number;
    expect(screenshotTimeout).toBeGreaterThan(0);
    expect(screenshotTimeout).toBeLessThanOrEqual(5_000);
  });

  it('keeps browser screenshots disabled by default', async () => {
    const call = vi.fn();
    await expect(captureBrowserViewportForTest({ call }, {})).resolves.toEqual({ truncated: false });
    expect(call).not.toHaveBeenCalled();
  });

  it('passes --disable-blink-features=AutomationControlled on all platforms', () => {
    for (const platform of ['linux', 'darwin', 'win32'] as const) {
      const args = browserLaunchArgsForTest('/tmp/profile', {}, platform, {}, 1234);
      expect(args).toContain('--disable-blink-features=AutomationControlled');
    }
  });

  it('builds structured Client Hints userAgentMetadata without HeadlessChrome', () => {
    const normalized = normalizeBrowserUserAgent(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/131.0.6778.86 Safari/537.36',
    );
    expect(normalized).not.toContain('HeadlessChrome');
    const meta = buildBrowserUserAgentMetadata(normalized, 'arm64');
    expect(meta).toEqual({
      brands: [
        { brand: 'Chromium', version: '131' },
        { brand: 'Google Chrome', version: '131' },
        { brand: 'Not_A Brand', version: '24' },
      ],
      fullVersionList: [
        { brand: 'Chromium', version: '131.0.6778.86' },
        { brand: 'Google Chrome', version: '131.0.6778.86' },
        { brand: 'Not_A Brand', version: '24.0.0.0' },
      ],
      platform: 'macOS',
      platformVersion: '15.0.0',
      architecture: 'arm',
      model: '',
      mobile: false,
      bitness: '64',
      wow64: false,
    });
    expect(buildBrowserUserAgentMetadata('CustomAgent/1.0')).toBeUndefined();
  });

  it('validates macOS disclaimed browser whitelist and builds RootAqua/NonRoot launch specs', async () => {
    const candidates = macosDisclaimedTrampolineCandidatesForTest({}, '/tmp');
    expect(candidates.indexOf(CONTROLLED_NODE_MACOS_APP_EXECUTABLE_PATH)).toBeGreaterThanOrEqual(0);
    expect(candidates.indexOf(CONTROLLED_NODE_MACOS_APP_EXECUTABLE_PATH)).toBeLessThan(
      candidates.indexOf('/Library/Application Support/imcodes-node/imcodes-node-macos'),
    );

    const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    const trampoline = CONTROLLED_NODE_MACOS_APP_EXECUTABLE_PATH;
    expect(findTrustedMacosBrowserSpec(chrome)?.bundleId).toBe('com.google.Chrome');
    expect(findTrustedMacosBrowserSpec('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge')?.teamId).toBe('UBF8T346G9');
    expect(findTrustedMacosBrowserSpec('/Applications/Chromium.app/Contents/MacOS/Chromium')?.bundleId).toBe('org.chromium.Chromium');
    expect(findTrustedMacosBrowserSpec('/tmp/Google Chrome')).toBeNull();
    expect(findTrustedMacosBrowserSpec('/Applications/Google Chrome.app/Contents/MacOS/../../MacOS/Google Chrome')).toBeNull();

    await expect(verifyMacosBrowserBinaryForTest(chrome, {
      pathHasNoSymlinks: async () => true,
      isExecutable: async () => true,
      verifySignature: async () => true,
    })).resolves.toBe(true);
    await expect(verifyMacosBrowserBinaryForTest(chrome, {
      pathHasNoSymlinks: async () => false,
      isExecutable: async () => true,
      verifySignature: async () => true,
    })).resolves.toBe(false);
    await expect(verifyMacosBrowserBinaryForTest('/tmp/custom-chrome', {
      pathHasNoSymlinks: async () => true,
      isExecutable: async () => true,
      verifySignature: async () => true,
    })).resolves.toBe(false);

    const launchArgs = ['--remote-debugging-port=9222', 'about:blank'];
    const rootSpec = await buildMacosBrowserLaunchCommandForTest({
      browser: chrome,
      launchArgs,
      uid: 0,
      aquaUser: { name: 'k', uid: 501, gid: 20, home: '/Users/k', tempDir: '/var/folders/tmp' },
      trampoline,
      securityDeps: {
        pathHasNoSymlinks: async () => true,
        isExecutable: async () => true,
        verifySignature: async () => true,
      },
    });
    expect(rootSpec.command).toBe('/bin/launchctl');
    expect(rootSpec.args).toContain('--internal-spawn-disclaimed');
    expect(rootSpec.args.slice(-5)).toEqual([
      trampoline,
      '--internal-spawn-disclaimed',
      chrome,
      '--remote-debugging-port=9222',
      'about:blank',
    ]);

    const userSpec = await buildMacosBrowserLaunchCommandForTest({
      browser: chrome,
      launchArgs,
      uid: 501,
      trampoline,
      securityDeps: {
        pathHasNoSymlinks: async () => true,
        isExecutable: async () => true,
        verifySignature: async () => true,
      },
    });
    expect(userSpec.command).toBe(trampoline);
    expect(userSpec.args).toEqual(['--internal-spawn-disclaimed', chrome, ...launchArgs]);

    // Untrusted browser path must NEVER be wrapped by --internal-spawn-disclaimed.
    const untrustedSpec = await buildMacosBrowserLaunchCommandForTest({
      browser: '/tmp/untrusted-browser',
      launchArgs,
      uid: 501,
      trampoline,
      securityDeps: {
        pathHasNoSymlinks: async () => true,
        isExecutable: async () => true,
        verifySignature: async () => true,
      },
    });
    expect(untrustedSpec.command).toBe('/tmp/untrusted-browser');
    expect(untrustedSpec.args).not.toContain('--internal-spawn-disclaimed');
  });

  it('pins an explicit user agent at launch, normalized, so no target can miss it', () => {
    // Known before launch => set at the process level, where it covers every
    // target/request from the first byte (a CDP override is per-session only).
    expect(browserLaunchArgsForTest('/tmp/profile', { userAgent: 'Custom/1.0' }, 'linux', {}, 1))
      .toContain('--user-agent=Custom/1.0');
    // A caller-supplied headless UA must NOT be able to reintroduce the tell.
    expect(browserLaunchArgsForTest('/tmp/profile', { userAgent: 'HeadlessChrome/150.0.0.0' }, 'linux', {}, 1))
      .toContain('--user-agent=Chrome/150.0.0.0');
    // Without an explicit UA the launch stays clean; the normalized browser UA
    // is applied over CDP once the real version is known.
    expect(browserLaunchArgsForTest('/tmp/profile', {}, 'linux', {}, 1).join(' ')).not.toContain('--user-agent=');
  });
});

describe('computer use runner browser user agent', () => {
  it('uses the bounded CDP exception description instead of the empty Uncaught label', () => {
    expect(browserCdpExceptionMessageForTest({
      text: 'Uncaught',
      exception: {
        className: 'ReferenceError',
        description: 'ReferenceError: missingValue is not defined\n    at <anonymous>:1:1',
      },
    })).toBe('page_exception: ReferenceError: missingValue is not defined\n    at <anonymous>:1:1');
    expect(browserCdpExceptionMessageForTest({
      text: 'Uncaught',
      exception: { description: 'Error: element_not_found: #missing\n    at <anonymous>:1:1' },
    })).toBe('element_not_found: #missing');
    expect(browserCdpExceptionMessageForTest({
      text: 'Uncaught',
      exception: { description: "Error: invalid_selector: Failed to execute 'querySelector': not valid\nstack" },
    })).toBe("invalid_selector: Failed to execute 'querySelector': not valid");
    expect(browserCdpExceptionMessageForTest({
      text: 'Uncaught',
      exception: { description: "SyntaxError: Failed to execute 'querySelector' on 'Document': 'text=vm' is not a valid selector.\nstack" },
    })).toBe("invalid_selector: SyntaxError: Failed to execute 'querySelector' on 'Document': 'text=vm' is not a valid selector.");
    const bounded = browserCdpExceptionMessageForTest({
      text: 'Uncaught', exception: { description: `Error: ${'x'.repeat(16 * 1024)}` },
    });
    expect(bounded).toMatch(/^page_exception: Error: /u);
    expect(Buffer.byteLength(bounded, 'utf8')).toBeLessThanOrEqual(8 * 1024);
  });

  it('propagates the real CDP page exception through the production evaluator', async () => {
    const call = vi.fn(async () => ({
      exceptionDetails: {
        text: 'Uncaught',
        exception: { description: 'TypeError: page exploded\n    at <anonymous>:1:1' },
      },
    }));
    await expect(evaluateBrowserExpressionForTest({ call }, 'explode()', 5_000))
      .rejects.toThrow('page_exception: TypeError: page exploded');
    expect(call).toHaveBeenCalledWith('Runtime.evaluate', {
      expression: 'explode()', awaitPromise: true, returnByValue: true, timeout: 5_000,
    }, 5_000);
  });

  it.each(['vm-125 (linux)', 'text=vm-125 (linux)', 'Submit'])(
    'falls back from selector=%s to visible text',
    (selector) => {
      const click = vi.fn();
      const candidate = {
        innerText: 'vm-125 (linux) Submit', textContent: '',
        getAttribute: () => '',
        getBoundingClientRect: () => ({ width: 20, height: 10 }),
        scrollIntoView: vi.fn(), focus: vi.fn(), click,
      };
      const document = {
        querySelector: vi.fn((value: string) => {
          if (value.includes('(') || value.startsWith('text=')) throw new SyntaxError(`invalid selector ${value}`);
          return null;
        }),
        querySelectorAll: vi.fn(() => [candidate]),
      };
      const script = browserSelectorScriptForTest({ selector }, 'click');
      expect(new Function('document', 'Event', `return ${script}`)(document, class {})).toBe(true);
      expect(click).toHaveBeenCalledOnce();
    },
  );

  it('prefers the exact interactive visible-text target over a containing ancestor', () => {
    const parentClick = vi.fn();
    const childClick = vi.fn();
    const element = (innerText: string, click: () => void) => ({
      innerText, textContent: '', getAttribute: () => '',
      getBoundingClientRect: () => ({ width: 20, height: 10 }),
      scrollIntoView: vi.fn(), focus: vi.fn(), click,
    });
    const parent = element('Settings Submit Help', parentClick);
    const child = element('Submit', childClick);
    const document = {
      querySelector: () => null,
      querySelectorAll: () => [parent, child],
    };
    const script = browserSelectorScriptForTest({ selector: 'Submit' }, 'click');
    expect(new Function('document', 'Event', `return ${script}`)(document, class {})).toBe(true);
    expect(childClick).toHaveBeenCalledOnce();
    expect(parentClick).not.toHaveBeenCalled();
  });

  it('keeps invalid-selector and missing-element failures distinct after text fallback', () => {
    const document = {
      querySelector: () => { throw new SyntaxError('not a valid selector'); },
      querySelectorAll: () => [],
    };
    expect(() => new Function('document', 'Event', `return ${browserSelectorScriptForTest({ selector: 'bad (' }, 'click')}`)(document, class {}))
      .toThrow('invalid_selector: not a valid selector');

    const missingDocument = { querySelector: () => null, querySelectorAll: () => [] };
    expect(() => new Function('document', 'Event', `return ${browserSelectorScriptForTest({ selector: '#missing' }, 'click')}`)(missingDocument, class {}))
      .toThrow('element_not_found: #missing');
  });

  it('rewrites the HeadlessChrome automation tell while keeping the real version', () => {
    expect(normalizeBrowserUserAgent(
      'Mozilla/5.0 (X11; Ubuntu; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/150.0.0.0 Safari/537.36',
    )).toBe(
      'Mozilla/5.0 (X11; Ubuntu; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36',
    );
    // The version must survive verbatim — a hardcoded UA would go stale on upgrade.
    expect(normalizeBrowserUserAgent('HeadlessChrome/151.2.3.4')).toBe('Chrome/151.2.3.4');
  });

  it('leaves an already-normal user agent untouched', () => {
    const normal = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36';
    expect(normalizeBrowserUserAgent(normal)).toBe(normal);
    expect(normalizeBrowserUserAgent('')).toBe('');
  });

  it('reuses a single CDP WS in browser_batch, stops fail-closed on wait timeout, and supports returnSnapshotAfter', async () => {
    const http = await import('node:http');
    const { WebSocketServer } = await import('ws');
    const { runComputerUseTool } = await import('../../src/node/computer-use-runner.js');

    let wsConnections = 0;
    let waitReady = true;
    const ops: string[] = [];

    const server = http.createServer((req, res) => {
      if (req.url === '/json/version') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ 'User-Agent': 'HeadlessChrome/130.0.0.0' }));
        return;
      }
      if (req.url?.startsWith('/json/new')) {
        const addr = server.address() as { port: number };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${addr.port}/devtools/page/p1` }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const wss = new WebSocketServer({ server });
    wss.on('connection', (ws) => {
      wsConnections += 1;
      ws.on('message', (data) => {
        const msg = JSON.parse(data.toString()) as { id: number; method: string; params?: { expression?: string; type?: string } };
        if (msg.method === 'Page.navigate') {
          ops.push('navigate');
          ws.send(JSON.stringify({ id: msg.id, result: { frameId: 'f1' } }));
          ws.send(JSON.stringify({ method: 'Page.loadEventFired', params: { timestamp: 1 } }));
          return;
        }
        if (msg.method === 'Runtime.evaluate') {
          const expr = msg.params?.expression ?? '';
          if (expr.includes('visibleText') && expr.includes('elements')) {
            ops.push('snapshot');
            ws.send(JSON.stringify({ id: msg.id, result: { result: { value: { url: 'https://node.test/', title: 'Node Batch', visibleText: 'OK', elements: [] } } } }));
            return;
          }
          if (expr.includes('hasVisibleText')) {
            ops.push('wait_check');
            ws.send(JSON.stringify({ id: msg.id, result: { result: { value: waitReady } } }));
            return;
          }
          if (expr.includes("'fill'")) { ops.push('fill'); ws.send(JSON.stringify({ id: msg.id, result: { result: { value: true } } })); return; }
          if (expr.includes("'click'")) { ops.push('click'); ws.send(JSON.stringify({ id: msg.id, result: { result: { value: true } } })); return; }
          ops.push('eval');
          ws.send(JSON.stringify({ id: msg.id, result: { result: { value: 'node-ok' } } }));
          return;
        }
        ws.send(JSON.stringify({ id: msg.id, result: {} }));
      });
    });
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()));
    const addr = server.address() as { port: number };
    const httpBase = `http://127.0.0.1:${addr.port}`;

    try {
      const okBatch = await runComputerUseTool({
        correlationId: 'corr_node_bb_1',
        tool: 'browser_batch',
        arguments: {
          cdpEndpoint: httpBase,
          steps: [
            { tool: 'browser_navigate', arguments: { url: 'https://node.test/' } },
            { tool: 'browser_wait_for', arguments: { selector: '#ready', timeoutMs: 300 } },
            { tool: 'browser_fill', arguments: { selector: '#u', value: 'alice' } },
            { tool: 'browser_click', arguments: { selector: '#btn' } },
            { tool: 'browser_evaluate', arguments: { script: '1+1' } },
          ],
        },
        timeoutMs: 5000,
      });
      expect(okBatch.ok).toBe(true);
      expect(wsConnections).toBe(1);
      expect(JSON.parse(okBatch.content[0]!.text!)).toMatchObject({ stoppedEarly: false, completedSteps: 5 });
      expect(okBatch.content[1]!.text).toContain('Node Batch');

      ops.length = 0;
      waitReady = false;
      const failBatch = await runComputerUseTool({
        correlationId: 'corr_node_bb_wait_fail',
        tool: 'browser_batch',
        arguments: {
          steps: [
            { tool: 'browser_wait_for', arguments: { selector: '#never', timeoutMs: 120, pollIntervalMs: 30 } },
            { tool: 'browser_click', arguments: { selector: '#danger' } },
          ],
        },
        timeoutMs: 5000,
      });
      expect(failBatch.ok).toBe(false);
      expect(failBatch.error).toContain('wait_timeout');
      expect(ops).not.toContain('click');

      const legacyClick = await runComputerUseTool({
        correlationId: 'corr_node_click_legacy',
        tool: 'browser_click',
        arguments: { selector: '#btn' },
        timeoutMs: 5000,
      });
      expect(legacyClick).toMatchObject({ ok: true, content: [{ type: 'text', text: 'browser_click completed' }] });

      const snapClick = await runComputerUseTool({
        correlationId: 'corr_node_click_snap',
        tool: 'browser_click',
        arguments: { selector: '#btn', returnSnapshotAfter: true },
        timeoutMs: 5000,
      });
      expect(snapClick.ok).toBe(true);
      expect(snapClick.content).toHaveLength(2);
      expect(snapClick.content[1]!.text).toContain('Node Batch');
      expect(wsConnections).toBe(1);

      await runComputerUseTool({ correlationId: 'corr_node_close', tool: 'browser_close', arguments: {}, timeoutMs: 5000 });
    } finally {
      wss.close();
      server.close();
    }
  });

  it('aborts browser_batch on navigation errorText or load timeout, enforces single shared deadline, and keeps oversized UTF-8 summaries valid JSON', async () => {
    const http = await import('node:http');
    const { WebSocketServer } = await import('ws');
    const { runComputerUseTool } = await import('../../src/node/computer-use-runner.js');

    let navMode: 'ok' | 'error_text' | 'hang_load' = 'ok';
    let versionDelayMs = 0;
    const ops: string[] = [];

    const server = http.createServer((req, res) => {
      if (req.url === '/json/version') {
        setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ 'User-Agent': 'HeadlessChrome/130.0.0.0' }));
        }, versionDelayMs);
        return;
      }
      if (req.url?.startsWith('/json/new')) {
        const addr = server.address() as { port: number };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${addr.port}/devtools/page/p_ce` }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const wss = new WebSocketServer({ server });
    wss.on('connection', (ws) => {
      ws.on('message', (data) => {
        const msg = JSON.parse(data.toString()) as { id: number; method: string; params?: { expression?: string } };
        if (msg.method === 'Page.navigate') {
          ops.push(`navigate:${navMode}`);
          if (navMode === 'error_text') {
            ws.send(JSON.stringify({ id: msg.id, result: { frameId: 'f1', errorText: 'net::ERR_FAILED' } }));
            return;
          }
          if (navMode === 'hang_load') {
            ws.send(JSON.stringify({ id: msg.id, result: { frameId: 'f1' } }));
            return;
          }
          ws.send(JSON.stringify({ id: msg.id, result: { frameId: 'f1' } }));
          ws.send(JSON.stringify({ method: 'Page.loadEventFired', params: { timestamp: 1 } }));
          return;
        }
        if (msg.method === 'Runtime.evaluate') {
          const expr = msg.params?.expression ?? '';
          if (expr.includes('hasVisibleText')) {
            ops.push('wait_check');
            ws.send(JSON.stringify({ id: msg.id, result: { result: { value: false } } }));
            return;
          }
          if (expr.includes('visibleText') && expr.includes('elements')) {
            ops.push('snapshot');
            ws.send(JSON.stringify({ id: msg.id, result: { result: { value: { url: 'https://ce.test/', title: 'CE', visibleText: 'OK', elements: [] } } } }));
            return;
          }
          if (expr.includes('bigChinese')) {
            ops.push('eval_big');
            ws.send(JSON.stringify({ id: msg.id, result: { result: { value: '中文内容'.repeat(40_000) } } }));
            return;
          }
          if (expr.includes("'click'")) {
            ops.push('click');
            ws.send(JSON.stringify({ id: msg.id, result: { result: { value: true } } }));
            return;
          }
          ws.send(JSON.stringify({ id: msg.id, result: { result: { value: 'ok' } } }));
          return;
        }
        ws.send(JSON.stringify({ id: msg.id, result: {} }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const addr = server.address() as { port: number };
    const httpBase = `http://127.0.0.1:${addr.port}`;

    try {
      // P0 #2a: errorText fails navigation and prevents step 1 click
      ops.length = 0;
      navMode = 'error_text';
      const errNav = await runComputerUseTool({
        correlationId: 'corr_node_nav_err',
        tool: 'browser_batch',
        arguments: {
          cdpEndpoint: httpBase,
          steps: [
            { tool: 'browser_navigate', arguments: { url: 'https://bad.test/' } },
            { tool: 'browser_click', arguments: { selector: '#go' } },
          ],
        },
        timeoutMs: 3000,
      });
      expect(errNav.ok).toBe(false);
      expect(errNav.error).toContain('net::ERR_FAILED');
      expect(ops).not.toContain('click');

      // P0 #2b: hanging Page.loadEventFired fails on timeout and never runs step 1 click
      ops.length = 0;
      navMode = 'hang_load';
      const hangNav = await runComputerUseTool({
        correlationId: 'corr_node_nav_hang',
        tool: 'browser_batch',
        arguments: {
          steps: [
            { tool: 'browser_navigate', arguments: { url: 'https://hang.test/' } },
            { tool: 'browser_click', arguments: { selector: '#go' } },
          ],
        },
        timeoutMs: 1000,
      });
      expect(hangNav.ok).toBe(false);
      expect(ops).not.toContain('click');

      // P0 #5: oversized Chinese evaluate result + early stop stays valid JSON
      ops.length = 0;
      navMode = 'ok';
      const bigEval = await runComputerUseTool({
        correlationId: 'corr_node_big_eval',
        tool: 'browser_batch',
        arguments: {
          steps: [
            { tool: 'browser_evaluate', arguments: { script: 'bigChinese()' } },
            { tool: 'browser_wait_for', arguments: { selector: '#missing', timeoutMs: 120, pollIntervalMs: 30 } },
          ],
        },
        timeoutMs: 3000,
      });
      expect(bigEval.ok).toBe(false);
      expect(bigEval.truncated).toBe(true);
      const parsedSummary = JSON.parse(bigEval.content[0]!.text!) as Record<string, unknown>;
      expect(parsedSummary).toMatchObject({
        stoppedEarly: true,
        completedSteps: 1,
        failedStepIndex: 1,
        evaluateResultsTruncated: true,
      });

      await runComputerUseTool({ correlationId: 'corr_node_ce_close', tool: 'browser_close', arguments: {}, timeoutMs: 3000 });

      // P0 #3: slow /json/version consuming budget shares single deadline and prevents navigate
      ops.length = 0;
      versionDelayMs = 1100;
      const slowInit = await runComputerUseTool({
        correlationId: 'corr_node_slow_init',
        tool: 'browser_batch',
        arguments: {
          cdpEndpoint: httpBase,
          steps: [{ tool: 'browser_navigate', arguments: { url: 'https://never.test/' } }],
        },
        timeoutMs: 1000,
      });
      expect(slowInit.ok).toBe(false);
      expect(ops).not.toContain('navigate:ok');
      await runComputerUseTool({ correlationId: 'corr_node_ce_close2', tool: 'browser_close', arguments: {}, timeoutMs: 3000 });
    } finally {
      wss.close();
      server.close();
    }
  });

  it.skipIf(process.platform !== 'linux')('enforces Node action_batch fail-closed foreground guard, disconnect progress preservation, and fresh post-action app_state', async () => {
    const { runComputerUseTool, closeComputerUseRuntimeForProcessExit } = await import('../../src/node/computer-use-runner.js');
    const dir = mkdtempSync(join(tmpdir(), 'imcodes-node-ab-'));
    const logFile = join(dir, 'calls.log');
    const lmodeFile = join(dir, 'lmode.txt');
    const cmodeFile = join(dir, 'cmode.txt');
    const tmodeFile = join(dir, 'tmode.txt');
    const stub = join(dir, 'fake-ocu-node.sh');
    writeFileSync(stub, `#!/bin/sh
LOG="${logFile}"
LMODE="${lmodeFile}"
CMODE="${cmodeFile}"
TMODE="${tmodeFile}"
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\\([0-9][0-9]*\\).*/\\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":"2024-11-05","capabilities":{},"serverInfo":{"name":"fake-node-ocu","version":"1.0"}}}\\n' "$id"
      ;;
    *'"method":"tools/call"'*)
      tool=$(printf '%s' "$line" | sed -n 's/.*"name":"\\([^"]*\\)".*/\\1/p')
      printf '%s:%s\\n' "$tool" "$line" >> "$LOG"
      lmode=$(cat "$LMODE" 2>/dev/null || echo "notes_main")
      cmode=$(cat "$CMODE" 2>/dev/null || echo "normal")
      tmode=$(cat "$TMODE" 2>/dev/null || echo "normal")
      if [ "$tool" = "list_apps" ]; then
        if [ "$lmode" = "error" ]; then
          printf '{"jsonrpc":"2.0","id":%s,"result":{"isError":true,"content":[{"type":"text","text":"list_apps_down"}]}}\\n' "$id"
        elif [ "$lmode" = "no_title" ]; then
          printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"text","text":"{\\"activeApp\\":\\"Notes\\"}"}]}}\\n' "$id"
        elif [ "$lmode" = "notes_modal" ]; then
          printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"text","text":"{\\"activeApp\\":\\"Notes\\",\\"windowTitle\\":\\"Confirm Delete?\\"}"}]}}\\n' "$id"
        elif [ "$lmode" = "calculator" ]; then
          printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"text","text":"{\\"activeApp\\":\\"Calculator\\",\\"windowTitle\\":\\"Calc\\"}"}]}}\\n' "$id"
        elif [ "$lmode" = "terminal" ]; then
          printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"text","text":"{\\"activeApp\\":\\"Terminal\\",\\"windowTitle\\":\\"zsh\\"}"}]}}\\n' "$id"
        else
          printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"text","text":"{\\"activeApp\\":\\"Notes\\",\\"windowTitle\\":\\"Inbox\\"}"}]}}\\n' "$id"
        fi
      elif [ "$tool" = "get_app_state" ]; then
        if [ "$lmode" = "no_title" ]; then
          printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"text","text":"App: Notes"}]}}\\n' "$id"
        elif printf '%s' "$line" | grep -q '"app":"Calculator"'; then
          printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"text","text":"App: Calculator\\\\nWindow: Calc"}]}}\\n' "$id"
        else
          printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"text","text":"App: Notes\\\\nWindow: Inbox"}]}}\\n' "$id"
        fi
      elif [ "$tool" = "click" ]; then
        if [ "$cmode" = "json_ack" ]; then
          printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"text","text":"{\\"ok\\":true}"}]}}\\n' "$id"
        elif [ "$cmode" = "modal_after_click" ]; then
          printf 'notes_modal' > "$LMODE"
          printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"text","text":"clicked"}]}}\\n' "$id"
        elif [ "$cmode" = "switch_to_calc" ]; then
          printf 'calculator' > "$LMODE"
          printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"text","text":"clicked"}]}}\\n' "$id"
        else
          printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"text","text":"clicked"}]}}\\n' "$id"
        fi
      elif [ "$tool" = "type_text" ]; then
        if [ "$tmode" = "disconnect" ]; then exit 0; fi
        printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"text","text":"typed"}]}}\\n' "$id"
      else
        printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"text","text":"ok"}]}}\\n' "$id"
      fi
      ;;
  esac
done
`);
    chmodSync(stub, 0o755);

    const prevExe = process.env.IMCODES_COMPUTER_USE_EXE;
    process.env.IMCODES_COMPUTER_USE_EXE = stub;
    await closeComputerUseRuntimeForProcessExit();

    try {
      // 1. list_apps error & missing windowTitle stop before clicking
      writeFileSync(lmodeFile, 'error');
      writeFileSync(logFile, '');
      const rErr = await runComputerUseTool({
        correlationId: 'corr_node_ab_err',
        tool: 'action_batch',
        arguments: { app: 'Notes', stopOnWindowChange: true, steps: [{ tool: 'click', arguments: { x: 1, y: 1 } }] },
        timeoutMs: 3000,
      });
      expect(rErr.ok).toBe(false);
      expect(readFileSync(logFile, 'utf8')).not.toContain('click:');

      writeFileSync(lmodeFile, 'no_title');
      writeFileSync(logFile, '');
      const rNoTitle = await runComputerUseTool({
        correlationId: 'corr_node_ab_notitle',
        tool: 'action_batch',
        arguments: { stopOnWindowChange: true, steps: [{ tool: 'click', arguments: { x: 1, y: 1 } }] },
        timeoutMs: 3000,
      });
      expect(rNoTitle.ok).toBe(false);
      expect(rNoTitle.error).toContain('missing_window_title');
      expect(readFileSync(logFile, 'utf8')).not.toContain('click:');

      // 2. same-app modal popup stops before press_key
      writeFileSync(lmodeFile, 'notes_main');
      writeFileSync(cmodeFile, 'modal_after_click');
      writeFileSync(logFile, '');
      const rModal = await runComputerUseTool({
        correlationId: 'corr_node_ab_modal',
        tool: 'action_batch',
        arguments: {
          stopOnWindowChange: true,
          steps: [
            { tool: 'click', arguments: { x: 1, y: 1 } },
            { tool: 'press_key', arguments: { key: 'Return' } },
          ],
        },
        timeoutMs: 3000,
      });
      expect(rModal.ok).toBe(false);
      expect(rModal.error).toContain('window_changed:title');
      expect(readFileSync(logFile, 'utf8')).not.toContain('press_key:');

      // 3. helper disconnect on step 1 preserves completedSteps=1 and skips step 2
      writeFileSync(lmodeFile, 'notes_main');
      writeFileSync(cmodeFile, 'normal');
      writeFileSync(tmodeFile, 'disconnect');
      writeFileSync(logFile, '');
      const rDisc = await runComputerUseTool({
        correlationId: 'corr_node_ab_disc',
        tool: 'action_batch',
        arguments: {
          steps: [
            { tool: 'click', arguments: { x: 1, y: 1 } },
            { tool: 'type_text', arguments: { text: 'drop' } },
            { tool: 'press_key', arguments: { key: 'Return' } },
          ],
        },
        timeoutMs: 3000,
      });
      expect(rDisc.ok).toBe(false);
      expect(JSON.parse(rDisc.content[0]!.text!)).toMatchObject({
        stoppedEarly: true,
        completedSteps: 1,
        failedStepIndex: 1,
      });
      expect(readFileSync(logFile, 'utf8')).not.toContain('press_key:');

      // 4. single-step click returning bare {"ok":true} still fetches app_state when returnStateAfter="app_state"
      writeFileSync(lmodeFile, 'notes_main');
      writeFileSync(cmodeFile, 'json_ack');
      writeFileSync(tmodeFile, 'normal');
      const rJsonAck = await runComputerUseTool({
        correlationId: 'corr_node_json_ack',
        tool: 'click',
        arguments: { app: 'Notes', x: 1, y: 1, returnStateAfter: 'app_state' },
        timeoutMs: 3000,
      });
      expect(rJsonAck.ok).toBe(true);
      expect(rJsonAck.content.map((c) => c.text).join('\n')).toContain('App: Notes');

      // 5. final step switches foreground Notes -> Calculator -> trailing state targets Calculator
      writeFileSync(lmodeFile, 'notes_main');
      writeFileSync(cmodeFile, 'switch_to_calc');
      const rPostApp = await runComputerUseTool({
        correlationId: 'corr_node_post_app',
        tool: 'action_batch',
        arguments: { stopOnWindowChange: true, steps: [{ tool: 'click', arguments: { x: 1, y: 1 } }] },
        timeoutMs: 3000,
      });
      expect(rPostApp.ok).toBe(true);
      expect(rPostApp.content.map((c) => c.text).join('\n')).toContain('App: Calculator');

      // 6. 3000-Chinese-character expectedWindowTitle bounds top-level error and passes validateComputerUseResultFrame round-trip
      const { DAEMON_MSG } = await import('../../shared/daemon-events.js');
      const { COMPUTER_USE_MAX_ERROR_BYTES, validateComputerUseResultFrame } = await import('../../shared/computer-use.js');
      writeFileSync(lmodeFile, 'notes_main');
      const longChineseTitle = '中文标题'.repeat(750);
      const rLongTitle = await runComputerUseTool({
        correlationId: 'corr_node_long_title_01',
        tool: 'action_batch',
        arguments: {
          expectedWindowTitle: longChineseTitle,
          steps: [{ tool: 'click', arguments: { x: 1, y: 1 } }],
        },
        timeoutMs: 3000,
      });
      expect(rLongTitle.ok).toBe(false);
      expect(rLongTitle.truncated).toBe(true);
      expect(Buffer.byteLength(rLongTitle.error ?? '', 'utf8')).toBeLessThanOrEqual(COMPUTER_USE_MAX_ERROR_BYTES);
      expect(validateComputerUseResultFrame({
        type: DAEMON_MSG.COMPUTER_USE_RESULT,
        ...rLongTitle,
      })).toMatchObject({ ok: true });
      expect(JSON.parse(rLongTitle.content[0]!.text!)).toMatchObject({
        stoppedEarly: true,
        completedSteps: 0,
        failedStepIndex: 0,
      });
    } finally {
      await closeComputerUseRuntimeForProcessExit();
      if (prevExe === undefined) delete process.env.IMCODES_COMPUTER_USE_EXE;
      else process.env.IMCODES_COMPUTER_USE_EXE = prevExe;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'linux')('bounds desktop helper cold-start initialize to batch deadline and dispatches zero late steps', async () => {
    const { runComputerUseTool, closeComputerUseRuntimeForProcessExit } = await import('../../src/node/computer-use-runner.js');
    const dir = mkdtempSync(join(tmpdir(), 'imcodes-node-cold-'));
    const logFile = join(dir, 'calls.log');
    const stub = join(dir, 'slow-init-ocu.sh');
    writeFileSync(stub, `#!/bin/sh
LOG="${logFile}"
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\\([0-9][0-9]*\\).*/\\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      sleep 1.6
      printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":"2024-11-05","capabilities":{},"serverInfo":{"name":"slow-ocu","version":"1.0"}}}\\n' "$id"
      ;;
    *'"method":"tools/call"'*)
      tool=$(printf '%s' "$line" | sed -n 's/.*"name":"\\([^"]*\\)".*/\\1/p')
      printf '%s\\n' "$tool" >> "$LOG"
      printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"text","text":"ok"}]}}\\n' "$id"
      ;;
  esac
done
`);
    chmodSync(stub, 0o755);
    const prevExe = process.env.IMCODES_COMPUTER_USE_EXE;
    process.env.IMCODES_COMPUTER_USE_EXE = stub;
    await closeComputerUseRuntimeForProcessExit();

    try {
      for (const stopOnWindowChange of [true, false]) {
        writeFileSync(logFile, '');
        await closeComputerUseRuntimeForProcessExit();
        const t0 = Date.now();
        const res = await runComputerUseTool({
          correlationId: `corr_cold_${String(stopOnWindowChange)}`,
          tool: 'action_batch',
          arguments: {
            stopOnWindowChange,
            steps: [{ tool: 'click', arguments: { x: 10, y: 10 } }],
          },
          timeoutMs: 1000,
        });
        expect(res.ok).toBe(false);
        expect(Date.now() - t0).toBeLessThan(1450);
        await new Promise((r) => setTimeout(r, 700));
        expect(readFileSync(logFile, 'utf8')).not.toContain('click');
      }
    } finally {
      await closeComputerUseRuntimeForProcessExit();
      if (prevExe === undefined) delete process.env.IMCODES_COMPUTER_USE_EXE;
      else process.env.IMCODES_COMPUTER_USE_EXE = prevExe;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('closes CDP disconnect during Page.navigate cleanly with zero unhandledRejection and preserves batch progress', async () => {
    const http = await import('node:http');
    const { WebSocketServer } = await import('ws');
    const { runComputerUseTool } = await import('../../src/node/computer-use-runner.js');

    const ops: string[] = [];
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);

    const server = http.createServer((req, res) => {
      if (req.url === '/json/version') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ 'User-Agent': 'HeadlessChrome/130.0.0.0' }));
        return;
      }
      if (req.url?.startsWith('/json/new')) {
        const addr = server.address() as { port: number };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${addr.port}/devtools/page/p_drop` }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const wss = new WebSocketServer({ server });
    wss.on('connection', (ws) => {
      ws.on('message', (data) => {
        const msg = JSON.parse(data.toString()) as { id: number; method: string; params?: { expression?: string } };
        if (msg.method === 'Page.navigate') {
          ops.push('navigate_drop');
          // Drop WebSocket BEFORE answering Page.navigate
          ws.terminate();
          return;
        }
        if (msg.method === 'Runtime.evaluate' && (msg.params?.expression ?? '').includes("'click'")) {
          ops.push('click');
        }
        ws.send(JSON.stringify({ id: msg.id, result: { result: { value: 'Mozilla/5.0 Chrome/130.0.0.0' } } }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const addr = server.address() as { port: number };
    const httpBase = `http://127.0.0.1:${addr.port}`;

    try {
      const res = await runComputerUseTool({
        correlationId: 'corr_node_nav_drop_1',
        tool: 'browser_batch',
        arguments: {
          cdpEndpoint: httpBase,
          steps: [
            { tool: 'browser_navigate', arguments: { url: 'https://drop.test/' } },
            { tool: 'browser_click', arguments: { selector: '#after' } },
          ],
        },
        timeoutMs: 3000,
      });
      await new Promise((r) => setTimeout(r, 30));
      expect(res.ok).toBe(false);
      expect(ops).toEqual(['navigate_drop']);
      expect(JSON.parse(res.content[0]!.text!)).toMatchObject({
        stoppedEarly: true,
        completedSteps: 0,
        failedStepIndex: 0,
      });
      expect(unhandled).toEqual([]);
      await runComputerUseTool({ correlationId: 'corr_node_nav_drop_close', tool: 'browser_close', arguments: {}, timeoutMs: 3000 });
    } finally {
      process.off('unhandledRejection', onUnhandled);
      wss.close();
      server.close();
    }
  });

  it('drops uncompressible oversized >2MB desktop image without corrupting base64 and preserves text elements', async () => {
    const { normalizeOpenComputerUseParsedResult } = await import('../../src/node/computer-use-runner.js');
    const { COMPUTER_USE_MAX_IMAGE_BASE64_BYTES } = await import('../../shared/computer-use.js');
    const fakeTooBig = 'A'.repeat(COMPUTER_USE_MAX_IMAGE_BASE64_BYTES + 128);
    const norm = await normalizeOpenComputerUseParsedResult('get_app_state', { includeImage: true, maxNodes: 2 }, {
      content: [
        { type: 'text', text: '[0] button One\n[1] button Two\n[2] button Three' },
        { type: 'image', data: fakeTooBig, mimeType: 'image/png' },
      ],
    });
    expect(norm.isError).toBe(false);
    expect(norm.truncated).toBe(true);
    expect(norm.content).toEqual([
      { type: 'text', text: '[0] button One\n[1] button Two\ntruncated: 1 nodes omitted' },
    ]);

    // Explicit jpeg/webp request when running on non-macOS/non-Windows preserves real image/png MIME and sets truncated=true
    if (process.platform !== 'darwin' && process.platform !== 'win32') {
      const webpFallback = await normalizeOpenComputerUseParsedResult('get_app_state', { includeImage: true, imageFormat: 'webp' }, {
        content: [{ type: 'image', data: 'ZmFrZQ==', mimeType: 'image/png' }],
      });
      expect(webpFallback.truncated).toBe(true);
      expect(webpFallback.content).toEqual([{ type: 'image', data: 'ZmFrZQ==', mimeType: 'image/png' }]);
    }
  });

  it('rejects oversized Windows transcoder base64 output without truncation corruption, marks webp fallback, and kills timed-out/aborted child', async () => {
    const { EventEmitter } = await import('node:events');
    const { PassThrough } = await import('node:stream');
    const { COMPUTER_USE_MAX_IMAGE_BASE64_BYTES } = await import('../../shared/computer-use.js');

    const spawnMock = (behavior: { stdoutJson?: Record<string, unknown>; hang?: boolean }) => {
      const killSpy = vi.fn();
      const fakeSpawn = vi.fn(() => {
        const child = new EventEmitter() as EventEmitter & {
          stdin: PassThrough;
          stdout: PassThrough;
          stderr: PassThrough;
          kill: typeof killSpy;
        };
        child.stdin = new PassThrough();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.kill = killSpy;
        if (!behavior.hang) {
          queueMicrotask(() => {
            if (behavior.stdoutJson) child.stdout.write(JSON.stringify(behavior.stdoutJson));
            child.stdout.end();
            child.stderr.end();
            child.emit('close', 0);
          });
        }
        return child;
      });
      return { fakeSpawn: fakeSpawn as unknown as typeof import('node:child_process').spawn, killSpy };
    };

    // 1. Oversized successful stdout (2MB + 128) MUST NOT slice base64; drops data and sets truncated=true
    const oversized = 'B'.repeat(COMPUTER_USE_MAX_IMAGE_BASE64_BYTES + 128);
    const overMock = spawnMock({ stdoutJson: { data: oversized, mimeType: 'image/jpeg', usedFallback: false } });
    const overRes = await compressImageBase64WithWindowsDrawingForTest('ZmFrZQ==', { imageFormat: 'jpeg' }, { spawnImpl: overMock.fakeSpawn });
    expect(overRes).toEqual({ data: '', mimeType: 'image/jpeg', truncated: true });

    // 2. WebP requested -> returns JPEG with real MIME and truncated=true
    const webpMock = spawnMock({ stdoutJson: { data: 'LzlqLzRB', mimeType: 'image/jpeg', usedFallback: false } });
    const webpRes = await compressImageBase64WithWindowsDrawingForTest('ZmFrZQ==', { imageFormat: 'webp' }, { spawnImpl: webpMock.fakeSpawn });
    expect(webpRes).toEqual({ data: 'LzlqLzRB', mimeType: 'image/jpeg', truncated: true });

    // 3. Deadline expiration + AbortSignal both kill spawned child cleanly
    const hangDeadline = spawnMock({ hang: true });
    await expect(compressImageBase64WithWindowsDrawingForTest('ZmFrZQ==', { imageFormat: 'jpeg' }, {
      deadlineMs: Date.now() + 25,
      spawnImpl: hangDeadline.fakeSpawn,
    })).rejects.toThrow('image_compress_timeout');
    expect(hangDeadline.killSpy).toHaveBeenCalledTimes(1);

    const ac = new AbortController();
    const hangAbort = spawnMock({ hang: true });
    const pendingAbort = compressImageBase64WithWindowsDrawingForTest('ZmFrZQ==', { imageFormat: 'jpeg' }, {
      deadlineMs: Date.now() + 5_000,
      signal: ac.signal,
      spawnImpl: hangAbort.fakeSpawn,
    });
    ac.abort();
    await expect(pendingAbort).rejects.toThrow('image_compress_aborted');
    expect(hangAbort.killSpy).toHaveBeenCalledTimes(1);
  });

  it('enforces browser_snapshot maxNodes and maxDepth DOM bounds and preserves default untruncated behavior', async () => {
    const http = await import('node:http');
    const vm = await import('node:vm');
    const { WebSocketServer } = await import('ws');
    const { runComputerUseTool } = await import('../../src/node/computer-use-runner.js');

    const mkEl = (tag: string, id: string, parent: unknown) => ({
      tagName: tag.toUpperCase(),
      innerText: id,
      textContent: id,
      id,
      href: '',
      parentElement: parent,
      getAttribute: () => '',
    });
    const body: Record<string, unknown> = { innerText: 'Nested Page', parentElement: null };
    const div1 = { parentElement: body };
    const div2 = { parentElement: div1 };
    const btnShallow = mkEl('button', 'shallow-1', body); // depth 1
    const btnMid = mkEl('button', 'mid-2', div1);        // depth 2
    const btnDeep = mkEl('button', 'deep-3', div2);      // depth 3
    const fakeDocument = {
      title: 'DepthTest',
      body,
      documentElement: body,
      querySelectorAll: () => [btnShallow, btnMid, btnDeep],
    };

    const server = http.createServer((req, res) => {
      if (req.url === '/json/version') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ 'User-Agent': 'HeadlessChrome/130.0.0.0' }));
        return;
      }
      if (req.url?.startsWith('/json/new')) {
        const addr = server.address() as { port: number };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${addr.port}/devtools/page/p_dom` }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const wss = new WebSocketServer({ server });
    wss.on('connection', (ws) => {
      ws.on('message', (raw) => {
        const msg = JSON.parse(String(raw)) as { id: number; method: string; params?: { expression?: string } };
        if (msg.method === 'Runtime.evaluate') {
          const expr = msg.params?.expression ?? '';
          const value = expr.includes('querySelectorAll')
            ? vm.runInNewContext(expr, { document: fakeDocument, location: { href: 'https://dom.test/' } })
            : 'Mozilla/5.0 Chrome/130.0.0.0';
          ws.send(JSON.stringify({ id: msg.id, result: { result: { value } } }));
          return;
        }
        ws.send(JSON.stringify({ id: msg.id, result: {} }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const addr = server.address() as { port: number };
    const httpBase = `http://127.0.0.1:${addr.port}`;

    try {
      await runComputerUseTool({ correlationId: 'corr_dom_open', tool: 'browser_open', arguments: { url: 'https://dom.test/', cdpEndpoint: httpBase }, timeoutMs: 3000 });

      // Default (omitted): keeps all 3 elements, no truncation marker
      const defSnap = await runComputerUseTool({ correlationId: 'corr_dom_def', tool: 'browser_snapshot', arguments: {}, timeoutMs: 3000 });
      expect(defSnap.ok).toBe(true);
      expect(defSnap.truncated).toBeUndefined();
      const defJson = JSON.parse(defSnap.content[0]!.text!);
      expect(defJson.elements.map((e: { id: string }) => e.id)).toEqual(['shallow-1', 'mid-2', 'deep-3']);
      expect(defJson.elementsTruncated).toBeUndefined();

      // maxNodes=1: returns 1 element and sets truncated=true + omittedElements=2
      const nodeCap = await runComputerUseTool({ correlationId: 'corr_dom_nodes', tool: 'browser_snapshot', arguments: { maxNodes: 1 }, timeoutMs: 3000 });
      expect(nodeCap.ok).toBe(true);
      expect(nodeCap.truncated).toBe(true);
      const nodeJson = JSON.parse(nodeCap.content[0]!.text!);
      expect(nodeJson.elements.map((e: { id: string }) => e.id)).toEqual(['shallow-1']);
      expect(nodeJson).toMatchObject({ elementsTruncated: true, omittedElements: 2 });

      // maxDepth=2: omits depth-3 element and marks truncated=true
      const depthCap = await runComputerUseTool({ correlationId: 'corr_dom_depth', tool: 'browser_snapshot', arguments: { maxDepth: 2 }, timeoutMs: 3000 });
      expect(depthCap.ok).toBe(true);
      expect(depthCap.truncated).toBe(true);
      const depthJson = JSON.parse(depthCap.content[0]!.text!);
      expect(depthJson.elements.map((e: { id: string }) => e.id)).toEqual(['shallow-1', 'mid-2']);
      expect(depthJson).toMatchObject({ elementsTruncated: true, omittedElements: 1 });

      await runComputerUseTool({ correlationId: 'corr_dom_close', tool: 'browser_close', arguments: {}, timeoutMs: 3000 });
    } finally {
      wss.close();
      server.close();
    }
  });

  it('parses macOS/desktop list_apps [frontmost, ...] and get_app_state Window/App= formats cleanly', async () => {
    const {
      parseForegroundContextFromListAppsForTest,
      parseForegroundContextFromAppStateForTest,
    } = await import('../../src/node/computer-use-runner.js');

    expect(parseForegroundContextFromListAppsForTest(
      'Google Chrome \u2014 com.google.Chrome [frontmost, running, last-used=2026-12-15, uses=10]\nTerminal \u2014 com.apple.Terminal [running, last-used=2026-12-15, uses=4]',
    )).toEqual({
      app: 'Google Chrome',
      appId: 'com.google.Chrome',
    });

    expect(parseForegroundContextFromAppStateForTest(
      'App=com.google.Chrome (pid 48079)\nWindow: "\u5317\u4eac_\u767e\u5ea6\u641c\u7d22 - Google Chrome", App: Google Chrome.\n0 standard window \u5317\u4eac',
    )).toEqual({
      app: 'Google Chrome',
      appId: 'com.google.Chrome',
      windowTitle: '\u5317\u4eac_\u767e\u5ea6\u641c\u7d22 - Google Chrome',
    });

    // Does not misclassify running/inactive without frontmost/active/focused
    expect(parseForegroundContextFromListAppsForTest(
      'Finder \u2014 com.apple.finder [running, inactive]',
    )).toEqual({});

    // Windows open-computer-use single capturable running window format
    expect(parseForegroundContextFromListAppsForTest(
      'ApplicationFrameHost -- ApplicationFrameHost [running, pid=12796, window=\u8bbe\u7f6e]',
    )).toEqual({
      app: 'ApplicationFrameHost',
      appId: 'ApplicationFrameHost',
      windowTitle: '\u8bbe\u7f6e',
    });

    // Multiple Windows [running, pid=...] lines remain ambiguous (fail-closed)
    expect(parseForegroundContextFromListAppsForTest(
      'ApplicationFrameHost -- ApplicationFrameHost [running, pid=12796, window=Settings]\nnotepad -- notepad [running, pid=4321, window=Untitled - Notepad]',
    )).toEqual({});

    // Counterexample: free-text words inside window= (active/focused/frontmost/inactive, commas, parens, brackets)
    // MUST NEVER be parsed as status flags or exclusions in multi-window or single-window listings.
    expect(parseForegroundContextFromListAppsForTest(
      'editor -- editor [running, pid=1234, window=Project active tasks]\nnotes -- notes [running, pid=4231, window=Memo]',
    )).toEqual({});
    expect(parseForegroundContextFromListAppsForTest(
      'editor -- editor [running, pid=1234, window=Project active (focused), [inactive]]\nnotes -- notes [running, pid=4231, window=Memo frontmost]',
    )).toEqual({});
    expect(parseForegroundContextFromListAppsForTest(
      'editor -- editor [running, pid=1234, window=Notes, inactive (hidden) draft]',
    )).toEqual({
      app: 'editor',
      appId: 'editor',
      windowTitle: 'Notes, inactive (hidden) draft',
    });
  });

  it.skipIf(process.platform !== 'linux')('stops multi-window Windows keyword title ambiguity fail-closed and propagates AbortSignal across action_batch & browser_batch without trailing work', async () => {
    const http = await import('node:http');
    const { WebSocketServer } = await import('ws');
    const { runComputerUseTool, closeComputerUseRuntimeForProcessExit } = await import('../../src/node/computer-use-runner.js');

    // 1. Multi-window Windows list_apps where first title contains "active (focused)" MUST fail closed and dispatch ZERO clicks
    const dir = mkdtempSync(join(tmpdir(), 'imcodes-abort-ocu-'));
    const callsFile = join(dir, 'calls.log');
    const stub = join(dir, 'fake-ocu-abort.sh');
    writeFileSync(stub, `#!/bin/sh
LOG="${callsFile}"
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\\([0-9][0-9]*\\).*/\\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":"2024-11-05","capabilities":{},"serverInfo":{"name":"fake-abort-ocu","version":"1.0"}}}\\n' "$id"
      ;;
    *'"method":"tools/call"'*)
      tool=$(printf '%s' "$line" | sed -n 's/.*"name":"\\([^"]*\\)".*/\\1/p')
      printf '%s\\n' "$tool" >> "$LOG"
      if [ "$tool" = "list_apps" ]; then
        printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"text","text":"editor -- editor [running, pid=1234, window=Project active (focused), [inactive]]\\\\nnotes -- notes [running, pid=4231, window=Memo]"}]}}\\n' "$id"
      elif [ "$tool" = "get_app_state" ]; then
        printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"text","text":"App: editor\\\\nWindow: Project"}]}}\\n' "$id"
      else
        printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"text","text":"ok"}]}}\\n' "$id"
      fi
      ;;
  esac
done
`, { mode: 0o755 });
    const prevEnv = process.env.IMCODES_COMPUTER_USE_EXE;
    process.env.IMCODES_COMPUTER_USE_EXE = stub;
    await closeComputerUseRuntimeForProcessExit();
    try {
      writeFileSync(callsFile, '');
      const ambigRes = await runComputerUseTool({
        correlationId: 'corr_multi_win_keywords',
        tool: 'action_batch',
        arguments: {
          stopOnWindowChange: true,
          steps: [{ tool: 'click', arguments: { x: 10, y: 20 } }],
          returnStateAfter: 'app_state',
        },
        timeoutMs: 5_000,
      });
      expect(ambigRes.ok).toBe(false);
      expect(ambigRes.error).toContain('foreground_identity_unavailable:missing_app');
      const recorded = readFileSync(callsFile, 'utf8').trim().split(/\r?\n/).filter(Boolean);
      expect(recorded).toContain('list_apps');
      expect(recorded).not.toContain('click');

      // 2. action_batch sleep abort settles promptly (<500ms), cancels remaining steps and trailing get_app_state
      writeFileSync(callsFile, '');
      const acDesktop = new AbortController();
      setTimeout(() => acDesktop.abort(), 40);
      const t0 = Date.now();
      const desktopAborted = await runComputerUseTool({
        correlationId: 'corr_desktop_sleep_abort',
        tool: 'action_batch',
        arguments: {
          stopOnWindowChange: false,
          returnStateAfter: 'snapshot',
          steps: [
            { tool: 'sleep', arguments: { ms: 2_000 } },
            { tool: 'click', arguments: { x: 1, y: 2 } },
          ],
        },
        timeoutMs: 5_000,
      }, { signal: acDesktop.signal });
      expect(Date.now() - t0).toBeLessThan(1_000);
      expect(desktopAborted.ok).toBe(false);
      expect(desktopAborted.error).toContain('aborted');
      const desktopSummary = JSON.parse(desktopAborted.content[0]!.text!);
      expect(desktopSummary).toMatchObject({ stoppedEarly: true, completedSteps: 0 });
      const desktopCalls = readFileSync(callsFile, 'utf8').trim().split(/\r?\n/).filter(Boolean);
      expect(desktopCalls).toEqual([]);
    } finally {
      if (prevEnv === undefined) delete process.env.IMCODES_COMPUTER_USE_EXE;
      else process.env.IMCODES_COMPUTER_USE_EXE = prevEnv;
      await closeComputerUseRuntimeForProcessExit();
      rmSync(dir, { recursive: true, force: true });
    }

    // 3. browser_batch AbortSignal interrupts browser_wait_for / sleep immediately and skips trailing snapshot
    const server = http.createServer((req, res) => {
      if (req.url === '/json/version') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ 'User-Agent': 'HeadlessChrome/130.0.0.0' }));
        return;
      }
      if (req.url?.startsWith('/json/new')) {
        const addr = server.address() as { port: number };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${addr.port}/page` }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const wss = new WebSocketServer({ server });
    const cdpMethods: string[] = [];
    wss.on('connection', (ws) => {
      ws.on('message', (raw) => {
        const req = JSON.parse(String(raw)) as { id: number; method: string; params?: { expression?: string } };
        cdpMethods.push(req.method);
        let result: unknown = {};
        if (req.method === 'Runtime.evaluate') {
          const expr = req.params?.expression ?? '';
          result = expr === 'navigator.userAgent'
            ? { result: { value: 'Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36' } }
            : { result: { value: false } };
        }
        ws.send(JSON.stringify({ id: req.id, result }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}`;
    try {
      await runComputerUseTool({ correlationId: 'corr_ab_open', tool: 'browser_open', arguments: { cdpEndpoint: base, returnSnapshotAfter: false }, timeoutMs: 3_000 });
      cdpMethods.length = 0;
      const acBrowser = new AbortController();
      setTimeout(() => acBrowser.abort(), 60);
      const t1 = Date.now();
      const browserAborted = await runComputerUseTool({
        correlationId: 'corr_ab_wait_abort',
        tool: 'browser_batch',
        arguments: {
          returnSnapshotAfter: true,
          steps: [
            { tool: 'browser_wait_for', arguments: { selector: '#never', timeoutMs: 5_000, pollIntervalMs: 1_000 } },
            { tool: 'browser_click', arguments: { selector: '#after' } },
          ],
        },
        timeoutMs: 8_000,
      }, { signal: acBrowser.signal });
      expect(Date.now() - t1).toBeLessThan(1_000);
      expect(browserAborted.ok).toBe(false);
      expect(browserAborted.error).toContain('aborted');
      expect(cdpMethods).not.toContain('Page.captureScreenshot');
      await runComputerUseTool({ correlationId: 'corr_ab_close', tool: 'browser_close', arguments: {}, timeoutMs: 3_000 });
    } finally {
      wss.close();
      server.close();
    }
  });

  it('closes connecting and partially initialized CDP WebSockets cleanly on abort or browser_close without UA fallback', async () => {
    const http = await import('node:http');
    const { WebSocketServer } = await import('ws');
    const { runComputerUseTool, closeComputerUseRuntimeForProcessExit } = await import('../../src/node/computer-use-runner.js');

    let upgradeDelayMs = 0;
    let hangMethod: 'Page.enable' | 'Emulation.setUserAgentOverride' | null = null;
    let onHungMethod: (() => void) | null = null;
    const cdpMethods: string[] = [];

    const server = http.createServer((req, res) => {
      if (req.url === '/json/version') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ 'User-Agent': 'HeadlessChrome/130.0.0.0' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const wss = new WebSocketServer({ noServer: true });
    server.on('upgrade', (req, socket, head) => {
      const complete = () => {
        if (socket.destroyed) return;
        wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
      };
      if (upgradeDelayMs > 0) setTimeout(complete, upgradeDelayMs);
      else complete();
    });
    wss.on('connection', (ws) => {
      ws.on('message', (raw) => {
        const req = JSON.parse(String(raw)) as { id: number; method: string; params?: { expression?: string } };
        cdpMethods.push(req.method);
        if (hangMethod && req.method === hangMethod) {
          onHungMethod?.();
          return;
        }
        let result: unknown = {};
        if (req.method === 'Runtime.evaluate') {
          const expr = req.params?.expression ?? '';
          result = expr === 'navigator.userAgent'
            ? { result: { value: 'Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36' } }
            : { result: { value: '' } };
        }
        ws.send(JSON.stringify({ id: req.id, result }));
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };
    const pageEndpoint = `ws://127.0.0.1:${addr.port}/devtools/page/a`;
    const openClients = () => Array.from(wss.clients).filter((client) => client.readyState === client.OPEN);

    try {
      // 1. Delayed WS handshake aborted via AbortSignal -> prompt abort, zero open WS even past delay
      upgradeDelayMs = 220;
      const acHandshake = new AbortController();
      setTimeout(() => acHandshake.abort(), 35);
      const tHandshake = Date.now();
      const handshakeAborted = await runComputerUseTool({
        correlationId: 'corr_cdp_handshake_abort',
        tool: 'browser_open',
        arguments: { cdpEndpoint: pageEndpoint, returnSnapshotAfter: false },
        timeoutMs: 2_000,
      }, { signal: acHandshake.signal });
      expect(Date.now() - tHandshake).toBeLessThan(500);
      expect(handshakeAborted.ok).toBe(false);
      expect(handshakeAborted.error).toContain('aborted');
      await new Promise((r) => setTimeout(r, 280));
      expect(openClients()).toHaveLength(0);

      // 2. Delayed WS handshake interrupted by concurrent browser_close -> prompt stop, zero open WS
      upgradeDelayMs = 220;
      const pendingOpen = runComputerUseTool({
        correlationId: 'corr_cdp_handshake_close',
        tool: 'browser_open',
        arguments: { cdpEndpoint: pageEndpoint, returnSnapshotAfter: false },
        timeoutMs: 2_000,
      });
      await new Promise((r) => setTimeout(r, 35));
      const closeRes = await runComputerUseTool({
        correlationId: 'corr_cdp_handshake_close_trigger',
        tool: 'browser_close',
        arguments: {},
        timeoutMs: 2_000,
      });
      expect(closeRes.ok).toBe(true);
      const openAfterClose = await pendingOpen;
      expect(openAfterClose.ok).toBe(false);
      await new Promise((r) => setTimeout(r, 280));
      expect(openClients()).toHaveLength(0);

      // 3. Hung Page.enable aborted on receipt -> closes client immediately without leaving unowned WS
      upgradeDelayMs = 0;
      cdpMethods.length = 0;
      hangMethod = 'Page.enable';
      const acEnable = new AbortController();
      onHungMethod = () => acEnable.abort();
      const tEnable = Date.now();
      const enableAborted = await runComputerUseTool({
        correlationId: 'corr_cdp_enable_abort',
        tool: 'browser_open',
        arguments: { cdpEndpoint: pageEndpoint, returnSnapshotAfter: false },
        timeoutMs: 2_000,
      }, { signal: acEnable.signal });
      expect(Date.now() - tEnable).toBeLessThan(500);
      expect(enableAborted.ok).toBe(false);
      expect(enableAborted.error).toContain('aborted');
      await vi.waitFor(() => expect(openClients()).toHaveLength(0), { timeout: 500 });
      expect(cdpMethods).toEqual(['Page.enable']);

      // 4. Hung Emulation.setUserAgentOverride aborted on receipt -> closes WS and MUST NOT dispatch Network fallback
      cdpMethods.length = 0;
      hangMethod = 'Emulation.setUserAgentOverride';
      const acUa = new AbortController();
      onHungMethod = () => acUa.abort();
      const uaAborted = await runComputerUseTool({
        correlationId: 'corr_cdp_ua_abort',
        tool: 'browser_open',
        arguments: { cdpEndpoint: pageEndpoint, returnSnapshotAfter: false },
        timeoutMs: 2_000,
      }, { signal: acUa.signal });
      expect(uaAborted.ok).toBe(false);
      expect(uaAborted.error).toContain('aborted');
      await vi.waitFor(() => expect(openClients()).toHaveLength(0), { timeout: 500 });
      expect(cdpMethods).not.toContain('Network.setUserAgentOverride');

      // 5. Subsequent clean browser_open reconnects without leakage, and browser_close shuts down cleanly
      hangMethod = null;
      onHungMethod = null;
      cdpMethods.length = 0;
      const recovered = await runComputerUseTool({
        correlationId: 'corr_cdp_recover',
        tool: 'browser_open',
        arguments: { cdpEndpoint: pageEndpoint, returnSnapshotAfter: false },
        timeoutMs: 2_000,
      });
      expect(recovered.ok).toBe(true);
      expect(cdpMethods).not.toContain('Runtime.enable');
      expect(openClients()).toHaveLength(1);
      await runComputerUseTool({ correlationId: 'corr_cdp_recover_close', tool: 'browser_close', arguments: {}, timeoutMs: 2_000 });
      await vi.waitFor(() => expect(openClients()).toHaveLength(0), { timeout: 500 });
      await closeComputerUseRuntimeForProcessExit();
    } finally {
      for (const client of wss.clients) client.terminate();
      wss.close();
      server.close();
    }
  });

  it('opens blank target, configures userAgentMetadata before navigate, skips Runtime.enable, and falls back when userAgentMetadata fails', async () => {
    const http = await import('node:http');
    const { WebSocketServer } = await import('ws');
    const { runComputerUseTool, closeComputerUseRuntimeForProcessExit } = await import('../../src/node/computer-use-runner.js');

    const newTargetUrls: string[] = [];
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const server = http.createServer((req, res) => {
      if (req.url === '/json/version') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ 'User-Agent': 'HeadlessChrome/130.0.0.0' }));
        return;
      }
      if (req.url?.startsWith('/json/new')) {
        newTargetUrls.push(req.url);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${(server.address() as { port: number }).port}/devtools/page/new1`, id: 'new1' }));
        return;
      }
      if (req.url?.startsWith('/json/close/')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({}));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const wss = new WebSocketServer({ noServer: true });
    server.on('upgrade', (req, socket, head) => {
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
    });
    wss.on('connection', (ws) => {
      ws.on('message', (raw) => {
        const req = JSON.parse(String(raw)) as { id: number; method: string; params?: Record<string, unknown> };
        const params = req.params ?? {};
        calls.push({ method: req.method, params });
        if (req.method === 'Emulation.setUserAgentOverride' && params.userAgentMetadata !== undefined) {
          ws.send(JSON.stringify({ id: req.id, error: { code: -32602, message: 'userAgentMetadata not supported' } }));
          return;
        }
        if (req.method === 'Page.navigate') {
          ws.send(JSON.stringify({ id: req.id, result: { frameId: 'f1', loaderId: 'l1' } }));
          ws.send(JSON.stringify({ method: 'Page.loadEventFired', params: { timestamp: 1 } }));
          return;
        }
        if (req.method === 'Runtime.evaluate') {
          const expr = String(params.expression ?? '');
          const value = expr === 'navigator.userAgent'
            ? 'Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36'
            : expr === 'location.href'
              ? 'about:blank'
              : null;
          ws.send(JSON.stringify({ id: req.id, result: { result: { value } } }));
          return;
        }
        ws.send(JSON.stringify({ id: req.id, result: {} }));
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };
    try {
      const openRes = await runComputerUseTool({
        correlationId: 'corr_stealth_order',
        tool: 'browser_open',
        arguments: {
          cdpEndpoint: `http://127.0.0.1:${addr.port}`,
          url: 'https://example.test/target',
          returnSnapshotAfter: false,
        },
        timeoutMs: 3_000,
      });
      expect(openRes.ok).toBe(true);
      expect(newTargetUrls).toEqual(['/json/new?about%3Ablank']);
      const methods = calls.map((c) => c.method);
      expect(methods).not.toContain('Runtime.enable');
      expect(methods).not.toContain('Page.addScriptToEvaluateOnNewDocument');
      const pageEnableIdx = methods.indexOf('Page.enable');
      const uaIdx = methods.indexOf('Emulation.setUserAgentOverride');
      const navigateIdx = methods.indexOf('Page.navigate');
      expect(pageEnableIdx).toBeGreaterThanOrEqual(0);
      expect(uaIdx).toBeGreaterThan(pageEnableIdx);
      expect(navigateIdx).toBeGreaterThan(uaIdx);
      const uaCalls = calls.filter((c) => c.method === 'Emulation.setUserAgentOverride');
      expect(uaCalls).toHaveLength(2);
      expect(uaCalls[0]!.params.userAgentMetadata).toBeDefined();
      expect(uaCalls[1]!.params.userAgentMetadata).toBeUndefined();
      expect(String(uaCalls[1]!.params.userAgent)).not.toContain('HeadlessChrome');
      await runComputerUseTool({ correlationId: 'corr_stealth_close', tool: 'browser_close', arguments: {}, timeoutMs: 2_000 });
      await closeComputerUseRuntimeForProcessExit();
    } finally {
      for (const client of wss.clients) client.terminate();
      wss.close();
      server.close();
    }
  });

  it('fails fast without waiting full CDP timeout when spawned browser process exits before CDP opens', async () => {
    if (process.platform === 'win32') return;
    const { runComputerUseTool, closeComputerUseRuntimeForProcessExit } = await import('../../src/node/computer-use-runner.js');
    const dir = mkdtempSync(join(tmpdir(), 'imcodes-cu-fast-exit-'));
    try {
      const exe = join(dir, 'exit2.sh');
      writeFileSync(exe, '#!/bin/sh\nexit 2\n', 'utf8');
      chmodSync(exe, 0o755);
      const t0 = Date.now();
      const res = await runComputerUseTool({
        correlationId: 'corr_fast_exit',
        tool: 'browser_open',
        arguments: { executablePath: exe, returnSnapshotAfter: false },
        timeoutMs: 10_000,
      });
      expect(res.ok).toBe(false);
      expect(res.error).toContain('browser_process_exited_before_cdp:code_2');
      expect(Date.now() - t0).toBeLessThan(2_500);
      await closeComputerUseRuntimeForProcessExit();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('parses and gates macOS lsappinfo lightweight foreground probes with transparent fallback', async () => {
    const {
      parseMacosLsappinfoForegroundForTest,
      probeMacosLsappinfoForegroundForTest,
      shouldUseMacosLsappinfoForegroundProbeForTest,
    } = await import('../../src/node/computer-use-runner.js');

    expect(parseMacosLsappinfoForegroundForTest(
      ' "LSDisplayName"="Google Chrome" "CFBundleName"="Chrome" "bundleID"="com.google.Chrome" ',
    )).toEqual({ app: 'Google Chrome', appId: 'com.google.Chrome' });
    expect(parseMacosLsappinfoForegroundForTest(
      'name="Finder" CFBundleIdentifier="com.apple.finder"',
    )).toEqual({ app: 'Finder', appId: 'com.apple.finder' });
    expect(parseMacosLsappinfoForegroundForTest(
      '"LSDisplayName"="My \\"Quoted\\" App" bundleID=!!none',
    )).toEqual({ app: 'My "Quoted" App' });
    expect(parseMacosLsappinfoForegroundForTest(
      'name=[ NULL ] "CFBundleName"=!!none "bundleID"="com.example.empty"',
    )).toBeNull();

    const officialAidesk = '/Library/Application Support/imcodes-node/aiDesk.to by IM.codes.app/Contents/MacOS/aidesk-agent';
    const officialOcu = '/Library/Application Support/imcodes-node/Open Computer Use.app/Contents/MacOS/OpenComputerUse';
    expect(shouldUseMacosLsappinfoForegroundProbeForTest({ platform: 'darwin', binary: officialAidesk, env: {} })).toBe(true);
    expect(shouldUseMacosLsappinfoForegroundProbeForTest({ platform: 'darwin', binary: officialOcu, env: {} })).toBe(true);
    expect(shouldUseMacosLsappinfoForegroundProbeForTest({
      platform: 'darwin',
      binary: officialAidesk,
      env: { IMCODES_COMPUTER_USE_EXE: '/tmp/fake-ocu' },
    })).toBe(false);
    expect(shouldUseMacosLsappinfoForegroundProbeForTest({
      platform: 'darwin',
      binary: officialAidesk,
      env: { IMCODES_COMPUTER_USE_HELPER_DIR: '/tmp/fake-dir' },
    })).toBe(false);
    expect(shouldUseMacosLsappinfoForegroundProbeForTest({ platform: 'darwin', binary: '/tmp/open-computer-use', env: {} })).toBe(false);
    expect(shouldUseMacosLsappinfoForegroundProbeForTest({ platform: 'linux', binary: officialAidesk, env: {} })).toBe(false);

    // RootAqua uses launchctl asuser <uid> /usr/bin/lsappinfo
    const rootCalls: Array<{ file: string; args: string[]; timeoutMs: number }> = [];
    const rootCtx = await probeMacosLsappinfoForegroundForTest({
      deadlineMs: Date.now() + 5_000,
      isRoot: () => true,
      resolveAquaUid: async () => 501,
      execText: async (file, args, timeoutMs) => {
        rootCalls.push({ file, args, timeoutMs });
        if (args.includes('front')) return { stdout: 'ASN:0x0-0x1b01b:\n', stderr: '', timedOut: false };
        return { stdout: '"LSDisplayName"="Safari" "bundleID"="com.apple.Safari"', stderr: '', timedOut: false };
      },
    });
    expect(rootCtx).toEqual({ app: 'Safari', appId: 'com.apple.Safari' });
    expect(rootCalls).toHaveLength(2);
    expect(rootCalls[0]).toMatchObject({ file: '/bin/launchctl', args: ['asuser', '501', '/usr/bin/lsappinfo', 'front'] });
    expect(rootCalls[1]).toMatchObject({
      file: '/bin/launchctl',
      args: ['asuser', '501', '/usr/bin/lsappinfo', 'info', '-only', 'name', '-only', 'bundleID', 'ASN:0x0-0x1b01b:'],
    });
    expect(rootCalls[0]!.timeoutMs).toBeLessThanOrEqual(1_500);

    // Fallback returns null cleanly on error/timeout/invalid ASN
    expect(await probeMacosLsappinfoForegroundForTest({
      deadlineMs: Date.now() + 5_000,
      isRoot: () => false,
      execText: async () => ({ stdout: '', stderr: 'timed out', timedOut: true, error: 'timed out' }),
    })).toBeNull();
    expect(await probeMacosLsappinfoForegroundForTest({
      deadlineMs: Date.now() + 5_000,
      isRoot: () => false,
      execText: async () => ({ stdout: 'bad-token\n', stderr: '', timedOut: false }),
    })).toBeNull();
    const ac = new AbortController();
    ac.abort();
    await expect(probeMacosLsappinfoForegroundForTest({
      deadlineMs: Date.now() + 5_000,
      signal: ac.signal,
      isRoot: () => false,
      execText: async () => ({ stdout: 'ASN:0x0-0x1:\n', stderr: '', timedOut: false }),
    })).rejects.toThrow('aborted');

    // RootAqua UID resolution failure/timeout falls back to null (allowing list_apps) instead of throwing,
    // while real batch deadline expiration or AbortSignal abort propagates cleanly.
    expect(await probeMacosLsappinfoForegroundForTest({
      deadlineMs: Date.now() + 5_000,
      isRoot: () => true,
      resolveAquaUid: async () => { throw new Error('no_active_gui_session'); },
      execText: async () => ({ stdout: '', stderr: '', timedOut: false }),
    })).toBeNull();
    expect(await probeMacosLsappinfoForegroundForTest({
      deadlineMs: Date.now() + 5_000,
      isRoot: () => true,
      resolveAquaUid: () => new Promise(() => {}),
      execText: async () => ({ stdout: '', stderr: '', timedOut: false }),
    })).toBeNull();
    await expect(probeMacosLsappinfoForegroundForTest({
      deadlineMs: Date.now() + 40,
      isRoot: () => true,
      resolveAquaUid: () => new Promise(() => {}),
      execText: async () => ({ stdout: '', stderr: '', timedOut: false }),
    })).rejects.toThrow(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED);
    const acUid = new AbortController();
    setTimeout(() => acUid.abort(), 30);
    await expect(probeMacosLsappinfoForegroundForTest({
      deadlineMs: Date.now() + 5_000,
      signal: acUid.signal,
      isRoot: () => true,
      resolveAquaUid: () => new Promise(() => {}),
      execText: async () => ({ stdout: '', stderr: '', timedOut: false }),
    })).rejects.toThrow('aborted');

    // Recomputes remaining front budget after UID lookup and rejects if UID lookup consumed the batch deadline
    let frontCalledAfterExpiredUid = false;
    await expect(probeMacosLsappinfoForegroundForTest({
      deadlineMs: Date.now() + 45,
      isRoot: () => true,
      resolveAquaUid: async () => {
        await new Promise((r) => setTimeout(r, 70));
        return 501;
      },
      execText: async () => {
        frontCalledAfterExpiredUid = true;
        return { stdout: 'ASN:0x0-0x1:\n', stderr: '', timedOut: false };
      },
    })).rejects.toThrow(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED);
    expect(frontCalledAfterExpiredUid).toBe(false);

    const postUidTimeouts: number[] = [];
    const tightCtx = await probeMacosLsappinfoForegroundForTest({
      deadlineMs: Date.now() + 260,
      isRoot: () => true,
      resolveAquaUid: async () => {
        await new Promise((r) => setTimeout(r, 110));
        return 501;
      },
      execText: async (_file, args, timeoutMs) => {
        postUidTimeouts.push(timeoutMs);
        if (args.includes('front')) return { stdout: 'ASN:0x0-0x1b01b:\n', stderr: '', timedOut: false };
        return { stdout: '"LSDisplayName"="Safari" "bundleID"="com.apple.Safari"', stderr: '', timedOut: false };
      },
    });
    expect(tightCtx).toEqual({ app: 'Safari', appId: 'com.apple.Safari' });
    expect(postUidTimeouts[0]).toBeLessThanOrEqual(170);

    // Deterministic regression: when remaining batch budget <= 1500ms and uidTimer / frontOut / infoOut
    // fires 1ms early (opts.deadlineMs - Date.now() === 1 > 0), DEADLINE_EXCEEDED must still be thrown,
    // whereas early non-deadline UID rejection or long-budget probe timeout still falls back to null.
    let fakeNow = 1_000_000;
    const dateNowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    try {
      // 1. uidTimer fires 1ms early (deadlineMs - Date.now() === 1) with remFront = 45 <= 1500 -> DEADLINE_EXCEEDED
      let frontCalledEarlyUid = false;
      await expect(probeMacosLsappinfoForegroundForTest({
        deadlineMs: fakeNow + 45,
        isRoot: () => true,
        resolveAquaUid: () => {
          fakeNow = 1_000_044;
          return new Promise(() => {});
        },
        execText: async () => {
          frontCalledEarlyUid = true;
          return { stdout: 'ASN:0x0-0x1:\n', stderr: '', timedOut: false };
        },
      })).rejects.toThrow(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED);
      expect(frontCalledEarlyUid).toBe(false);

      // 2. frontOut.timedOut with remFrontNow = 45 <= 1500 and Date.now() 1ms short -> DEADLINE_EXCEEDED
      fakeNow = 2_000_000;
      await expect(probeMacosLsappinfoForegroundForTest({
        deadlineMs: fakeNow + 45,
        isRoot: () => false,
        execText: async () => {
          fakeNow = 2_000_044;
          return { stdout: '', stderr: 'timed out', timedOut: true, error: 'timed out' };
        },
      })).rejects.toThrow(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED);

      // 3. infoOut.timedOut with remInfo = 45 <= 1500 and Date.now() 1ms short -> DEADLINE_EXCEEDED
      fakeNow = 3_000_000;
      await expect(probeMacosLsappinfoForegroundForTest({
        deadlineMs: fakeNow + 45,
        isRoot: () => false,
        execText: async (_file, args) => {
          if (args.includes('front')) {
            fakeNow = 3_000_010;
            return { stdout: 'ASN:0x0-0x1b01b:\n', stderr: '', timedOut: false };
          }
          fakeNow = 3_000_044;
          return { stdout: '', stderr: 'timed out', timedOut: true, error: 'timed out' };
        },
      })).rejects.toThrow(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED);

      // 4. Tight batch budget (remFront = 45) but resolveAquaUid rejects immediately (not timer) -> falls back to null
      fakeNow = 4_000_000;
      expect(await probeMacosLsappinfoForegroundForTest({
        deadlineMs: fakeNow + 45,
        isRoot: () => true,
        resolveAquaUid: async () => {
          fakeNow = 4_000_005;
          throw new Error('no_active_gui_session');
        },
        execText: async () => ({ stdout: '', stderr: '', timedOut: false }),
      })).toBeNull();

      // 5. Long batch budget (deadlineMs = now + 5000) with infoOut.timedOut -> falls back to null
      fakeNow = 5_000_000;
      expect(await probeMacosLsappinfoForegroundForTest({
        deadlineMs: fakeNow + 5_000,
        isRoot: () => false,
        execText: async (_file, args) => {
          if (args.includes('front')) return { stdout: 'ASN:0x0-0x1b01b:\n', stderr: '', timedOut: false };
          fakeNow = 5_001_500;
          return { stdout: '', stderr: 'timed out', timedOut: true, error: 'timed out' };
        },
      })).toBeNull();
    } finally {
      dateNowSpy.mockRestore();
    }
  });

  it.skipIf(process.platform !== 'linux')('executes stepDelayMs and delayBeforeMs before action_batch foreground probes, tightens get_app_state probe, and supports browser_batch delays', async () => {
    const http = await import('node:http');
    const { WebSocketServer } = await import('ws');
    const { runComputerUseTool, closeComputerUseRuntimeForProcessExit } = await import('../../src/node/computer-use-runner.js');

    // 1. action_batch stub recording millisecond-resolution call timestamps & exact tool arguments
    const dir = mkdtempSync(join(tmpdir(), 'imcodes-cu-delay-ab-'));
    const logFile = join(dir, 'events.log');
    const lmodeFile = join(dir, 'lmode.txt');
    const stub = join(dir, 'fake-ocu-delay.sh');
    writeFileSync(stub, `#!/bin/sh
LOG="${logFile}"
LMODE="${lmodeFile}"
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\\([0-9][0-9]*\\).*/\\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":"2024-11-05","capabilities":{},"serverInfo":{"name":"fake-delay-ocu","version":"1.0"}}}\\n' "$id"
      ;;
    *'"method":"tools/call"'*)
      tool=$(printf '%s' "$line" | sed -n 's/.*"name":"\\([^"]*\\)".*/\\1/p')
      ts=$(node -e 'process.stdout.write(String(Date.now()))')
      printf '%s|%s|%s\\n' "$ts" "$tool" "$line" >> "$LOG"
      lmode=$(cat "$LMODE" 2>/dev/null || echo "normal")
      if [ "$tool" = "list_apps" ]; then
        if [ "$lmode" = "no_title" ]; then
          printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"text","text":"{\\"activeApp\\":\\"Notes\\"}"}]}}\\n' "$id"
        else
          printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"text","text":"{\\"activeApp\\":\\"Notes\\",\\"windowTitle\\":\\"Inbox\\"}"}]}}\\n' "$id"
        fi
      elif [ "$tool" = "get_app_state" ]; then
        printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"text","text":"App: Notes\\\\nWindow: Inbox\\\\n[0] button \\"OK\\""}]}}\\n' "$id"
      else
        printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"text","text":"ok"}]}}\\n' "$id"
      fi
      ;;
  esac
done
`);
    chmodSync(stub, 0o755);

    const prevExe = process.env.IMCODES_COMPUTER_USE_EXE;
    process.env.IMCODES_COMPUTER_USE_EXE = stub;
    await closeComputerUseRuntimeForProcessExit();

    try {
      // Verify tightened get_app_state probe params when list_apps lacks windowTitle
      writeFileSync(lmodeFile, 'no_title');
      writeFileSync(logFile, '');
      const tightRes = await runComputerUseTool({
        correlationId: 'corr_tight_probe',
        tool: 'action_batch',
        arguments: {
          stopOnWindowChange: true,
          returnStateAfter: 'none',
          steps: [{ tool: 'click', arguments: { x: 1, y: 1 } }],
        },
        timeoutMs: 5_000,
      });
      expect(tightRes.ok).toBe(true);
      const tightLog = readFileSync(logFile, 'utf8').split('\n').filter(Boolean);
      const probeStateLine = tightLog.find((l) => l.includes('|get_app_state|'));
      expect(probeStateLine).toBeDefined();
      expect(probeStateLine).toContain('"text_limit":200');
      expect(probeStateLine).toContain('"max_tree_nodes":5');
      expect(probeStateLine).toContain('"max_tree_depth":2');

      // Verify stepDelayMs + delayBeforeMs ordering (delay happens BEFORE step probe) & sleep interaction
      writeFileSync(lmodeFile, 'normal');
      writeFileSync(logFile, '');
      const batchRes = await runComputerUseTool({
        correlationId: 'corr_delay_order',
        tool: 'action_batch',
        arguments: {
          app: 'Notes',
          stopOnWindowChange: true,
          stepDelayMs: 400,
          returnStateAfter: 'none',
          steps: [
            { tool: 'click', arguments: { x: 1, y: 1 } },
            { tool: 'click', arguments: { x: 2, y: 2 }, delayBeforeMs: 0 },
            { tool: 'sleep', arguments: { ms: 20 } },
            { tool: 'click', arguments: { x: 3, y: 3 } },
            { tool: 'click', arguments: { x: 4, y: 4 }, delayBeforeMs: 250 },
          ],
        },
        timeoutMs: 5_000,
      });
      expect(batchRes.ok).toBe(true);
      const summary = JSON.parse(batchRes.content[0]!.text!) as { completedSteps: number; stoppedEarly: boolean };
      expect(summary.completedSteps).toBe(5);
      expect(summary.stoppedEarly).toBe(false);

      const events = readFileSync(logFile, 'utf8').trim().split('\n').map((line) => {
        const [tsStr, tool] = line.split('|');
        return { ts: Number(tsStr), tool: tool! };
      });
      const clickEvents = events.filter((e) => e.tool === 'click');
      const listEvents = events.filter((e) => e.tool === 'list_apps');
      expect(clickEvents).toHaveLength(4);
      expect(listEvents).toHaveLength(5);
      // Step 4 had delayBeforeMs=250 BEFORE its list_apps foreground probe!
      const step3ClickTs = clickEvents[2]!.ts;
      const step4ProbeTs = listEvents[4]!.ts;
      expect(step4ProbeTs - step3ClickTs).toBeGreaterThanOrEqual(200);
      // Step 1 had delayBeforeMs=0 overriding stepDelayMs=400 -> ran promptly after step 0
      expect(listEvents[1]!.ts - clickEvents[0]!.ts).toBeLessThan(300);

      // Randomized stepDelayMs + deadline exhaustion during delay
      writeFileSync(logFile, '');
      const dlRes = await runComputerUseTool({
        correlationId: 'corr_delay_deadline',
        tool: 'action_batch',
        arguments: {
          app: 'Notes',
          returnStateAfter: 'none',
          steps: [
            { tool: 'click', arguments: { x: 1, y: 1 } },
            { tool: 'click', arguments: { x: 2, y: 2 }, delayBeforeMs: [1500, 1500] },
          ],
        },
        timeoutMs: 1_000,
      });
      expect(dlRes.ok).toBe(false);
      expect(dlRes.timedOut).toBe(true);
      const dlSummary = JSON.parse(dlRes.content[0]!.text!) as { completedSteps: number; failedStepIndex: number };
      expect(dlSummary.completedSteps).toBe(1);
      expect(dlSummary.failedStepIndex).toBe(1);

      // AbortSignal during stepDelayMs
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 40);
      const tAbort = Date.now();
      const abortRes = await runComputerUseTool({
        correlationId: 'corr_delay_abort',
        tool: 'action_batch',
        arguments: {
          app: 'Notes',
          returnStateAfter: 'none',
          steps: [
            { tool: 'click', arguments: { x: 1, y: 1 } },
            { tool: 'click', arguments: { x: 2, y: 2 }, delayBeforeMs: 2_000 },
          ],
        },
        timeoutMs: 5_000,
      }, { signal: ac.signal });
      expect(abortRes.ok).toBe(false);
      expect(Date.now() - tAbort).toBeLessThan(800);
      expect(abortRes.error).toContain('aborted');
    } finally {
      if (prevExe === undefined) delete process.env.IMCODES_COMPUTER_USE_EXE;
      else process.env.IMCODES_COMPUTER_USE_EXE = prevExe;
      await closeComputerUseRuntimeForProcessExit();
      rmSync(dir, { recursive: true, force: true });
    }

    // 2. browser_batch stepDelayMs / delayBeforeMs / deadline / abort coverage
    const cdpTimes: Array<{ method: string; ts: number }> = [];
    let wsEndpoint = '';
    const server = http.createServer((req, res) => {
      if (req.url === '/json/version') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ 'User-Agent': 'HeadlessChrome/130.0.0.0' }));
        return;
      }
      if (req.url?.startsWith('/json/new')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ webSocketDebuggerUrl: wsEndpoint }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const wss = new WebSocketServer({ noServer: true });
    server.on('upgrade', (req, socket, head) => {
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
    });
    wss.on('connection', (ws) => {
      ws.on('message', (raw) => {
        const req = JSON.parse(String(raw)) as { id: number; method: string; params?: Record<string, unknown> };
        cdpTimes.push({ method: req.method, ts: Date.now() });
        if (req.method === 'Page.navigate') {
          ws.send(JSON.stringify({ id: req.id, result: { frameId: 'f1', loaderId: 'l1' } }));
          ws.send(JSON.stringify({ method: 'Page.loadEventFired', params: { timestamp: 1 } }));
          return;
        }
        if (req.method === 'Runtime.evaluate') {
          const expr = String(req.params?.expression ?? '');
          const value = expr === 'navigator.userAgent'
            ? 'Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36'
            : expr === 'location.href'
              ? 'about:blank'
              : true;
          ws.send(JSON.stringify({ id: req.id, result: { result: { value } } }));
          return;
        }
        ws.send(JSON.stringify({ id: req.id, result: {} }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    wsEndpoint = `ws://127.0.0.1:${port}/devtools/page/delay`;

    try {
      const open = await runComputerUseTool({
        correlationId: 'corr_bb_delay_open',
        tool: 'browser_open',
        arguments: { cdpEndpoint: `http://127.0.0.1:${port}`, url: 'https://delay.test/', returnSnapshotAfter: false },
        timeoutMs: 3_000,
      });
      expect(open.ok).toBe(true);

      cdpTimes.length = 0;
      const bbRes = await runComputerUseTool({
        correlationId: 'corr_bb_delay_run',
        tool: 'browser_batch',
        arguments: {
          returnSnapshotAfter: false,
          stepDelayMs: 400,
          steps: [
            { tool: 'browser_click', arguments: { selector: '#s0' } },
            { tool: 'browser_click', arguments: { selector: '#s1' }, delayBeforeMs: 0 },
            { tool: 'sleep', arguments: { ms: 20 } },
            { tool: 'browser_click', arguments: { selector: '#s3' } },
            { tool: 'browser_click', arguments: { selector: '#s4' }, delayBeforeMs: 250 },
          ],
        },
        timeoutMs: 5_000,
      });
      expect(bbRes.ok).toBe(true);
      expect(cdpTimes.filter((e) => e.method === 'Runtime.evaluate')).toHaveLength(4);
      const evals = cdpTimes.filter((e) => e.method === 'Runtime.evaluate');
      expect(evals[1]!.ts - evals[0]!.ts).toBeLessThan(300);
      expect(evals[3]!.ts - evals[2]!.ts).toBeGreaterThanOrEqual(200);

      const bbTimeout = await runComputerUseTool({
        correlationId: 'corr_bb_delay_timeout',
        tool: 'browser_batch',
        arguments: {
          returnSnapshotAfter: false,
          steps: [
            { tool: 'browser_click', arguments: { selector: '#s0' } },
            { tool: 'browser_click', arguments: { selector: '#s1' }, delayBeforeMs: 1_500 },
          ],
        },
        timeoutMs: 1_000,
      });
      expect(bbTimeout.ok).toBe(false);
      expect(bbTimeout.timedOut).toBe(true);
      expect(bbTimeout.error).toContain('browser_timeout');
      await runComputerUseTool({ correlationId: 'corr_bb_delay_close', tool: 'browser_close', arguments: {}, timeoutMs: 2_000 });
    } finally {
      for (const client of wss.clients) client.terminate();
      wss.close();
      server.close();
    }
  });

  it.skipIf(process.platform !== 'linux')('applies safe retry defaults, explicit overrides, and fail-closed exclusions in action_batch and browser_batch', async () => {
    const http = await import('node:http');
    const { WebSocketServer } = await import('ws');
    const { runComputerUseTool, closeComputerUseRuntimeForProcessExit } = await import('../../src/node/computer-use-runner.js');

    // 1. action_batch stub driven by mode file + call counter
    const dir = mkdtempSync(join(tmpdir(), 'imcodes-cu-retry-ab-'));
    const countFile = join(dir, 'count.txt');
    const modeFile = join(dir, 'mode.txt');
    const stub = join(dir, 'fake-ocu-retry.sh');
    writeFileSync(stub, `#!/bin/sh
COUNT_FILE="${countFile}"
MODE_FILE="${modeFile}"
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\\([0-9][0-9]*\\).*/\\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":"2024-11-05","capabilities":{},"serverInfo":{"name":"fake-retry-ocu","version":"1.0"}}}\\n' "$id"
      ;;
    *'"method":"tools/call"'*)
      tool=$(printf '%s' "$line" | sed -n 's/.*"name":"\\([^"]*\\)".*/\\1/p')
      mode=$(cat "$MODE_FILE" 2>/dev/null || echo "ok")
      if [ "$tool" = "list_apps" ]; then
        c=$(cat "$COUNT_FILE" 2>/dev/null || echo "0")
        if [ "$mode" = "slow_probe_on_retry" ] && [ "$c" -ge 1 ]; then
          sleep 0.93
          printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"text","text":"{\\"activeApp\\":\\"Notes\\",\\"windowTitle\\":\\"Inbox\\"}"}]}}\\n' "$id"
        elif { [ "$mode" = "window_change_on_retry" ] || [ "$mode" = "no_app_state_win_change" ]; } && [ "$c" -ge 1 ]; then
          printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"text","text":"{\\"activeApp\\":\\"OtherApp\\",\\"windowTitle\\":\\"Hijack\\"}"}]}}\\n' "$id"
        else
          printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"text","text":"{\\"activeApp\\":\\"Notes\\",\\"windowTitle\\":\\"Inbox\\"}"}]}}\\n' "$id"
        fi
      elif [ "$tool" = "get_app_state" ]; then
        printf 'get_app_state\\n' >> "${countFile}.calls"
        if [ "$mode" = "no_app_state_refresh_fail" ]; then
          printf '{"jsonrpc":"2.0","id":%s,"result":{"isError":true,"content":[{"type":"text","text":"state_refresh_failed"}]}}\\n' "$id"
        else
          printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"text","text":"App: Notes\\\\nWindow: Inbox"}]}}\\n' "$id"
        fi
      else
        c=$(cat "$COUNT_FILE" 2>/dev/null || echo "0")
        c=$((c + 1))
        printf '%s' "$c" > "$COUNT_FILE"
        printf '%s\\n' "$tool" >> "${countFile}.calls"
        if [ "$mode" = "enotfound_once" ] && [ "$c" -eq 1 ]; then
          printf '{"jsonrpc":"2.0","id":%s,"result":{"isError":true,"content":[{"type":"text","text":"element_not_found: missing button"}]}}\\n' "$id"
        elif [ "$mode" = "click_fail_once" ] && [ "$c" -eq 1 ]; then
          printf '{"jsonrpc":"2.0","id":%s,"result":{"isError":true,"content":[{"type":"text","text":"click_failed"}]}}\\n' "$id"
        elif [ "$mode" = "window_change_on_retry" ] && [ "$c" -eq 1 ]; then
          printf '{"jsonrpc":"2.0","id":%s,"result":{"isError":true,"content":[{"type":"text","text":"element_not_found: temp"}]}}\\n' "$id"
        elif [ "$mode" = "no_app_state_always" ] || [ "$mode" = "no_app_state_refresh_fail" ] || [ "$mode" = "no_app_state_win_change" ]; then
          printf '{"jsonrpc":"2.0","id":%s,"result":{"isError":true,"content":[{"type":"text","text":"No app state is available"}]}}\\n' "$id"
        elif [ "$mode" = "no_app_state_once" ] && [ "$c" -eq 1 ]; then
          printf '{"jsonrpc":"2.0","id":%s,"result":{"isError":true,"content":[{"type":"text","text":"No app state is available"}]}}\\n' "$id"
        elif [ "$mode" = "slow_probe_on_retry" ] && [ "$c" -eq 1 ]; then
          printf '{"jsonrpc":"2.0","id":%s,"result":{"isError":true,"content":[{"type":"text","text":"element_not_found: temp"}]}}\\n' "$id"
        elif [ "$mode" = "kvm_unavail" ]; then
          printf '{"jsonrpc":"2.0","id":%s,"result":{"isError":true,"content":[{"type":"text","text":"kvm_unavailable: link down"}]}}\\n' "$id"
        else
          printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"text","text":"ok"}]}}\\n' "$id"
        fi
      fi
      ;;
  esac
done
`);
    chmodSync(stub, 0o755);

    const prevExe = process.env.IMCODES_COMPUTER_USE_EXE;
    process.env.IMCODES_COMPUTER_USE_EXE = stub;
    await closeComputerUseRuntimeForProcessExit();

    try {
      // 1a. element_not_found defaults to 1 retry and succeeds on attempt 2
      writeFileSync(countFile, '0');
      writeFileSync(modeFile, 'enotfound_once');
      const r1 = await runComputerUseTool({
        correlationId: 'corr_ab_retry_default',
        tool: 'action_batch',
        arguments: {
          returnStateAfter: 'none',
          retryDelayMs: 0,
          steps: [{ tool: 'click', arguments: { x: 1, y: 1 } }],
        },
        timeoutMs: 5_000,
      });
      expect(r1.ok).toBe(true);
      expect(Number(readFileSync(countFile, 'utf8'))).toBe(2);
      const s1 = JSON.parse(r1.content[0]!.text!) as { retriedSteps?: Array<{ step: number; attempts: number }>; totalAttempts?: number };
      expect(s1.retriedSteps).toEqual([{ step: 0, attempts: 2 }]);
      expect(s1.totalAttempts).toBe(2);

      // 1b. explicit retries: 0 disables safe default retry on element_not_found
      writeFileSync(countFile, '0');
      writeFileSync(modeFile, 'enotfound_once');
      const r2 = await runComputerUseTool({
        correlationId: 'corr_ab_retry_zero',
        tool: 'action_batch',
        arguments: {
          returnStateAfter: 'none',
          retryDelayMs: 0,
          steps: [{ tool: 'click', arguments: { x: 1, y: 1 }, retries: 0 }],
        },
        timeoutMs: 5_000,
      });
      expect(r2.ok).toBe(false);
      expect(Number(readFileSync(countFile, 'utf8'))).toBe(1);

      // 1c. side-effecting generic failure defaults to 0 retries (never double-clicks)
      writeFileSync(countFile, '0');
      writeFileSync(modeFile, 'click_fail_once');
      const r3 = await runComputerUseTool({
        correlationId: 'corr_ab_side_effect_default',
        tool: 'action_batch',
        arguments: {
          returnStateAfter: 'none',
          retryDelayMs: 0,
          steps: [{ tool: 'click', arguments: { x: 1, y: 1 } }],
        },
        timeoutMs: 5_000,
      });
      expect(r3.ok).toBe(false);
      expect(Number(readFileSync(countFile, 'utf8'))).toBe(1);
      const s3 = JSON.parse(r3.content[0]!.text!) as { retriedSteps?: unknown };
      expect(s3.retriedSteps).toBeUndefined();

      // 1d. explicit stepRetries: 1 retries side-effecting failure and succeeds
      writeFileSync(countFile, '0');
      writeFileSync(modeFile, 'click_fail_once');
      const r4 = await runComputerUseTool({
        correlationId: 'corr_ab_side_effect_explicit',
        tool: 'action_batch',
        arguments: {
          returnStateAfter: 'none',
          stepRetries: 1,
          retryDelayMs: 0,
          steps: [{ tool: 'click', arguments: { x: 1, y: 1 } }],
        },
        timeoutMs: 5_000,
      });
      expect(r4.ok).toBe(true);
      expect(Number(readFileSync(countFile, 'utf8'))).toBe(2);

      // 1e. window change during retry aborts immediately without executing attempt 2
      writeFileSync(countFile, '0');
      writeFileSync(modeFile, 'window_change_on_retry');
      const r5 = await runComputerUseTool({
        correlationId: 'corr_ab_retry_win_change',
        tool: 'action_batch',
        arguments: {
          returnStateAfter: 'none',
          stopOnWindowChange: true,
          retryDelayMs: 0,
          steps: [{ tool: 'click', arguments: { x: 1, y: 1 }, retries: 2 }],
        },
        timeoutMs: 5_000,
      });
      expect(r5.ok).toBe(false);
      expect(r5.error).toContain('window_changed');
      expect(Number(readFileSync(countFile, 'utf8'))).toBe(1);

      // 1f. kvm_unavailable never retries even with retries: 3
      writeFileSync(countFile, '0');
      writeFileSync(modeFile, 'kvm_unavail');
      const r6 = await runComputerUseTool({
        correlationId: 'corr_ab_retry_kvm_unavail',
        tool: 'action_batch',
        arguments: {
          returnStateAfter: 'none',
          retryDelayMs: 0,
          steps: [{ tool: 'click', arguments: { x: 1, y: 1 }, retries: 3 }],
        },
        timeoutMs: 5_000,
      });
      expect(r6.ok).toBe(false);
      expect(Number(readFileSync(countFile, 'utf8'))).toBe(1);

      // 1g. insufficient deadline budget skips retry
      writeFileSync(countFile, '0');
      writeFileSync(modeFile, 'enotfound_once');
      const r7 = await runComputerUseTool({
        correlationId: 'corr_ab_retry_low_budget',
        tool: 'action_batch',
        arguments: {
          returnStateAfter: 'none',
          retryDelayMs: 2_000,
          steps: [{ tool: 'click', arguments: { x: 1, y: 1 } }],
        },
        timeoutMs: 1_000,
      });
      expect(r7.ok).toBe(false);
      expect(Number(readFileSync(countFile, 'utf8'))).toBe(1);

      // 1h. P0 #2: No app state recovery respects retries: 0, retries: 1 (no 4x click), refresh isError, and window change
      const callsFile = `${countFile}.calls`;
      writeFileSync(countFile, '0');
      writeFileSync(callsFile, '');
      writeFileSync(modeFile, 'no_app_state_always');
      const r8 = await runComputerUseTool({
        correlationId: 'corr_ab_no_state_zero',
        tool: 'action_batch',
        arguments: {
          app: 'Notes',
          stopOnWindowChange: false,
          returnStateAfter: 'none',
          retryDelayMs: 0,
          steps: [{ tool: 'click', arguments: { x: 1, y: 1 }, retries: 0 }],
        },
        timeoutMs: 5_000,
      });
      expect(r8.ok).toBe(false);
      expect(readFileSync(callsFile, 'utf8').trim().split('\n')).toEqual(['click']);

      writeFileSync(countFile, '0');
      writeFileSync(callsFile, '');
      writeFileSync(modeFile, 'no_app_state_always');
      const r9 = await runComputerUseTool({
        correlationId: 'corr_ab_no_state_one',
        tool: 'action_batch',
        arguments: {
          app: 'Notes',
          stopOnWindowChange: false,
          returnStateAfter: 'none',
          retryDelayMs: 0,
          steps: [{ tool: 'click', arguments: { x: 1, y: 1 }, retries: 1 }],
        },
        timeoutMs: 5_000,
      });
      expect(r9.ok).toBe(false);
      expect(readFileSync(callsFile, 'utf8').trim().split('\n')).toEqual(['click', 'get_app_state', 'click']);
      const s9 = JSON.parse(r9.content[0]!.text!) as { retriedSteps?: Array<{ step: number; attempts: number }>; totalAttempts?: number };
      expect(s9.retriedSteps).toEqual([{ step: 0, attempts: 2 }]);
      expect(s9.totalAttempts).toBe(2);

      writeFileSync(countFile, '0');
      writeFileSync(callsFile, '');
      writeFileSync(modeFile, 'no_app_state_once');
      const r10 = await runComputerUseTool({
        correlationId: 'corr_ab_no_state_recover',
        tool: 'action_batch',
        arguments: {
          app: 'Notes',
          stopOnWindowChange: false,
          returnStateAfter: 'none',
          retryDelayMs: 0,
          steps: [{ tool: 'click', arguments: { x: 1, y: 1 } }],
        },
        timeoutMs: 5_000,
      });
      expect(r10.ok).toBe(true);
      expect(readFileSync(callsFile, 'utf8').trim().split('\n')).toEqual(['click', 'get_app_state', 'click']);

      writeFileSync(countFile, '0');
      writeFileSync(callsFile, '');
      writeFileSync(modeFile, 'no_app_state_refresh_fail');
      const r11 = await runComputerUseTool({
        correlationId: 'corr_ab_no_state_refresh_err',
        tool: 'action_batch',
        arguments: {
          app: 'Notes',
          stopOnWindowChange: false,
          returnStateAfter: 'none',
          retryDelayMs: 0,
          steps: [{ tool: 'click', arguments: { x: 1, y: 1 } }],
        },
        timeoutMs: 5_000,
      });
      expect(r11.ok).toBe(false);
      expect(readFileSync(callsFile, 'utf8').trim().split('\n')).toEqual(['click', 'get_app_state']);

      writeFileSync(countFile, '0');
      writeFileSync(callsFile, '');
      writeFileSync(modeFile, 'no_app_state_win_change');
      const r12 = await runComputerUseTool({
        correlationId: 'corr_ab_no_state_win_change',
        tool: 'action_batch',
        arguments: {
          app: 'Notes',
          stopOnWindowChange: true,
          returnStateAfter: 'none',
          retryDelayMs: 0,
          steps: [{ tool: 'click', arguments: { x: 1, y: 1 } }],
        },
        timeoutMs: 5_000,
      });
      expect(r12.ok).toBe(false);
      expect(r12.error).toContain('window_changed');
      expect(readFileSync(callsFile, 'utf8').trim().split('\n')).toEqual(['click', 'get_app_state']);

      // 1i. P0 #4: slow foreground probe exhausting remaining margin (< 100ms within COMPUTER_USE_MIN_TIMEOUT_MS=1000) skips attempt 2
      writeFileSync(countFile, '0');
      writeFileSync(callsFile, '');
      writeFileSync(modeFile, 'slow_probe_on_retry');
      const r13 = await runComputerUseTool({
        correlationId: 'corr_ab_slow_probe_margin',
        tool: 'action_batch',
        arguments: {
          returnStateAfter: 'none',
          stopOnWindowChange: true,
          retryDelayMs: 0,
          steps: [{ tool: 'click', arguments: { x: 1, y: 1 }, retries: 2 }],
        },
        timeoutMs: 1_000,
      });
      expect(r13.ok).toBe(false);
      expect(r13.timedOut).toBe(true);
      expect(Number(readFileSync(countFile, 'utf8'))).toBe(1);
    } finally {
      if (prevExe === undefined) delete process.env.IMCODES_COMPUTER_USE_EXE;
      else process.env.IMCODES_COMPUTER_USE_EXE = prevExe;
      await closeComputerUseRuntimeForProcessExit();
      rmSync(dir, { recursive: true, force: true });
    }

    // 2. browser_batch retry behavior via mock CDP server
    let wsEndpoint = '';
    let bbMode = 'ok';
    let bbEvalCalls = 0;
    const server = http.createServer((req, res) => {
      if (req.url === '/json/version') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ 'User-Agent': 'HeadlessChrome/130.0.0.0' }));
        return;
      }
      if (req.url?.startsWith('/json/new')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ webSocketDebuggerUrl: wsEndpoint }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const wss = new WebSocketServer({ noServer: true });
    server.on('upgrade', (req, socket, head) => {
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
    });
    wss.on('connection', (ws) => {
      ws.on('message', (raw) => {
        const req = JSON.parse(String(raw)) as { id: number; method: string; params?: Record<string, unknown> };
        if (req.method === 'Page.navigate') {
          ws.send(JSON.stringify({ id: req.id, result: { frameId: 'f1', loaderId: 'l1' } }));
          ws.send(JSON.stringify({ method: 'Page.loadEventFired', params: { timestamp: 1 } }));
          return;
        }
        if (req.method === 'Runtime.evaluate') {
          const expr = String(req.params?.expression ?? '');
          if (expr === 'navigator.userAgent') {
            ws.send(JSON.stringify({ id: req.id, result: { result: { value: 'Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36' } } }));
            return;
          }
          if (expr === 'location.href') {
            ws.send(JSON.stringify({ id: req.id, result: { result: { value: 'about:blank' } } }));
            return;
          }
          bbEvalCalls += 1;
          if (bbMode === 'wait_once') {
            const val = bbEvalCalls >= 4;
            ws.send(JSON.stringify({ id: req.id, result: { result: { value: val } } }));
            return;
          }
          if (bbMode === 'hang') {
            return;
          }
          if (bbMode === 'invalid_sel') {
            ws.send(JSON.stringify({
              id: req.id,
              result: { exceptionDetails: { exception: { description: 'Error: invalid_selector: #timeout[' } } },
            }));
            return;
          }
          if (bbMode === 'not_found_fg_once' && bbEvalCalls === 1) {
            ws.send(JSON.stringify({
              id: req.id,
              result: { exceptionDetails: { exception: { description: 'Error: element_not_found: #foreground_dialog' } } },
            }));
            return;
          }
          if (bbMode === 'page_exc_spoof_enotfound') {
            ws.send(JSON.stringify({
              id: req.id,
              result: { exceptionDetails: { exception: { description: 'Error: handler crashed mentioning element_not_found: #spoof' } } },
            }));
            return;
          }
          if (bbMode === 'not_found_once' && bbEvalCalls === 1) {
            ws.send(JSON.stringify({
              id: req.id,
              result: { exceptionDetails: { exception: { description: 'Error: element_not_found: #late' } } },
            }));
            return;
          }
          if (bbMode === 'click_page_exc_once' && bbEvalCalls === 1) {
            ws.send(JSON.stringify({
              id: req.id,
              result: { exceptionDetails: { exception: { description: 'Error: click handler threw' } } },
            }));
            return;
          }
          ws.send(JSON.stringify({ id: req.id, result: { result: { value: true } } }));
          return;
        }
        ws.send(JSON.stringify({ id: req.id, result: {} }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    wsEndpoint = `ws://127.0.0.1:${port}/devtools/page/retry`;

    try {
      const open = await runComputerUseTool({
        correlationId: 'corr_bb_retry_open',
        tool: 'browser_open',
        arguments: { cdpEndpoint: `http://127.0.0.1:${port}`, url: 'https://retry.test/', returnSnapshotAfter: false },
        timeoutMs: 3_000,
      });
      expect(open.ok).toBe(true);

      // 2a. browser_wait_for timeout defaults to 1 retry and recovers on attempt 2
      bbMode = 'wait_once';
      bbEvalCalls = 0;
      const b1 = await runComputerUseTool({
        correlationId: 'corr_bb_wait_retry_default',
        tool: 'browser_batch',
        arguments: {
          returnSnapshotAfter: false,
          retryDelayMs: 20,
          steps: [{ tool: 'browser_wait_for', arguments: { selector: '#late', timeoutMs: 100, pollIntervalMs: 60 } }],
        },
        timeoutMs: 5_000,
      });
      expect(b1.ok).toBe(true);
      const bs1 = JSON.parse(b1.content[0]!.text!) as { retriedSteps?: Array<{ step: number; attempts: number }>; totalAttempts?: number };
      expect(bs1.retriedSteps).toEqual([{ step: 0, attempts: 2 }]);
      expect(bs1.totalAttempts).toBe(2);

      // 2b. browser_wait_for with explicit retries: 0 does NOT retry
      bbMode = 'wait_once';
      bbEvalCalls = 0;
      const b2 = await runComputerUseTool({
        correlationId: 'corr_bb_wait_retry_zero',
        tool: 'browser_batch',
        arguments: {
          returnSnapshotAfter: false,
          retryDelayMs: 20,
          steps: [{ tool: 'browser_wait_for', arguments: { selector: '#late', timeoutMs: 100, pollIntervalMs: 60 }, retries: 0 }],
        },
        timeoutMs: 5_000,
      });
      expect(b2.ok).toBe(false);
      expect(b2.error).toContain('wait_timeout:#late');

      // 2c. P0 #1: invalid_selector containing #timeout[ never converts to wait_timeout and never retries even with retries: 3
      bbMode = 'invalid_sel';
      bbEvalCalls = 0;
      const b3 = await runComputerUseTool({
        correlationId: 'corr_bb_invalid_sel',
        tool: 'browser_batch',
        arguments: {
          returnSnapshotAfter: false,
          retryDelayMs: 0,
          steps: [{ tool: 'browser_wait_for', arguments: { selector: '#timeout[' }, retries: 3 }],
        },
        timeoutMs: 5_000,
      });
      expect(b3.ok).toBe(false);
      expect(b3.error).toContain('invalid_selector');
      expect(bbEvalCalls).toBe(1);

      // 2c2. P0 #1: element_not_found with #foreground_dialog defaults to 1 retry and recovers
      bbMode = 'not_found_fg_once';
      bbEvalCalls = 0;
      const b3fg = await runComputerUseTool({
        correlationId: 'corr_bb_not_found_fg',
        tool: 'browser_batch',
        arguments: {
          returnSnapshotAfter: false,
          retryDelayMs: 0,
          steps: [{ tool: 'browser_click', arguments: { selector: '#foreground_dialog' } }],
        },
        timeoutMs: 5_000,
      });
      expect(b3fg.ok).toBe(true);
      expect(bbEvalCalls).toBe(2);

      // 2c3. P0 #1: arbitrary page_exception mentioning element_not_found in body does NOT retry by default
      bbMode = 'page_exc_spoof_enotfound';
      bbEvalCalls = 0;
      const b3spoof = await runComputerUseTool({
        correlationId: 'corr_bb_page_exc_spoof',
        tool: 'browser_batch',
        arguments: {
          returnSnapshotAfter: false,
          retryDelayMs: 0,
          steps: [{ tool: 'browser_click', arguments: { selector: '#spoof' } }],
        },
        timeoutMs: 5_000,
      });
      expect(b3spoof.ok).toBe(false);
      expect(bbEvalCalls).toBe(1);

      // 2d. browser_click element_not_found defaults to 1 retry and recovers
      bbMode = 'not_found_once';
      bbEvalCalls = 0;
      const b4 = await runComputerUseTool({
        correlationId: 'corr_bb_not_found_default',
        tool: 'browser_batch',
        arguments: {
          returnSnapshotAfter: false,
          retryDelayMs: 0,
          steps: [{ tool: 'browser_click', arguments: { selector: '#late' } }],
        },
        timeoutMs: 5_000,
      });
      expect(b4.ok).toBe(true);
      expect(bbEvalCalls).toBe(2);

      // 2e. browser_click generic exception defaults to 0 retries (no double-click)
      bbMode = 'click_page_exc_once';
      bbEvalCalls = 0;
      const b5 = await runComputerUseTool({
        correlationId: 'corr_bb_exc_default',
        tool: 'browser_batch',
        arguments: {
          returnSnapshotAfter: false,
          retryDelayMs: 0,
          steps: [{ tool: 'browser_click', arguments: { selector: '#btn' } }],
        },
        timeoutMs: 5_000,
      });
      expect(b5.ok).toBe(false);
      expect(bbEvalCalls).toBe(1);

      // 2f. R3 P0 #2: mock CDP never replies to browser_wait_for until batch deadline expires -> timedOut=true, wait_timeout:#ready, 1 call, trailing step skipped
      bbMode = 'hang';
      bbEvalCalls = 0;
      const bHangWait = await runComputerUseTool({
        correlationId: 'corr_bb_hang_wait_deadline',
        tool: 'browser_batch',
        arguments: {
          returnSnapshotAfter: false,
          retryDelayMs: 0,
          steps: [
            { tool: 'browser_wait_for', arguments: { selector: '#ready', timeoutMs: 5_000 } },
            { tool: 'browser_click', arguments: { selector: '#after' } },
          ],
        },
        timeoutMs: 1_000,
      });
      expect(bHangWait.ok).toBe(false);
      expect(bHangWait.timedOut).toBe(true);
      expect(bHangWait.error).toContain('wait_timeout:#ready');
      expect(bbEvalCalls).toBe(1);

      // 2g. R3 P0 #2: mock CDP never replies to browser_click until batch deadline expires -> timedOut=true, 1 call
      bbMode = 'hang';
      bbEvalCalls = 0;
      const bHangClick = await runComputerUseTool({
        correlationId: 'corr_bb_hang_click_deadline',
        tool: 'browser_batch',
        arguments: {
          returnSnapshotAfter: false,
          retryDelayMs: 0,
          steps: [
            { tool: 'browser_click', arguments: { selector: '#hang' } },
            { tool: 'browser_click', arguments: { selector: '#after' } },
          ],
        },
        timeoutMs: 1_000,
      });
      expect(bHangClick.ok).toBe(false);
      expect(bHangClick.timedOut).toBe(true);
      expect(bbEvalCalls).toBe(1);

      await runComputerUseTool({ correlationId: 'corr_bb_retry_close', tool: 'browser_close', arguments: {}, timeoutMs: 2_000 });
    } finally {
      for (const client of wss.clients) client.terminate();
      wss.close();
      server.close();
    }
  });

  it.skipIf(process.platform !== 'linux')('wait_for_screen_change polls screenshot without returning images while static, supports region/threshold, and propagates errors', async () => {
    const { runComputerUseTool, closeComputerUseRuntimeForProcessExit } = await import('../../src/node/computer-use-runner.js');
    const crc32 = (buf: Buffer): number => {
      let c = 0xffffffff;
      for (let i = 0; i < buf.length; i += 1) {
        c ^= buf[i];
        for (let k = 0; k < 8; k += 1) {
          c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        }
      }
      return (c ^ 0xffffffff) >>> 0;
    };
    const pngChunk = (type: string, data: Buffer): Buffer => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length, 0);
      const t = Buffer.from(type, 'ascii');
      const crc = Buffer.alloc(4);
      crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
      return Buffer.concat([len, t, data, crc]);
    };
    const makePngBase64 = (
      width: number,
      height: number,
      pixelFn: (x: number, y: number) => [number, number, number],
    ): string => {
      const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(width, 0);
      ihdr.writeUInt32BE(height, 4);
      ihdr[8] = 8; // bit depth
      ihdr[9] = 2; // RGB
      const raw = Buffer.alloc(height * (1 + width * 3));
      for (let y = 0; y < height; y += 1) {
        const row = y * (1 + width * 3);
        raw[row] = 0; // filter None
        for (let x = 0; x < width; x += 1) {
          const [r, g, b] = pixelFn(x, y);
          raw[row + 1 + x * 3] = r;
          raw[row + 1 + x * 3 + 1] = g;
          raw[row + 1 + x * 3 + 2] = b;
        }
      }
      return Buffer.concat([
        sig,
        pngChunk('IHDR', ihdr),
        pngChunk('IDAT', deflateSync(raw)),
        pngChunk('IEND', Buffer.alloc(0)),
      ]).toString('base64');
    };

    const imgBase = makePngBase64(16, 16, () => [20, 20, 20]);
    const imgWideSame = makePngBase64(32, 16, () => [20, 20, 20]);
    const imgWideRegionChanged = makePngBase64(32, 16, (x, y) => (x >= 1 && x < 9 && y >= 1 && y < 9 ? [240, 240, 240] : [20, 20, 20]));
    const imgNarrow = makePngBase64(8, 16, () => [20, 20, 20]);
    const imgRightHalfChanged = makePngBase64(16, 16, (x) => (x >= 8 ? [240, 240, 240] : [20, 20, 20]));
    const imgLeftSmallNoise = makePngBase64(16, 16, (x, y) => (x === 1 && y === 1 ? [25, 25, 25] : [20, 20, 20]));
    const imgLeftBigChange = makePngBase64(16, 16, (x, y) => (x < 4 && y < 4 ? [250, 250, 250] : [20, 20, 20]));

    const dir = mkdtempSync(join(tmpdir(), 'imcodes-cu-wait-screen-'));
    const countFile = join(dir, 'count.txt');
    const modeFile = join(dir, 'mode.txt');
    const fBase = join(dir, 'base.b64');
    const fWideSame = join(dir, 'wide_same.b64');
    const fWideChanged = join(dir, 'wide_changed.b64');
    const fNarrow = join(dir, 'narrow.b64');
    const fRight = join(dir, 'right.b64');
    const fNoise = join(dir, 'noise.b64');
    const fLeft = join(dir, 'left.b64');
    writeFileSync(fBase, imgBase);
    writeFileSync(fWideSame, imgWideSame);
    writeFileSync(fWideChanged, imgWideRegionChanged);
    writeFileSync(fNarrow, imgNarrow);
    writeFileSync(fRight, imgRightHalfChanged);
    writeFileSync(fNoise, imgLeftSmallNoise);
    writeFileSync(fLeft, imgLeftBigChange);

    const stub = join(dir, 'fake-ocu-wait-screen.sh');
    writeFileSync(stub, `#!/bin/sh
COUNT_FILE="${countFile}"
MODE_FILE="${modeFile}"
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\\([0-9][0-9]*\\).*/\\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":"2024-11-05","capabilities":{},"serverInfo":{"name":"fake-wait-ocu","version":"1.0"}}}\\n' "$id"
      ;;
    *'"method":"tools/call"'*)
      mode=$(cat "$MODE_FILE" 2>/dev/null || echo "static")
      c=$(cat "$COUNT_FILE" 2>/dev/null || echo "0")
      c=$((c + 1))
      printf '%s' "$c" > "$COUNT_FILE"
      if [ "$mode" = "error" ]; then
        printf '{"jsonrpc":"2.0","id":%s,"result":{"isError":true,"content":[{"type":"text","text":"screenshot_device_lost"}]}}\\n' "$id"
      elif [ "$mode" = "slow_baseline" ]; then
        sleep 1.2
        b64=$(cat "${fBase}")
        printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"image","data":"%s","mimeType":"image/png"}]}}\\n' "$id" "$b64"
      elif [ "$mode" = "late_change_on_2" ] && [ "$c" -ge 2 ]; then
        sleep 0.45
        b64=$(cat "${fRight}")
        printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"image","data":"%s","mimeType":"image/png"}]}}\\n' "$id" "$b64"
      elif [ "$mode" = "wide_same_on_2" ] && [ "$c" -ge 2 ]; then
        b64=$(cat "${fWideSame}")
        printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"image","data":"%s","mimeType":"image/png"}]}}\\n' "$id" "$b64"
      elif [ "$mode" = "wide_changed_on_2" ] && [ "$c" -ge 2 ]; then
        b64=$(cat "${fWideChanged}")
        printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"image","data":"%s","mimeType":"image/png"}]}}\\n' "$id" "$b64"
      elif [ "$mode" = "narrow_on_2" ] && [ "$c" -ge 2 ]; then
        b64=$(cat "${fNarrow}")
        printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"image","data":"%s","mimeType":"image/png"}]}}\\n' "$id" "$b64"
      elif [ "$mode" = "change_on_2" ] && [ "$c" -ge 2 ]; then
        b64=$(cat "${fRight}")
        printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"image","data":"%s","mimeType":"image/png"}]}}\\n' "$id" "$b64"
      elif [ "$mode" = "noise_on_2" ] && [ "$c" -ge 2 ]; then
        b64=$(cat "${fNoise}")
        printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"image","data":"%s","mimeType":"image/png"}]}}\\n' "$id" "$b64"
      elif [ "$mode" = "left_change_on_2" ] && [ "$c" -ge 2 ]; then
        b64=$(cat "${fLeft}")
        printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"image","data":"%s","mimeType":"image/png"}]}}\\n' "$id" "$b64"
      else
        b64=$(cat "${fBase}")
        printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"image","data":"%s","mimeType":"image/png"}]}}\\n' "$id" "$b64"
      fi
      ;;
  esac
done
`);
    chmodSync(stub, 0o755);

    const prevExe = process.env.IMCODES_COMPUTER_USE_EXE;
    process.env.IMCODES_COMPUTER_USE_EXE = stub;
    await closeComputerUseRuntimeForProcessExit();
    let warmupSeq = 0;
    const warmStubRuntime = async (mode = 'static') => {
      await closeComputerUseRuntimeForProcessExit();
      writeFileSync(countFile, '0');
      writeFileSync(modeFile, 'static');
      const warmRes = await runComputerUseTool({
        correlationId: `corr_wait_warmup_${++warmupSeq}`,
        tool: 'screenshot',
        arguments: {},
        timeoutMs: 5_000,
      });
      expect(warmRes.ok, warmRes.error).toBe(true);
      writeFileSync(countFile, '0');
      writeFileSync(modeFile, mode);
    };

    try {
      // 1. Static screen times out with changed:false and zero image content items
      await warmStubRuntime('static');
      const staticRes = await runComputerUseTool({
        correlationId: 'corr_wait_static_01',
        tool: 'wait_for_screen_change',
        arguments: { timeoutMs: 2_000, pollIntervalMs: 250 },
        timeoutMs: 5_000,
      });
      expect(staticRes.ok, staticRes.error).toBe(true);
      expect(staticRes.content.some((item) => item.type === 'image')).toBe(false);
      const staticJson = JSON.parse(staticRes.content[0]!.text!) as {
        ok: boolean; changed: boolean; timedOut: boolean; samples: number; diffRatio: number; baselineHash: string; lastHash: string;
      };
      expect(staticJson).toMatchObject({ ok: true, changed: false, timedOut: true, diffRatio: 0 });
      expect(staticJson.samples).toBeGreaterThanOrEqual(2);
      expect(staticJson.baselineHash).toBe(staticJson.lastHash);

      // 2. Real change triggers immediately; includeImage:false omits image, includeImage:true attaches it
      await warmStubRuntime('change_on_2');
      const changedNoImg = await runComputerUseTool({
        correlationId: 'corr_wait_change_no_img',
        tool: 'wait_for_screen_change',
        arguments: { timeoutMs: 2_000, pollIntervalMs: 250, threshold: 0 },
        timeoutMs: 5_000,
      });
      expect(changedNoImg.ok).toBe(true);
      expect(changedNoImg.content.some((item) => item.type === 'image')).toBe(false);
      expect(JSON.parse(changedNoImg.content[0]!.text!)).toMatchObject({
        ok: true,
        changed: true,
        timedOut: false,
        samples: 2,
      });

      await warmStubRuntime('change_on_2');
      const changedWithImg = await runComputerUseTool({
        correlationId: 'corr_wait_change_with_img',
        tool: 'wait_for_screen_change',
        arguments: { timeoutMs: 2_000, pollIntervalMs: 250, includeImage: true },
        timeoutMs: 5_000,
      });
      expect(changedWithImg.ok).toBe(true);
      expect(changedWithImg.content.some((item) => item.type === 'image')).toBe(true);
      expect(JSON.parse(changedWithImg.content[0]!.text!)).toMatchObject({
        ok: true,
        changed: true,
        timedOut: false,
      });

      // 3. Outside-region change is ignored; inside-region change triggers
      await warmStubRuntime('change_on_2');
      const outsideRegion = await runComputerUseTool({
        correlationId: 'corr_wait_region_outside',
        tool: 'wait_for_screen_change',
        arguments: { timeoutMs: 1_000, pollIntervalMs: 250, region: { x: 0, y: 0, width: 8, height: 16 } },
        timeoutMs: 5_000,
      });
      expect(outsideRegion.ok).toBe(true);
      expect(outsideRegion.content.some((item) => item.type === 'image')).toBe(false);
      expect(JSON.parse(outsideRegion.content[0]!.text!)).toMatchObject({
        ok: true,
        changed: false,
        timedOut: true,
        diffRatio: 0,
      });

      await warmStubRuntime('left_change_on_2');
      const insideRegion = await runComputerUseTool({
        correlationId: 'corr_wait_region_inside',
        tool: 'wait_for_screen_change',
        arguments: { timeoutMs: 2_000, pollIntervalMs: 250, region: { x: 0, y: 0, width: 8, height: 16 } },
        timeoutMs: 5_000,
      });
      expect(insideRegion.ok).toBe(true);
      expect(JSON.parse(insideRegion.content[0]!.text!)).toMatchObject({
        ok: true,
        changed: true,
        timedOut: false,
      });

      // 4. Tiny single-pixel noise stays below threshold
      await warmStubRuntime('noise_on_2');
      const noiseRes = await runComputerUseTool({
        correlationId: 'corr_wait_noise_01',
        tool: 'wait_for_screen_change',
        arguments: { timeoutMs: 1_000, pollIntervalMs: 250, threshold: 0.05 },
        timeoutMs: 5_000,
      });
      expect(noiseRes.ok).toBe(true);
      expect(JSON.parse(noiseRes.content[0]!.text!)).toMatchObject({
        ok: true,
        changed: false,
        timedOut: true,
        diffRatio: 0,
      });

      // 5. Out-of-bounds region fails closed
      await warmStubRuntime('static');
      const oobRes = await runComputerUseTool({
        correlationId: 'corr_wait_region_oob',
        tool: 'wait_for_screen_change',
        arguments: { timeoutMs: 1_000, pollIntervalMs: 250, region: { x: 10, y: 0, width: 8, height: 8 } },
        timeoutMs: 5_000,
      });
      expect(oobRes.ok).toBe(false);
      expect(oobRes.error).toBe('region_out_of_bounds');

      // 6. Screenshot error propagates immediately (never masked as changed:false)
      await warmStubRuntime('error');
      const errRes = await runComputerUseTool({
        correlationId: 'corr_wait_error_01',
        tool: 'wait_for_screen_change',
        arguments: { timeoutMs: 2_000, pollIntervalMs: 250 },
        timeoutMs: 5_000,
      });
      expect(errRes.ok).toBe(false);
      expect(errRes.error).toContain('screenshot_device_lost');

      // 7. AbortSignal exits promptly
      await warmStubRuntime('static');
      const ac = new AbortController();
      const abortTimer = setTimeout(() => ac.abort(), 120);
      const t0 = Date.now();
      const abortRes = await runComputerUseTool({
        correlationId: 'corr_wait_abort_01',
        tool: 'wait_for_screen_change',
        arguments: { timeoutMs: 5_000, pollIntervalMs: 500 },
        timeoutMs: 5_000,
      }, { signal: ac.signal });
      clearTimeout(abortTimer);
      expect(abortRes.ok).toBe(false);
      expect(abortRes.error).toContain('aborted');
      expect(Date.now() - t0).toBeLessThan(1_500);

      // 8. R2 P0 #2: slow baseline exceeding timeoutMs (with 30s outer timeout) times out promptly
      await warmStubRuntime('slow_baseline');
      const tSlowBase = Date.now();
      const slowBaseRes = await runComputerUseTool({
        correlationId: 'corr_wait_slow_base',
        tool: 'wait_for_screen_change',
        arguments: { timeoutMs: 500, pollIntervalMs: 250 },
        timeoutMs: 30_000,
      });
      expect(slowBaseRes.ok).toBe(false);
      expect(slowBaseRes.timedOut).toBe(true);
      expect(slowBaseRes.error).toBe('screenshot_timeout');
      expect(Date.now() - tSlowBase).toBeLessThan(1_500);

      // 9. R2 P0 #2: late changing frame past wait deadline is NOT accepted as changed:true
      await warmStubRuntime('late_change_on_2');
      const tLate = Date.now();
      const lateRes = await runComputerUseTool({
        correlationId: 'corr_wait_late_frame',
        tool: 'wait_for_screen_change',
        arguments: { timeoutMs: 500, pollIntervalMs: 250, threshold: 0 },
        timeoutMs: 30_000,
      });
      expect(lateRes.ok).toBe(true);
      expect(lateRes.content.some((item) => item.type === 'image')).toBe(false);
      expect(JSON.parse(lateRes.content[0]!.text!)).toMatchObject({
        ok: true,
        changed: false,
        timedOut: true,
        samples: 1,
      });
      expect(Date.now() - tLate).toBeLessThan(1_200);

      // 10. R2 P0 #2: abort during slow in-flight capture exits promptly
      await warmStubRuntime('slow_baseline');
      const acMid = new AbortController();
      const midTimer = setTimeout(() => acMid.abort(), 150);
      const tMid = Date.now();
      const midAbortRes = await runComputerUseTool({
        correlationId: 'corr_wait_mid_abort',
        tool: 'wait_for_screen_change',
        arguments: { timeoutMs: 5_000, pollIntervalMs: 250 },
        timeoutMs: 30_000,
      }, { signal: acMid.signal });
      clearTimeout(midTimer);
      expect(midAbortRes.ok).toBe(false);
      expect(midAbortRes.error).toContain('aborted');
      expect(Date.now() - tMid).toBeLessThan(1_000);

      // 11. R2 P0 #3: region ignores full-frame resize when region pixels match, detects content change, rejects shrink OOB, and full-frame resize still triggers without region
      await warmStubRuntime('wide_same_on_2');
      const wideSameRegion = await runComputerUseTool({
        correlationId: 'corr_wait_wide_same_region',
        tool: 'wait_for_screen_change',
        arguments: { timeoutMs: 2_000, pollIntervalMs: 250, threshold: 0.02, region: { x: 1, y: 1, width: 8, height: 8 } },
        timeoutMs: 5_000,
      });
      expect(wideSameRegion.ok, wideSameRegion.error).toBe(true);
      expect(JSON.parse(wideSameRegion.content[0]!.text!)).toMatchObject({
        ok: true,
        changed: false,
        timedOut: true,
        diffRatio: 0,
      });

      await warmStubRuntime('wide_changed_on_2');
      const wideChangedRegion = await runComputerUseTool({
        correlationId: 'corr_wait_wide_changed_region',
        tool: 'wait_for_screen_change',
        arguments: { timeoutMs: 2_000, pollIntervalMs: 250, threshold: 0.02, region: { x: 1, y: 1, width: 8, height: 8 } },
        timeoutMs: 5_000,
      });
      expect(wideChangedRegion.ok, wideChangedRegion.error).toBe(true);
      expect(JSON.parse(wideChangedRegion.content[0]!.text!)).toMatchObject({
        ok: true,
        changed: true,
        timedOut: false,
      });

      await warmStubRuntime('narrow_on_2');
      const shrinkOob = await runComputerUseTool({
        correlationId: 'corr_wait_shrink_oob',
        tool: 'wait_for_screen_change',
        arguments: { timeoutMs: 2_000, pollIntervalMs: 250, threshold: 0.02, region: { x: 1, y: 1, width: 8, height: 8 } },
        timeoutMs: 5_000,
      });
      expect(shrinkOob.ok).toBe(false);
      expect(shrinkOob.error).toBe('region_out_of_bounds');

      await warmStubRuntime('wide_same_on_2');
      const fullResize = await runComputerUseTool({
        correlationId: 'corr_wait_full_resize',
        tool: 'wait_for_screen_change',
        arguments: { timeoutMs: 2_000, pollIntervalMs: 250, threshold: 0.02 },
        timeoutMs: 5_000,
      });
      expect(fullResize.ok, fullResize.error).toBe(true);
      expect(JSON.parse(fullResize.content[0]!.text!)).toMatchObject({
        ok: true,
        changed: true,
        timedOut: false,
        diffRatio: 1,
      });
    } finally {
      await closeComputerUseRuntimeForProcessExit();
      if (prevExe === undefined) delete process.env.IMCODES_COMPUTER_USE_EXE;
      else process.env.IMCODES_COMPUTER_USE_EXE = prevExe;
      rmSync(dir, { recursive: true, force: true });
    }
  }, 45_000);

  it('parses LibreOffice macOS lsappinfo header, enforces Windows/Linux UTF-8 & xdotool guards, and routes click/type_text fast paths', async () => {
    expect(
      parseMacosLsappinfoForegroundForTest('"LibreOffice" ASN:0x0-0x6e4ea47c: (in front)\n    bundleID="org.libreoffice.script"'),
    ).toEqual({ app: 'LibreOffice', appId: 'org.libreoffice.script' });

    const psScript = getWindowsFastPointerScriptForTest();
    expect(psScript).toContain('NextNonForegroundCommandLine');
    expect(psScript).toContain('ParseFastQueryForegroundId');
    expect(psScript).toContain('_lastFgPid');
    const launchSpec = buildWindowsFastPointerLaunchSpecForTest();
    const simulatedWinCmd = `powershell.exe ${launchSpec.args.join(' ')}`;
    expect(simulatedWinCmd.length).toBeLessThan(2048);
    expect(launchSpec.bootstrapLine.endsWith('\n')).toBe(true);
    expect(Buffer.from(launchSpec.bootstrapLine.trim(), 'base64').toString('utf8')).toBe(psScript);

    // Exercise FastWindowsPointerClient stdin bootstrap + CJK typeText via mock spawn streams (no desktop/PowerShell)
    let capturedLaunchArgs: string[] = [];
    let sentBootstrap = '';
    const capturedReqLines: string[] = [];
    setWindowsFastPointerSpawnOverrideForTest(((_cmd: string, args: readonly string[]) => {
      capturedLaunchArgs = [...args];
      const child = new EventEmitter() as EventEmitter & {
        stdin: PassThrough;
        stdout: PassThrough;
        stderr: PassThrough;
        killed: boolean;
        exitCode: number | null;
        kill: () => boolean;
      };
      const stdinStream = new PassThrough();
      const stdoutStream = new PassThrough();
      const stderrStream = new PassThrough();
      child.stdin = stdinStream;
      child.stdout = stdoutStream;
      child.stderr = stderrStream;
      child.killed = false;
      child.exitCode = null;
      child.kill = () => {
        child.killed = true;
        child.exitCode = 0;
        return true;
      };
      let buf = '';
      let bootstrapped = false;
      stdinStream.setEncoding('utf8');
      stdinStream.on('data', (chunk) => {
        buf += String(chunk);
        while (buf.includes('\n')) {
          const idx = buf.indexOf('\n');
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 1);
          if (!bootstrapped) {
            bootstrapped = true;
            sentBootstrap = line;
            stdoutStream.write('{"ready":true}\n');
          } else {
            capturedReqLines.push(line);
            const parsed = JSON.parse(line) as { id: number };
            stdoutStream.write(`${JSON.stringify({ id: parsed.id, ok: true, code: '', partial: false, timedOut: false })}\n`);
          }
        }
      });
      return child as unknown as ReturnType<typeof import('node:child_process').spawn>;
    }) as unknown as typeof import('node:child_process').spawn);
    try {
      const okSpawn = await runFastWindowsPointerTypeTextViaSpawnForTest('你好世界\t测试123\n第二行🎉', Date.now() + 3000);
      expect(okSpawn).toBe(true);
      expect(capturedLaunchArgs).toEqual(launchSpec.args);
      expect(Buffer.from(sentBootstrap, 'base64').toString('utf8')).toBe(psScript);
      expect(capturedReqLines).toHaveLength(1);
      const reqPayload = JSON.parse(capturedReqLines[0]!) as { action: string; segments: Array<{ kind: string; b64: string }> };
      expect(reqPayload.action).toBe('typeText');
      expect(Buffer.from(reqPayload.segments[0]!.b64, 'base64').toString('utf8')).toBe('你好世界');
      expect(reqPayload.segments[1]!.kind).toBe('tab');
      expect(Buffer.from(reqPayload.segments[2]!.b64, 'base64').toString('utf8')).toBe('测试123');
      expect(reqPayload.segments[3]!.kind).toBe('return');
      expect(Buffer.from(reqPayload.segments[4]!.b64, 'base64').toString('utf8')).toBe('第二行🎉');

      // Counterexample 1: EPIPE on bootstrap stdin write must NOT emit unhandled 'error' event; fails fast as fallback-safe error (partialOrUncertain=false)
      let bootstrapKillCount = 0;
      setWindowsFastPointerSpawnOverrideForTest((() => {
        const child = new EventEmitter() as EventEmitter & {
          stdin: Writable;
          stdout: PassThrough;
          stderr: PassThrough;
          killed: boolean;
          exitCode: number | null;
          kill: () => boolean;
        };
        const failingStdin = new Writable({
          write(_chunk, _enc, cb) {
            const err = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
            cb(err);
          },
        });
        child.stdin = failingStdin;
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.killed = false;
        child.exitCode = null;
        child.kill = () => {
          bootstrapKillCount += 1;
          child.killed = true;
          child.exitCode = 0;
          return true;
        };
        return child as unknown as ReturnType<typeof import('node:child_process').spawn>;
      }) as unknown as typeof import('node:child_process').spawn);
      let bootstrapErr: unknown = null;
      try {
        await runFastWindowsPointerTypeTextViaSpawnForTest('你好', Date.now() + 3000);
      } catch (e) {
        bootstrapErr = e;
      }
      expect(bootstrapErr).toBeInstanceOf(DirectInputFailure);
      expect((bootstrapErr as DirectInputFailure).code).toBe('fast_pointer_helper_bootstrap_write_failed');
      expect((bootstrapErr as DirectInputFailure).opts.partialOrUncertain).toBe(false);
      expect(bootstrapKillCount).toBeGreaterThanOrEqual(1);

      // Counterexample 2: async EPIPE after payload enters stdin during request() must NOT crash and MUST report partial delivery (partialOrUncertain=true)
      setWindowsFastPointerSpawnOverrideForTest((() => {
        const child = new EventEmitter() as EventEmitter & {
          stdin: Writable;
          stdout: PassThrough;
          stderr: PassThrough;
          killed: boolean;
          exitCode: number | null;
          kill: () => boolean;
        };
        const stdoutStream = new PassThrough();
        let writeCount = 0;
        const runtimeEpipeStdin = new Writable({
          write(_chunk, _enc, cb) {
            writeCount += 1;
            if (writeCount === 1) {
              cb();
              stdoutStream.write('{"ready":true}\n');
            } else {
              setTimeout(() => {
                cb(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
              }, 15);
            }
          },
        });
        child.stdin = runtimeEpipeStdin;
        child.stdout = stdoutStream;
        child.stderr = new PassThrough();
        child.killed = false;
        child.exitCode = null;
        child.kill = () => {
          child.killed = true;
          child.exitCode = 0;
          return true;
        };
        return child as unknown as ReturnType<typeof import('node:child_process').spawn>;
      }) as unknown as typeof import('node:child_process').spawn);
      let runtimeErr: unknown = null;
      try {
        await runFastWindowsPointerTypeTextViaSpawnForTest('NEVER_REPLAY_ON_EPIPE', Date.now() + 3000);
      } catch (e) {
        runtimeErr = e;
      }
      expect(runtimeErr).toBeInstanceOf(DirectInputFailure);
      expect((runtimeErr as DirectInputFailure).code).toBe('direct_input_partial_delivery');
      expect((runtimeErr as DirectInputFailure).opts.partialOrUncertain).toBe(true);
    } finally {
      setWindowsFastPointerSpawnOverrideForTest(null);
    }

    const psScriptCheck = psScript;
    expect(psScriptCheck).toContain('[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)');
    expect(psScript).toContain('Convert.FromBase64String');
    expect(psScript).toContain('KEYEVENTF_UNICODE');
    expect(psScript).toContain('MOUSEINPUT');
    expect(psScript).toContain('KEYBDINPUT');
    expect(psScript).toContain('HARDWAREINPUT');
    expect(psScript).toContain('WindowFromPoint');
    expect(psScript).toContain('GetAncestor');
    expect(psScript).toContain('VerifyHitTarget');
    expect(psScript).toContain('FastResult');
    expect(psScript).toContain('InnerException');
    expect(psScript).not.toContain('hitPid == targetPid');
    expect(psScript).toContain('direct_input_partial_delivery');
    expect(psScript).toContain('windows_not_dispatched:window_occluded');

    // PowerShell structured JSON response & MethodInvocationException-wrapped fallback parser
    expect(
      parseFastWindowsPointerResponseForTest(
        '{"id":3,"ok":false,"code":"Exception calling \\"TypeText\\" with \\"2\\" argument(s): \\"direct_input_partial_delivery\\"","partial":true,"timedOut":false}',
      ),
    ).toEqual({
      id: 3,
      ok: false,
      code: 'direct_input_partial_delivery',
      partial: true,
      timedOut: false,
    });
    expect(
      parseFastWindowsPointerResponseForTest(
        '{"id":4,"ok":false,"error":"Exception calling \\"SendSegments\\": \\"direct_input_partial_delivery\\""}',
      ),
    ).toEqual({
      id: 4,
      ok: false,
      code: 'direct_input_partial_delivery',
      partial: true,
      timedOut: false,
    });

    expect(isFastWindowsCoordinatePointerActionForTest('click', { app: 'Notes', x: 10, y: 20 }, 'win32')).toBe(true);
    expect(isFastWindowsCoordinatePointerActionForTest('click', { app: 'Notes', x: 10, y: 20, smooth: true }, 'win32')).toBe(true);
    expect(shouldUseDirectCoordinateClickForPlatformForTest({ app: 'Notes', x: 10, y: 20, button: 'left', clicks: 1, smooth: false }, 'darwin')).toBe(true);
    expect(shouldUseDirectCoordinateClickForPlatformForTest({ app: 'Notes', x: 10, y: 20, button: 'left', clicks: 1, smooth: true }, 'darwin')).toBe(false);
    expect(shouldUseDirectCoordinateClickForPlatformForTest({ app: 'Notes', x: 10, y: 20, button: 'left', clicks: 1, smooth: true }, 'win32')).toBe(true);
    expect(shouldUseDirectCoordinateClickForPlatformForTest({ app: 'Notes', x: 10, y: 20, button: 'left', clicks: 1, smooth: true }, 'linux')).toBe(true);

    // X11 stacking occlusion and smooth step generation
    const stacking = parseX11ClientListStackingForTest('_NET_CLIENT_LIST_STACKING(WINDOW): window id # 0x100, 0x200');
    expect(stacking).toEqual([0x100, 0x200]);
    const boundsMap = new Map([
      [0x100, { x: 100, y: 50, width: 800, height: 600 }],
      [0x200, { x: 150, y: 100, width: 300, height: 200 }],
    ]);
    expect(checkX11WindowOcclusionForTest(stacking, 0x100, boundsMap, 200, 150)).toBe('window_occluded');
    expect(checkX11WindowOcclusionForTest(stacking, 0x100, boundsMap, 120, 60)).toBe('ok');
    // Missing upper window geometry in [100, 101] must NOT return ok!
    expect(
      checkX11WindowOcclusionForTest(
        [100, 101],
        100,
        new Map([[100, { x: 100, y: 50, width: 800, height: 600 }]]),
        120,
        60,
      ),
    ).toBe('occlusion_unverified');
    expect(buildLinuxSmoothMouseMoveStepsForTest(0, 0, 100, 50, 4)).toEqual([
      { x: 25, y: 13 },
      { x: 50, y: 25 },
      { x: 75, y: 38 },
      { x: 100, y: 50 },
    ]);

    // Wayland + XWayland coexistence must prefer wtype and NEVER silently drop input via xdotool
    expect(resolveLinuxDesktopProtocolForTest({ DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0' })).toBe('wayland');
    expect(resolveLinuxDesktopProtocolForTest({ DISPLAY: ':1', XDG_SESSION_TYPE: 'wayland' })).toBe('wayland');
    expect(resolveLinuxDesktopProtocolForTest({ DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0', XDG_SESSION_TYPE: 'x11' })).toBe('x11');
    expect(() =>
      selectLinuxKeyboardBackendForTest(
        { DISPLAY: ':1', XDG_SESSION_TYPE: 'wayland' },
        '你好🎉',
        (b) => (b === 'xdotool' ? '/usr/bin/xdotool' : b === 'wtype' ? '/usr/bin/wtype' : b === 'ydotool' ? '/usr/bin/ydotool' : null),
      ),
    ).toThrow('linux_unicode_keyboard_unavailable');
    expect(
      selectLinuxKeyboardBackendForTest(
        { DISPLAY: ':1', XDG_SESSION_TYPE: 'wayland' },
        'ascii',
        (b) => (b === 'xdotool' ? '/usr/bin/xdotool' : b === 'wtype' ? '/usr/bin/wtype' : b === 'ydotool' ? '/usr/bin/ydotool' : null),
      ),
    ).toEqual({ kind: 'ydotool', binary: '/usr/bin/ydotool' });

    // Full Linux env resolution -> dispatch pipeline: XDG_SESSION_TYPE=wayland without WAYLAND_DISPLAY + Unix socket discovery
    const tempWlSockets = mkdtempSync(join(tmpdir(), 'cu-wl-socks-'));
    const tempWlRunUser = mkdtempSync(join('/tmp', 'cu-wl-run-'));
    const wlServer = createServer();
    try {
      mkdirSync(join(tempWlRunUser, '1000'));
      writeFileSync(join(tempWlRunUser, '1000', 'bus'), '');
      // Regular file wayland-0 must NOT be treated as a Wayland socket!
      writeFileSync(join(tempWlRunUser, '1000', 'wayland-0'), '');
      const wlUser = { uid: 1000, gid: 1000, username: 'wluser', home: '/home/wluser' };
      const envNoSocket = resolveLinuxDesktopSessionEnv(
        { PATH: '/usr/bin:/bin', DISPLAY: ':1', XDG_SESSION_TYPE: 'wayland' },
        { user: wlUser, socketDir: tempWlSockets, runUserDir: tempWlRunUser },
      );
      expect(envNoSocket.WAYLAND_DISPLAY).toBeUndefined();
      const spawnedNoSocket: string[] = [];
      setLinuxExecRunnerOverrideForTest(async (file) => {
        spawnedNoSocket.push(file);
        return { stdout: '', stderr: '', timedOut: false };
      });
      await expect(
        runDirectLinuxTypeTextForTest('你好世界🎉', Date.now() + 3000, undefined, {
          env: envNoSocket,
          findBin: (b) => (b === 'xdotool' ? '/usr/bin/xdotool' : b === 'wtype' ? '/usr/bin/wtype' : null),
        }),
      ).rejects.toThrow('linux_unicode_keyboard_unavailable');
      await expect(
        runDirectLinuxClickForTest(
          { app: 'LibreOffice', x: 10, y: 20, button: 'left', clicks: 1, smooth: false },
          Date.now() + 3000,
          undefined,
          { env: envNoSocket, findBin: () => '/usr/bin/xdotool' },
        ),
      ).rejects.toThrow('linux_x11_display_required');
      expect(spawnedNoSocket).toEqual([]);

      // When runtime dir contains real Unix socket wayland-1 (alongside smaller regular file wayland-0),
      // resolveLinuxDesktopSessionEnv picks wayland-1 and dispatches wtype
      await new Promise<void>((resolve, reject) => {
        wlServer.once('error', reject);
        wlServer.listen(join(tempWlRunUser, '1000', 'wayland-1'), () => resolve());
      });
      const envWithSocket = resolveLinuxDesktopSessionEnv(
        { PATH: '/usr/bin:/bin', DISPLAY: ':1', XDG_SESSION_TYPE: 'wayland' },
        { user: wlUser, socketDir: tempWlSockets, runUserDir: tempWlRunUser },
      );
      expect(envWithSocket.WAYLAND_DISPLAY).toBe('wayland-1');
      const wtypeCalls: Array<{ file: string; wayland?: string }> = [];
      setLinuxExecRunnerOverrideForTest(async (file, _args, _t, env) => {
        if (file.endsWith('locale')) {
          return { stdout: 'C\nen_US.utf8\n', stderr: '', timedOut: false };
        }
        wtypeCalls.push({ file, wayland: env?.WAYLAND_DISPLAY });
        return { stdout: '', stderr: '', timedOut: false };
      });
      const typedWayland = await runDirectLinuxTypeTextForTest('你好🎉', Date.now() + 3000, undefined, {
        env: envWithSocket,
        findBin: (b) => (b === 'xdotool' ? '/usr/bin/xdotool' : b === 'wtype' ? '/usr/bin/wtype' : null),
      });
      expect(typedWayland).toBe(true);
      expect(wtypeCalls).toEqual([{ file: '/usr/bin/wtype', wayland: 'wayland-1' }]);
    } finally {
      await new Promise<void>((resolve) => wlServer.close(() => resolve()));
      setLinuxExecRunnerOverrideForTest(null);
      rmSync(tempWlSockets, { recursive: true, force: true });
      rmSync(tempWlRunUser, { recursive: true, force: true });
    }
    expect(
      selectLinuxKeyboardBackendForTest(
        { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0' },
        '你好世界\t🎉',
        (b) => (b === 'xdotool' ? '/usr/bin/xdotool' : b === 'wtype' ? '/usr/bin/wtype' : null),
      ),
    ).toEqual({ kind: 'wtype', binary: '/usr/bin/wtype' });
    expect(
      selectLinuxKeyboardBackendForTest(
        { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0' },
        'hello',
        (b) => (b === 'xdotool' ? '/usr/bin/xdotool' : b === 'wtype' ? '/usr/bin/wtype' : null),
      ),
    ).toEqual({ kind: 'wtype', binary: '/usr/bin/wtype' });
    expect(() =>
      selectLinuxKeyboardBackendForTest(
        { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0' },
        '你好',
        (b) => (b === 'xdotool' ? '/usr/bin/xdotool' : b === 'ydotool' ? '/usr/bin/ydotool' : null),
      ),
    ).toThrow('linux_unicode_keyboard_unavailable');
    expect(
      selectLinuxKeyboardBackendForTest(
        { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0', XDG_SESSION_TYPE: 'x11' },
        '你好',
        (b) => (b === 'xdotool' ? '/usr/bin/xdotool' : b === 'wtype' ? '/usr/bin/wtype' : null),
      ),
    ).toEqual({ kind: 'xdotool', binary: '/usr/bin/xdotool' });
    expect(() =>
      selectLinuxKeyboardBackendForTest({ WAYLAND_DISPLAY: 'wayland-0' }, '你好', (b) => (b === 'ydotool' ? '/usr/bin/ydotool' : null)),
    ).toThrow('linux_unicode_keyboard_unavailable');
    const x11Backend = selectLinuxKeyboardBackendForTest({ DISPLAY: ':0' }, '-flag', (b) => (b === 'xdotool' ? '/usr/bin/xdotool' : null));
    expect(buildLinuxKeyboardCommandArgsForTest(x11Backend, { kind: 'text', text: '-flag' })).toEqual({
      binary: '/usr/bin/xdotool',
      args: ['type', '--clearmodifiers', '--delay', '0', '--', '-flag'],
    });
    expect(buildLinuxKeyboardCommandArgsForTest(x11Backend, { kind: 'text', text: '中文日本語한국어Привет' })).toEqual({
      binary: '/usr/bin/xdotool',
      args: ['type', '--clearmodifiers', '--delay', '30', '--', '中文日本語한국어Привет'],
    });
    expect(buildLinuxKeyboardCommandArgsForTest(x11Backend, { kind: 'text', text: '🎉' })).toEqual({
      binary: '/usr/bin/xdotool',
      args: ['type', '--clearmodifiers', '--delay', '50', '--', '🎉'],
    });
    expect(xdotoolDelayMsForTextForTest('')).toBe(0);
    expect(xdotoolDelayMsForTextForTest('   ')).toBe(0);
    expect(splitXdotoolTextByDelayTierForTest('')).toEqual([]);
    expect(splitXdotoolTextByDelayTierForTest('   ')).toEqual([{ text: '   ', delayMs: 0 }]);
    const mixedPolyglot = 'Hello中文123日本語한국어Привет🎉测试';
    const splitPolyglot = splitXdotoolTextByDelayTierForTest(mixedPolyglot);
    expect(splitPolyglot).toEqual([
      { text: 'Hello', delayMs: 0 },
      { text: '中文', delayMs: 30 },
      { text: '123', delayMs: 0 },
      { text: '日本語한국어Привет', delayMs: 30 },
      { text: '🎉', delayMs: 50 },
      { text: '测试', delayMs: 30 },
    ]);
    expect(splitPolyglot.map((s) => s.text).join('')).toBe(mixedPolyglot);
    expect(expandLinuxKeyboardSegmentsForTest({ kind: 'wtype', binary: '/usr/bin/wtype' }, [{ kind: 'text', text: mixedPolyglot }])).toEqual([
      { kind: 'text', text: mixedPolyglot },
    ]);
    expect(linuxLocaleIsUtf8ForTest('zh_CN.GBK')).toBe(false);
    expect(resolveLinuxUtf8LocaleOverrideForTest({ LC_CTYPE: 'zh_CN.GBK' }, ['C', 'zh_CN.gbk', 'zh_CN.utf8'])).toBe('zh_CN.utf8');
    expect(resolveLinuxUtf8LocaleOverrideForTest({ LC_CTYPE: 'zh_CN.GBK' }, ['C', 'zh_CN.gbk'])).toBeNull();

    const bounds = parseXdotoolWindowGeometryShellForTest('WINDOW=99\nX=100\nY=50\nWIDTH=800\nHEIGHT=600\n');
    expect(bounds).toEqual({ x: 100, y: 50, width: 800, height: 600 });
    expect(resolveWindowRelativeClickForTest(bounds!, 25, 40)).toEqual({ x: 125, y: 90 });
    expect(resolveWindowRelativeClickForTest(bounds!, 850, 40)).toBeNull();
    expect(buildLinuxXdotoolClickArgsForTest(125, 90, 'right', 2)).toEqual([
      'mousemove', '--sync', '125', '90', 'click', '--clearmodifiers', '--repeat', '2', '--delay', '0', '3',
    ]);

    // Untrusted macOS temp binary verification (non-executable fixture)
    const secRoot = mkdtempSync(join(tmpdir(), 'imcodes-sec-helper-'));
    try {
      const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
      const privDir = join(secRoot, 'priv');
      mkdirSync(privDir, { mode: 0o700 });
      chmodSync(privDir, 0o700);
      const binFile = join(privDir, 'helper');
      writeFileSync(binFile, '#!/bin/sh\n');
      chmodSync(binFile, 0o700);
      expect(verifyTrustedMacosInputBinaryForTest(privDir, binFile, uid, false)).toBe(true);
      expect(verifyTrustedMacosInputBinaryForTest(privDir, binFile, uid + 1, false)).toBe(false);
      chmodSync(binFile, 0o755);
      expect(verifyTrustedMacosInputBinaryForTest(privDir, binFile, uid, false)).toBe(false);
      chmodSync(binFile, 0o777);
      expect(verifyTrustedMacosInputBinaryForTest(privDir, binFile, uid, true)).toBe(false);
      chmodSync(binFile, 0o700);
      const symBin = join(privDir, 'sym-helper');
      symlinkSync(binFile, symBin);
      expect(verifyTrustedMacosInputBinaryForTest(privDir, symBin, uid, false)).toBe(false);
      const openDir = join(secRoot, 'world-dir');
      mkdirSync(openDir, { mode: 0o777 });
      chmodSync(openDir, 0o777);
      const binInOpen = join(openDir, 'helper');
      writeFileSync(binInOpen, '#!/bin/sh\n');
      chmodSync(binInOpen, 0o700);
      expect(verifyTrustedMacosInputBinaryForTest(openDir, binInOpen, uid, true)).toBe(false);
    } finally {
      rmSync(secRoot, { recursive: true, force: true });
    }

    // Linux partial delivery & plaintext redaction on timeout
    const linuxCalls: Array<{ file: string; args: string[]; timeoutMs: number }> = [];
    setLinuxExecRunnerOverrideForTest(async (file, args, timeoutMs) => {
      linuxCalls.push({ file, args, timeoutMs });
      if (file.endsWith('locale')) {
        return { stdout: 'en_US.utf8\n', stderr: '', timedOut: false };
      }
      if (args.includes('Return') || args.includes('second')) {
        return {
          stdout: '',
          stderr: '',
          timedOut: true,
          error: `Command failed: ${file} ${args.join(' ')}`,
        };
      }
      return { stdout: '', stderr: '', timedOut: false };
    });
    try {
      let caught: unknown = null;
      try {
        await runDirectLinuxTypeTextForTest(
          'SUPER_SECRET_ALPHA\tsecond',
          Date.now() + 2000,
          undefined,
          {
            env: { DISPLAY: ':0', LC_CTYPE: 'zh_CN.GBK', PATH: '/usr/bin' },
            findBin: (name) => (name === 'xdotool' ? '/usr/bin/xdotool' : name === 'locale' ? '/usr/bin/locale' : null),
          },
        );
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(DirectInputFailure);
      const df = caught as DirectInputFailure;
      expect(df.code).toBe('direct_input_partial_delivery');
      expect(df.opts.partialOrUncertain).toBe(true);
      expect(df.message).not.toContain('SUPER_SECRET_ALPHA');

      // Mixed-script X11 typing splits ASCII/BMP/non-BMP tiers accurately & forbids replay on mid-string failure
      linuxCalls.length = 0;
      setLinuxExecRunnerOverrideForTest(async (file, args, timeoutMs) => {
        linuxCalls.push({ file, args, timeoutMs });
        return { stdout: '', stderr: '', timedOut: false };
      });
      await expect(
        runDirectLinuxTypeTextForTest('Hello中文123日本語한국어Привет🎉测试', Date.now() + 2000, undefined, {
          env: { DISPLAY: ':0', LANG: 'C.UTF-8', PATH: '/usr/bin' },
          findBin: (name) => (name === 'xdotool' ? '/usr/bin/xdotool' : null),
        }),
      ).resolves.toBe(true);
      expect(linuxCalls.map((c) => c.args)).toEqual([
        ['type', '--clearmodifiers', '--delay', '0', '--', 'Hello'],
        ['type', '--clearmodifiers', '--delay', '30', '--', '中文'],
        ['type', '--clearmodifiers', '--delay', '0', '--', '123'],
        ['type', '--clearmodifiers', '--delay', '30', '--', '日本語한국어Привет'],
        ['type', '--clearmodifiers', '--delay', '50', '--', '🎉'],
        ['type', '--clearmodifiers', '--delay', '30', '--', '测试'],
      ]);
      // Failure on 2nd split chunk ('中文') after 'Hello' ran MUST return direct_input_partial_delivery (partialOrUncertain=true)
      let x11Step = 0;
      setLinuxExecRunnerOverrideForTest(async (file, args) => {
        x11Step += 1;
        if (x11Step === 2) {
          return { stdout: '', stderr: 'xdo failed', timedOut: false, exitCode: 1, error: `Command failed: ${file} ${args.join(' ')}` };
        }
        return { stdout: '', stderr: '', timedOut: false };
      });
      let caughtSplitFail: unknown = null;
      try {
        await runDirectLinuxTypeTextForTest('Hello中文', Date.now() + 2000, undefined, {
          env: { DISPLAY: ':0', LANG: 'C.UTF-8', PATH: '/usr/bin' },
          findBin: (name) => (name === 'xdotool' ? '/usr/bin/xdotool' : null),
        });
      } catch (e) {
        caughtSplitFail = e;
      }
      expect(caughtSplitFail).toBeInstanceOf(DirectInputFailure);
      expect((caughtSplitFail as DirectInputFailure).code).toBe('direct_input_partial_delivery');
      expect((caughtSplitFail as DirectInputFailure).opts.partialOrUncertain).toBe(true);

      // Single deadline shared across locale -a and segments (expired locale skips typing segments)
      linuxCalls.length = 0;
      const startDl = Date.now() + 20;
      setLinuxExecRunnerOverrideForTest(async (file, args, timeoutMs) => {
        linuxCalls.push({ file, args, timeoutMs });
        await new Promise((r) => setTimeout(r, 30));
        return { stdout: 'en_US.utf8\n', stderr: '', timedOut: false };
      });
      await expect(
        runDirectLinuxTypeTextForTest(
          '中文载荷\tTab',
          startDl,
          undefined,
          {
            env: { DISPLAY: ':0', LC_CTYPE: 'zh_CN.GBK', PATH: '/usr/bin' },
            findBin: (name) => (name === 'xdotool' ? '/usr/bin/xdotool' : name === 'locale' ? '/usr/bin/locale' : null),
          },
        ),
      ).rejects.toMatchObject({ code: TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED });
      expect(linuxCalls.some((c) => c.file.includes('xdotool'))).toBe(false);

      // Coexistence click (Wayland+XWayland) rejects X11 click cleanly so OCU handles Wayland windows
      await expect(
        runDirectLinuxClickForTest(
          { app: 'LibreOffice', x: 20, y: 20, button: 'left', clicks: 1, smooth: false },
          Date.now() + 2000,
          undefined,
          {
            env: { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0', PATH: '/usr/bin' },
            findBin: (name) => (name === 'xdotool' ? '/usr/bin/xdotool' : null),
          },
        ),
      ).rejects.toMatchObject({ code: 'linux_x11_display_required' });

      // X11 click with missing upper window geometry fails with linux_occlusion_unverified without invoking getactivewindow
      linuxCalls.length = 0;
      setLinuxExecRunnerOverrideForTest(async (file, args) => {
        linuxCalls.push({ file, args, timeoutMs: 0 });
        if (args[0] === 'search') return { stdout: '100\n', stderr: '', timedOut: false };
        if (args[0] === 'getwindowgeometry' && args[2] === '100') {
          return { stdout: 'WINDOW=100\nX=0\nY=0\nWIDTH=500\nHEIGHT=500\n', stderr: '', timedOut: false };
        }
        if (args[0] === '-root') return { stdout: '_NET_CLIENT_LIST_STACKING(WINDOW): window id # 0x64, 0x65\n', stderr: '', timedOut: false };
        if (args[0] === 'getwindowgeometry' && args[2] === '101') {
          return { stdout: '', stderr: 'BadWindow', timedOut: false, exitCode: 1, error: 'Command failed' };
        }
        return { stdout: '100\n', stderr: '', timedOut: false };
      });
      await expect(
        runDirectLinuxClickForTest(
          { app: 'LibreOffice', x: 20, y: 20, button: 'left', clicks: 1, smooth: false },
          Date.now() + 2000,
          undefined,
          {
            env: { DISPLAY: ':0', PATH: '/usr/bin' },
            findBin: (name) => (name === 'xdotool' ? '/usr/bin/xdotool' : name === 'xprop' ? '/usr/bin/xprop' : null),
          },
        ),
      ).rejects.toMatchObject({ code: 'linux_occlusion_unverified' });
      expect(linuxCalls.some((c) => c.args[0] === 'getactivewindow')).toBe(false);

      // X11 click --repeat 2 non-zero exit after launch returns direct_input_partial_delivery (never fallback)
      setLinuxExecRunnerOverrideForTest(async (_file, args) => {
        if (args[0] === 'search') return { stdout: '100\n', stderr: '', timedOut: false };
        if (args[0] === 'getwindowgeometry') return { stdout: 'WINDOW=100\nX=0\nY=0\nWIDTH=500\nHEIGHT=500\n', stderr: '', timedOut: false };
        if (args[0] === '-root') return { stdout: '_NET_CLIENT_LIST_STACKING(WINDOW): window id # 0x64\n', stderr: '', timedOut: false };
        if (args.includes('--repeat')) return { stdout: '', stderr: 'xdo error', timedOut: false, exitCode: 1, error: 'Command failed' };
        return { stdout: '', stderr: '', timedOut: false };
      });
      let caughtRepeat: unknown;
      try {
        await runDirectLinuxClickForTest(
          { app: 'LibreOffice', x: 20, y: 20, button: 'left', clicks: 2, smooth: false },
          Date.now() + 2000,
          undefined,
          {
            env: { DISPLAY: ':0', PATH: '/usr/bin' },
            findBin: (name) => (name === 'xdotool' ? '/usr/bin/xdotool' : name === 'xprop' ? '/usr/bin/xprop' : null),
          },
        );
      } catch (e) {
        caughtRepeat = e;
      }
      expect(caughtRepeat).toBeInstanceOf(DirectInputFailure);
      expect((caughtRepeat as DirectInputFailure).code).toBe('direct_input_partial_delivery');
      expect((caughtRepeat as DirectInputFailure).opts.partialOrUncertain).toBe(true);
    } finally {
      setLinuxExecRunnerOverrideForTest(null);
    }

    const { runComputerUseTool } = await import('../../src/node/computer-use-runner.js');
    const ocuCalls: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const typedCalls: string[] = [];
    const clickCalls: Array<{ app: string; x: number; y: number; button: string; clicks: number; smooth: boolean }> = [];
    let kbHookMode: 'ok' | 'fallback' | 'partial' | 'leak_timeout' = 'ok';
    let failClick = false;
    setOcuMcpCallHookForTest((tool, args) => {
      ocuCalls.push({ tool, args });
      if (tool === 'list_apps') {
        return { content: [{ type: 'text', text: '{"activeApp":"LibreOffice","windowTitle":"Sheet1"}' }] };
      }
      if (tool === 'get_app_state') {
        return { content: [{ type: 'text', text: 'App: LibreOffice\nWindow: Sheet1' }] };
      }
      return { content: [{ type: 'text', text: `ok_${tool}` }] };
    });
    setDirectKeyboardTypeTextForTest((t) => {
      if (kbHookMode === 'fallback') return false;
      if (kbHookMode === 'partial') {
        throw new DirectInputFailure('direct_input_partial_delivery', { partialOrUncertain: true });
      }
      if (kbHookMode === 'leak_timeout') {
        throw new DirectInputFailure(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED, { partialOrUncertain: true, timedOut: true });
      }
      typedCalls.push(t);
      return true;
    });
    setDirectCoordinateClickForTest((c) => {
      if (failClick) return false;
      clickCalls.push(c);
      return true;
    });

    try {
      const secret = '你好世界\t测试123\n第二行🎉';
      const rType = await runComputerUseTool({
        correlationId: 'corr_node_fast_type',
        tool: 'type_text',
        arguments: { text: secret },
        timeoutMs: 3000,
      });
      expect(rType.ok).toBe(true);
      expect(typedCalls).toEqual([secret]);
      expect(JSON.stringify(rType)).not.toContain('你好世界');
      expect(ocuCalls).toHaveLength(0);

      const rClick = await runComputerUseTool({
        correlationId: 'corr_node_fast_click',
        tool: 'click',
        arguments: { app: 'LibreOffice', x: 10, y: 20, button: 'right', clicks: 2 },
        timeoutMs: 3000,
      });
      expect(rClick.ok).toBe(true);
      expect(clickCalls).toEqual([{ app: 'LibreOffice', x: 10, y: 20, button: 'right', clicks: 2, smooth: false }]);
      expect(ocuCalls).toHaveLength(0);

      // macOS: smooth=true routes to OCU MCP with smooth stripped; win32: smooth=true goes to direct backend with smooth=true
      setDirectClickPlatformOverrideForTest('darwin');
      const rSmoothMac = await runComputerUseTool({
        correlationId: 'corr_node_smooth_click_mac',
        tool: 'click',
        arguments: { app: 'LibreOffice', x: 15, y: 25, smooth: true },
        timeoutMs: 3000,
      });
      expect(rSmoothMac.ok).toBe(true);
      expect(clickCalls).toHaveLength(1);
      expect(ocuCalls).toHaveLength(1);
      expect(ocuCalls[0]!.tool).toBe('click');
      expect(ocuCalls[0]!.args.smooth).toBeUndefined();

      setDirectClickPlatformOverrideForTest('win32');
      try {
        ocuCalls.length = 0;
        clickCalls.length = 0;
        await runComputerUseTool({
          correlationId: 'corr_node_win_smooth_default',
          tool: 'click',
          arguments: { app: 'LibreOffice', x: 1, y: 2 },
          timeoutMs: 3000,
        });
        await runComputerUseTool({
          correlationId: 'corr_node_win_smooth_false',
          tool: 'click',
          arguments: { app: 'LibreOffice', x: 3, y: 4, smooth: false },
          timeoutMs: 3000,
        });
        await runComputerUseTool({
          correlationId: 'corr_node_win_smooth_true',
          tool: 'click',
          arguments: { app: 'LibreOffice', x: 5, y: 6, smooth: true },
          timeoutMs: 3000,
        });
        expect(clickCalls.map((c) => c.smooth)).toEqual([false, false, true]);
        expect(ocuCalls).toHaveLength(0);

        clickCalls.length = 0;
        const rWinBatchSmooth = await runComputerUseTool({
          correlationId: 'corr_node_win_batch_smooth',
          tool: 'action_batch',
          arguments: {
            app: 'LibreOffice',
            returnStateAfter: 'none',
            steps: [
              { tool: 'click', arguments: { x: 1, y: 2 } },
              { tool: 'click', arguments: { x: 3, y: 4, smooth: false } },
              { tool: 'click', arguments: { x: 5, y: 6, smooth: true } },
            ],
          },
          timeoutMs: 3000,
        });
        expect(rWinBatchSmooth.ok).toBe(true);
        expect(clickCalls.map((c) => c.smooth)).toEqual([false, false, true]);
      } finally {
        setDirectClickPlatformOverrideForTest(null);
      }

      ocuCalls.length = 0;
      typedCalls.length = 0;
      clickCalls.length = 0;
      const rBatch = await runComputerUseTool({
        correlationId: 'corr_node_batch_fast_noprobes',
        tool: 'action_batch',
        arguments: {
          app: 'LibreOffice',
          returnStateAfter: 'none',
          steps: [
            { tool: 'click', arguments: { x: 10, y: 20 } },
            { tool: 'type_text', arguments: { text: 'cell1' } },
          ],
        },
        timeoutMs: 3000,
      });
      expect(rBatch.ok).toBe(true);
      expect(clickCalls).toHaveLength(1);
      expect(typedCalls).toEqual(['cell1']);
      expect(ocuCalls).toHaveLength(0);

      // Partial delivery must NEVER replay to OCU MCP and must NEVER retry even with stepRetries=2!
      ocuCalls.length = 0;
      kbHookMode = 'partial';
      const rPartialSingle = await runComputerUseTool({
        correlationId: 'corr_node_partial_single',
        tool: 'type_text',
        arguments: { text: 'NEVER_REPLAY_SECRET' },
        timeoutMs: 3000,
      });
      expect(rPartialSingle.ok).toBe(false);
      expect(rPartialSingle.error).toBe('direct_input_partial_delivery');
      expect(JSON.stringify(rPartialSingle)).not.toContain('NEVER_REPLAY_SECRET');
      expect(ocuCalls).toHaveLength(0);

      const rPartialBatch = await runComputerUseTool({
        correlationId: 'corr_node_partial_batch',
        tool: 'action_batch',
        arguments: {
          app: 'LibreOffice',
          returnStateAfter: 'none',
          stepRetries: 2,
          steps: [
            { tool: 'type_text', arguments: { text: 'NEVER_REPLAY_BATCH_SECRET' } },
          ],
        },
        timeoutMs: 3000,
      });
      expect(rPartialBatch.ok).toBe(false);
      expect(rPartialBatch.error).toContain('direct_input_partial_delivery');
      expect(JSON.stringify(rPartialBatch)).not.toContain('NEVER_REPLAY_BATCH_SECRET');
      expect(ocuCalls).toHaveLength(0);

      kbHookMode = 'fallback';
      failClick = true;
      ocuCalls.length = 0;
      const rFb = await runComputerUseTool({
        correlationId: 'corr_node_fb',
        tool: 'action_batch',
        arguments: {
          app: 'LibreOffice',
          returnStateAfter: 'none',
          steps: [
            { tool: 'click', arguments: { x: 10, y: 20 } },
            { tool: 'type_text', arguments: { text: 'fb' } },
          ],
        },
        timeoutMs: 3000,
      });
      expect(rFb.ok).toBe(true);
      expect(ocuCalls.map((c) => c.tool)).toEqual(['click', 'type_text']);

      // Serialization lock: concurrent standalone type_text waits for in-flight action_batch to finish
      const seqEvents: string[] = [];
      kbHookMode = 'ok';
      setOcuMcpCallHookForTest(async (tool) => {
        if (tool === 'press_key') {
          await new Promise((r) => setTimeout(r, 80));
        }
        seqEvents.push(`ocu:${tool}`);
        return { content: [{ type: 'text', text: 'ok' }] };
      });
      setDirectKeyboardTypeTextForTest((t) => {
        seqEvents.push(`kb:${t}`);
        return true;
      });
      const pBatch = runComputerUseTool({
        correlationId: 'corr_node_ser_batch',
        tool: 'action_batch',
        arguments: {
          app: 'LibreOffice',
          returnStateAfter: 'none',
          steps: [
            { tool: 'press_key', arguments: { key: 'a' } },
            { tool: 'type_text', arguments: { text: 'step2' } },
          ],
        },
        timeoutMs: 3000,
      });
      await new Promise((r) => setTimeout(r, 15));
      const pStandalone = runComputerUseTool({
        correlationId: 'corr_node_ser_stand',
        tool: 'type_text',
        arguments: { text: 'after_batch' },
        timeoutMs: 3000,
      });
      const [resSeqB, resSeqS] = await Promise.all([pBatch, pStandalone]);
      expect(resSeqB.ok).toBe(true);
      expect(resSeqS.ok).toBe(true);
      expect(seqEvents).toEqual(['ocu:press_key', 'kb:step2', 'kb:after_batch']);
    } finally {
      setDirectClickPlatformOverrideForTest(null);
      setDirectKeyboardTypeTextForTest(null);
      setDirectCoordinateClickForTest(null);
      setOcuMcpCallHookForTest(null);
    }

    // 7. Windows foreground query response decodes UTF-8 Base64 (CP936-safe) and PS helper uses GetWindowTextW
    const { parseFastWindowsForegroundResponseForTest } = await import('../../src/node/computer-use-runner.js');
    expect(psScript).toContain('GetWindowTextW');
    expect(psScript).toContain('GetWindowTextLengthW');
    expect(psScript).toContain('CharSet = CharSet.Unicode');
    expect(psScript).toContain('QueryForeground');
    const winTitle = '记事本 - 财务报表 🎉';
    const fgJson = JSON.stringify({
      id: 11,
      ok: true,
      appB64: Buffer.from('notepad', 'utf8').toString('base64'),
      titleB64: Buffer.from(winTitle, 'utf8').toString('base64'),
      windowId: 262208,
      pid: 7420,
    });
    expect(parseFastWindowsForegroundResponseForTest(fgJson)).toEqual({
      app: 'notepad',
      windowTitle: winTitle,
      windowId: 262208,
    });
    expect(
      parseFastWindowsForegroundResponseForTest(
        JSON.stringify({ id: 12, ok: true, appB64: '', titleB64: '', windowId: 0, pid: 0 }),
      ),
    ).toBeNull();
  });

  it('maps macOS unsupportedTool(screenshot) and cgWindowNotFound(-10005) to actionable errors', () => {
    const shotErr = normalizeComputerUseErrorForTest(
      'screenshot',
      'unsupportedTool("screenshot")',
      'darwin',
    );
    expect(shotErr.error).toContain('macos_screenshot_unsupported_by_helper');
    expect(shotErr.error).not.toContain('unsupportedTool');

    const cgErr = normalizeComputerUseErrorForTest(
      'get_app_state',
      'Apple event error -10005: cgWindowNotFound',
      'darwin',
    );
    expect(cgErr.error).toContain('macos_target_app_ax_disabled');
    expect(cgErr.error).toContain('browser_*');

    // Non-macOS keeps original message unchanged.
    const linuxErr = normalizeComputerUseErrorForTest(
      'screenshot',
      'unsupportedTool("screenshot")',
      'linux',
    );
    expect(linuxErr.error).toBe('unsupportedTool("screenshot")');
  });
});
