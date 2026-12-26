import { existsSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { WORKER_PRIVACY_FRAME } from '../../src/node/remote-desktop-privacy-ipc.js';
import {
  WORKER_CONSENT_FRAME,
  WORKER_CONSENT_OUTCOME,
} from '../../src/node/remote-desktop-consent-ipc.js';
import {
  CANONICAL_LOGO,
  GENERATED_HEADER,
  LOGO_SIZES,
  renderHeader,
} from '../../scripts/generate-remote-desktop-brand-asset.mjs';
import { readSource } from '../helpers/read-source.js';

/**
 * The worker's source list lives in three places -- BUILD.gn for the pinned
 * libwebrtc build, `$ProductionSources`/`$Tests` for the SDK build, and
 * `$ExpectedSources` for the file overlay copied into the checkout -- because
 * each consumer reads a different build system. Adding a translation unit to
 * only one of them still compiles locally and still passes every unit test: the
 * failure is an unresolved symbol at link time, on CI, on the one job that
 * produces the signed artifact nodes actually upgrade to. Keep them in step.
 */
const NATIVE = resolve(__dirname, '..', '..', 'native', 'windows-remote-desktop');
const COMMON = resolve(__dirname, '..', '..', 'native', 'remote-desktop-common');

function read(name: string): string {
  return readSource(resolve(NATIVE, name));
}

function readCommon(name: string): string {
  return readSource(resolve(COMMON, name));
}

function gnTargetSources(gn: string, target: string): string[] {
  const declaration = gn.indexOf(`"${target}"`);
  expect(declaration, `${target} is declared in BUILD.gn`).toBeGreaterThan(-1);
  const start = gn.indexOf('sources = [', declaration);
  const end = gn.indexOf(']', start);
  return [...gn.slice(start, end).matchAll(/"([^"]+\.(?:cc|h))"/g)].map((match) => match[1]!);
}

function powershellList(script: string, startMarker: string, endMarker: string): string[] {
  const start = script.indexOf(startMarker);
  expect(start, `${startMarker} exists`).toBeGreaterThan(-1);
  const end = script.indexOf(endMarker, start);
  return [...script.slice(start, end).matchAll(/'([^']+)'/g)].map((match) => match[1]!);
}

describe('windows remote-desktop build manifests', () => {
  const gn = read('BUILD.gn');
  const sdk = read('build-worker-from-sdk.ps1');
  const overlay = read('build-worker.ps1');

  const workerSources = gnTargetSources(gn, 'imcodes_remote_desktop_worker');
  const testTargets = [...gn.matchAll(/rtc_test\("([^"]+)"\)/g)].map((match) => match[1]!);
  const productionSources = powershellList(sdk, '$ProductionSources = @(', '$Tests = [ordered]@{');
  const expectedSources = powershellList(overlay, '$ExpectedSources = @(', '\n)');
  const expectedCommonSources = powershellList(
    overlay,
    '$ExpectedCommonSources = @(',
    '\n)',
  );

  it('compiles every worker translation unit in the SDK build too', () => {
    const missing = workerSources
      .filter((source) => source.endsWith('.cc'))
      .filter((source) => !productionSources.includes(source));
    expect(missing).toEqual([]);
  });

  it('links winmm.lib in every build target and script that compiles worker_policy.cc', () => {
    const gnTargetBody = (target: string): string => {
      const decl = gn.indexOf(`"${target}"`);
      const openBrace = gn.indexOf('{', decl);
      expect(openBrace, `${target} body opens in BUILD.gn`).toBeGreaterThan(-1);
      let depth = 0;
      for (let i = openBrace; i < gn.length; i += 1) {
        if (gn[i] === '{') depth += 1;
        else if (gn[i] === '}') {
          depth -= 1;
          if (depth === 0) return gn.slice(openBrace, i + 1);
        }
      }
      throw new Error(`Unclosed GN block for ${target}`);
    };
    const gnTargets = ['imcodes_remote_desktop_worker', ...testTargets];
    for (const target of gnTargets) {
      if (!gnTargetSources(gn, target).includes('worker_policy.cc')) continue;
      const block = gnTargetBody(target);
      const libsIndex = block.indexOf('libs = [');
      expect(libsIndex, `${target} declares libs`).toBeGreaterThan(-1);
      const libsEnd = block.indexOf(']', libsIndex);
      expect(block.slice(libsIndex, libsEnd), `${target} links winmm.lib`).toContain('"winmm.lib"');
    }
    const systemLibs = powershellList(sdk, '$SystemLibraries = @(', '\n)');
    expect(systemLibs).toContain('winmm.lib');
    const workerPolicyBat = read('run-worker-policy-unittest.bat');
    expect(workerPolicyBat).toContain('worker_policy.cc');
    const linkLine = workerPolicyBat
      .split(/\r?\n/)
      .find((line) => line.includes('worker_policy.cc') && line.includes('/link '));
    expect(linkLine, 'run-worker-policy-unittest.bat compiles and links worker_policy.cc').toBeDefined();
    expect(linkLine!.slice(linkLine!.indexOf('/link '))).toMatch(/\bwinmm\.lib\b/i);
  });

  it('copies every worker source into the pinned checkout overlay', () => {
    const missing = workerSources.filter((source) => !expectedSources.includes(source));
    expect(missing).toEqual([]);
  });

  it('builds every declared unit test in the SDK build too', () => {
    const sdkTests = sdk.slice(sdk.indexOf('$Tests = [ordered]@{'), sdk.indexOf('$SystemLibraries'));
    for (const target of testTargets) {
      expect(sdkTests, `${target} is built by the SDK script`).toContain(`${target} = @(`);
      for (const source of gnTargetSources(gn, target).filter((name) => name.endsWith('.cc'))) {
        const entry = sdkTests.slice(sdkTests.indexOf(`${target} = @(`));
        expect(entry.slice(0, entry.indexOf(')')), `${target} compiles ${source}`).toContain(`'${source}'`);
      }
    }
  });

  it('links the common protocol, transport and quality implementation in both Windows builds', () => {
    expect(gn).toContain('//third_party/imcodes_remote_desktop/common:remote_desktop_common');
    for (const source of [
      // ice_candidate_queue.cc is deliberately absent: the pre-SDP queue lives
      // in transport_session_core.cc, and the standalone class it replaced had
      // no production consumer left.
      'common\\json_protocol.cc',
      'common\\quality_ladder.cc',
      'common\\transport_session_core.cc',
    ]) {
      expect(productionSources).toContain(source);
    }
    expect(sdk).toContain('$CommonSourceDirectory');
    expect(sdk).toContain('$CommonOverlaySource');
    expect(overlay).toContain('$ExpectedCommonSources');
    expect(overlay).toContain('$CommonTargetDirectory');
    const commonBuild = readCommon('BUILD.gn');
    const declaredCommonSources = [...new Set([
      ...commonBuild.matchAll(/"([^\"]+\.(?:cc|h))"/g),
    ].map((match) => match[1]!))];
    for (const source of declaredCommonSources) {
      expect(expectedCommonSources, `${source} is copied into the common overlay`).toContain(source);
    }
    const commonFiles = readdirSync(COMMON).sort();
    expect(expectedCommonSources.slice().sort()).toEqual(commonFiles);
    expect(['BUILD.gn', ...declaredCommonSources].sort()).toEqual(commonFiles);
  });

  // The GN build links every test against the whole common library, so it can
  // never miss a common unit. The SDK build lists translation units per target
  // by hand, and the rule above only compares against GN test sources -- which
  // never name common units. So a production source that starts calling a common
  // function (worker_policy.cc -> PresentedFrameCompatibleWithDisplay in
  // common/value_types.cc) links in GN, passes every other check here, and fails
  // with an unresolved symbol on the SDK job.
  //
  // Derived, not restated: follow each listed translation unit's includes through
  // every spelling -- worker-local headers, the forwarding shims such as
  // third_party/imcodes_remote_desktop/json_protocol.h, common headers, and the
  // common units that get pulled in -- and require the implementation unit of every
  // common header reached. C++ cannot call what it has not declared, so this never
  // misses a link obligation. It may require a unit only used for its types; that
  // costs one self-contained object, because every SDK target already links the
  // same libwebrtc/jsoncpp archive.
  it('links every remote-desktop-common unit reachable from its listed translation units', () => {
    const commonUnitsReachableFrom = (translationUnit: string): Set<string> => {
      const required = new Set<string>();
      const start = translationUnit.startsWith('common\\')
        ? resolve(COMMON, translationUnit.slice('common\\'.length))
        : resolve(NATIVE, translationUnit);
      expect(existsSync(start), `${translationUnit} exists on disk`).toBe(true);
      const pending = [start];
      const visited = new Set<string>();
      while (pending.length > 0) {
        const file = pending.pop()!;
        if (visited.has(file)) continue;
        visited.add(file);
        const directory = file.startsWith(COMMON) ? COMMON : NATIVE;
        for (const [, include] of readSource(file).matchAll(/#include "([^"]+)"/g)) {
          const common = /^third_party\/imcodes_remote_desktop\/common\/(\w+\.h)$/.exec(include!)?.[1];
          const local = /^third_party\/imcodes_remote_desktop\/(\w+\.h)$/.exec(include!)?.[1];
          const relative = /^(\w+\.h)$/.exec(include!)?.[1];
          const header = common ? resolve(COMMON, common)
            : local ? resolve(NATIVE, local)
              : relative ? resolve(directory, relative) : undefined;
          if (!header || !existsSync(header)) continue;
          pending.push(header);
          if (!header.startsWith(COMMON)) continue;
          const unit = header.slice(0, -'.h'.length) + '.cc';
          if (!existsSync(unit)) continue;
          required.add(`common\\${unit.slice(COMMON.length + 1)}`);
          pending.push(unit);
        }
      }
      return required;
    };
    const sdkTests = sdk.slice(sdk.indexOf('$Tests = [ordered]@{'), sdk.indexOf('$SystemLibraries'));
    const targets = new Map<string, string[]>([
      ['ProductionSources', productionSources],
      ...[...sdkTests.matchAll(/(\w+) = @\(([\s\S]*?)\)/g)]
        .map((match) => [match[1]!, [...match[2]!.matchAll(/'([^']+)'/g)].map((unit) => unit[1]!)] as [string, string[]]),
    ]);
    expect(targets.size, 'the SDK test table was parsed').toBeGreaterThan(1);
    for (const [target, units] of targets) {
      for (const unit of units) {
        for (const required of commonUnitsReachableFrom(unit)) {
          expect(units, `${target}: ${unit} reaches ${required.replace('.cc', '.h')}, so ${required} must be linked`).toContain(required);
        }
      }
    }
  });

  it('maps every SDK target translation unit to a distinct object filename', () => {
    const sdkTests = sdk.slice(sdk.indexOf('$Tests = [ordered]@{'), sdk.indexOf('$SystemLibraries'));
    const targets = new Map<string, string[]>([
      ['ProductionSources', productionSources],
      ...[...sdkTests.matchAll(/(\w+) = @\(([\s\S]*?)\)/g)]
        .map((match) => [match[1]!, [...match[2]!.matchAll(/'([^']+)'/g)].map((unit) => unit[1]!)] as [string, string[]]),
    ]);
    for (const [target, units] of targets) {
      const seenObjects = new Map<string, string>();
      for (const unit of units) {
        const stem = unit.split(/[\\/]/).pop()!.replace(/\.[^.]+$/u, '');
        const objectName = `${stem}.obj`;
        const prior = seenObjects.get(objectName);
        expect(prior, `${target}: ${unit} collides with ${prior} at ${objectName}`).toBeUndefined();
        seenObjects.set(objectName, unit);
      }
    }
    expect(targets.get('peer_session_unittests')).toContain('common\\quality_ladder.cc');
    expect(gnTargetSources(gn, 'peer_session_unittests')).not.toContain('quality_ladder.cc');
  });

  it('maps every packaged source header include to the copied SDK manifest', () => {
    // The SDK overlay has two explicit namespaces: worker headers are copied
    // to third_party/imcodes_remote_desktop, while shared headers are copied
    // below third_party/imcodes_remote_desktop/common. A source include that
    // names the wrong namespace can compile in the checkout (because another
    // include path happens to expose it) but fail in the packaged SDK. Keep
    // this check derived from the two manifests so every future packaged
    // source/header addition is covered without a second hand-written list.
    const packaged = [
      ...expectedSources.map((name) => ({ name, path: resolve(NATIVE, name), namespace: 'worker' as const })),
      ...expectedCommonSources.map((name) => ({ name, path: resolve(COMMON, name), namespace: 'common' as const })),
    ];
    const manifests = {
      worker: new Set(expectedSources),
      common: new Set(expectedCommonSources),
    };
    for (const entry of packaged) {
      expect(existsSync(entry.path), `${entry.name} exists in its source manifest`).toBe(true);
      const source = readSource(entry.path);
      for (const [, include] of source.matchAll(/#include\s+"([^"]+)"/g)) {
        let target: { name: string; namespace: 'worker' | 'common' } | undefined;
        const common = /^third_party\/imcodes_remote_desktop\/common\/(.+)$/.exec(include!);
        const worker = /^third_party\/imcodes_remote_desktop\/(.+)$/.exec(include!);
        if (common) target = { name: common[1]!, namespace: 'common' };
        else if (worker) target = { name: worker[1]!, namespace: 'worker' };
        if (!target) continue;
        expect(
          manifests[target.namespace].has(target.name),
          `${entry.namespace}/${entry.name} includes ${target.namespace}/${target.name}, which is absent from the SDK manifest`,
        ).toBe(true);
      }
    }
  });

  it('has a unit-test target for every unit-test source on disk', () => {
    const onDisk = readdirSync(NATIVE).filter((name) => name.endsWith('_unittest.cc'));
    for (const source of onDisk) {
      expect(gn, `${source} has an rtc_test target`).toContain(`"${source}"`);
      expect(expectedSources, `${source} is copied into the checkout`).toContain(source);
    }
    expect(onDisk.length).toBe(testTargets.length);
  });

  it('builds and runs every rtc_test target, derived rather than restated', () => {
    // THE GAP THIS CLOSES.
    //
    // build-worker.ps1 used to carry the suite names TWICE by hand -- once as
    // ninja targets, once as executables to run -- with nothing forcing the two
    // lists to agree with each other or with BUILD.gn. Both were missing
    // windows_platform_adapters_unittests and pipe_ipc_unittests, so those two
    // had rtc_test targets and sources checked in while never once being
    // compiled or executed. The existing manifest checks did not catch it:
    // they compare SOURCES against rtc_test, and both sources were present.
    //
    // The fix is to derive the list from $ExpectedSources, so this test asserts
    // the derivation exists AND that what it yields is the exact rtc_test set.
    const derived = expectedSources
      .filter((source) => source.endsWith('_unittest.cc'))
      .map((source) => source.replace(/_unittest\.cc$/u, '_unittests'))
      .sort();

    // Exact set equality in BOTH directions: a target deleted from BUILD.gn
    // and a source deleted from $ExpectedSources each turn this red.
    expect(derived).toEqual([...testTargets].sort());
    expect(derived.length).toBe(13);
    // Named explicitly, because these two are the ones that went unbuilt.
    expect(derived).toContain('windows_platform_adapters_unittests');
    expect(derived).toContain('pipe_ipc_unittests');
    expect(derived).toContain('peer_session_unittests');
    expect(derived).toContain('wasapi_loopback_capture_unittests');
    expect(derived).toContain('external_display_source_unittests');

    // The script must DERIVE, not restate. A hand-written list would satisfy
    // the set comparison above on the day it was written and drift the next
    // time a suite is added -- which is exactly what happened.
    expect(overlay).toContain('$NativeTestSuites');
    expect(overlay).toMatch(
      /\$NativeTestSuites\s*=\s*@\(\s*\$ExpectedSources\s*\|/u,
    );
    // No suite name may appear as a literal in the build or run lists. The one
    // permitted occurrence is the '_unittests' suffix used by the derivation.
    for (const suite of derived) {
      expect(overlay, `${suite} is restated as a literal`).not.toContain(`'${suite}'`);
      expect(overlay, `${suite} is restated as a literal`).not.toContain(`"${suite}"`);
    }

    // Both the ninja targets and the executables come from the one list.
    expect(overlay).toMatch(
      /\$Targets \+= @\(\$NativeTestSuites \| ForEach-Object \{/u,
    );
    expect(overlay).toContain('foreach ($TestName in $NativeTestSuites)');
  });

  it('accounts for every native test outcome instead of trusting the exit code', () => {
    // "4 ran, 2 passed, 0 failed" is not a pass: it is two tests whose outcome
    // nobody looked at. Requiring ran == passed+failed+skipped turns a silently
    // vanished test into a hard failure. Observed on real hardware --
    // display_capture reports 4/2/0 with 2 skipped, and mf_h264_encoder 3/2/0
    // with 1 skipped.
    // Asserted as the ESCAPED form the script actually contains: these live
    // inside PowerShell regex literals, so the source text carries the
    // backslashes. Asserting the bare brackets would pass only if the script
    // had stopped using a regex.
    expect(overlay).toContain('tests? from \\d+ test (?:suite|case)s? ran');
    expect(overlay).toContain('\\[  PASSED  \\] (\\d+)');
    expect(overlay).toContain('\\[  FAILED  \\] (\\d+)');
    expect(overlay).toContain('\\[  SKIPPED \\] (\\d+)');
    expect(overlay).toContain('$Ran -ne ($Passed + $Failed + $Skipped)');
    expect(overlay).toContain('Native test accounting does not close');
    // A binary that never printed a summary is a crash, which an exit code
    // alone cannot distinguish from a clean empty run.
    expect(overlay).toContain('Native test produced no gtest summary');
    // A suite that was asked for and produced no binary is a build gap.
    expect(overlay).toContain('Native test binary missing');
    // Exit code AND the failed count, not either alone.
    expect(overlay).toContain('$TestExitCode -ne 0 -or $Failed -ne 0');
  });

  it('does not let a test diagnostic on stderr abort the run', () => {
    // The script runs under $ErrorActionPreference = 'Stop', which turns a
    // native command's stderr into a TERMINATING error. That aborted the whole
    // run on input_injector_unittests, which writes
    // "imcodes-rd-input-dispatch-failed accepted=0 requested=1" from a test
    // that then passes and exits 0 -- a diagnostic reported as a build failure.
    expect(overlay).toContain("$ErrorActionPreference = 'Stop'");
    expect(overlay).toContain('$PreviousErrorAction = $ErrorActionPreference');
    expect(overlay).toContain("$ErrorActionPreference = 'Continue'");
    expect(overlay).toContain('$ErrorActionPreference = $PreviousErrorAction');
    // Restored around the invocation, not left permissive for the rest of the
    // script: the isolation must be scoped to the test call.
    const relax = overlay.indexOf("$ErrorActionPreference = 'Continue'");
    const restore = overlay.indexOf('$ErrorActionPreference = $PreviousErrorAction');
    expect(relax).toBeGreaterThan(0);
    expect(restore).toBeGreaterThan(relax);
    // Output is captured rather than discarded, or none of the counts above
    // could be parsed.
    expect(overlay).toMatch(/& \$TestExecutable > \$TestLog 2>&1/u);
  });

  it('offers a compile/test-only Windows qualification path that cannot publish artifacts', () => {
    expect(sdk).toContain('[switch]$CompileAndTestOnly');
    expect(sdk).toMatch(/input_injector_unittests\s*=\s*@\([\s\S]*?'display_capture\.cc'[\s\S]*?'windows_platform_adapters\.cc'/u);
    expect(sdk).toMatch(/windows_platform_adapters_unittests\s*=\s*@\([\s\S]*?'display_capture\.cc'[\s\S]*?'windows_platform_adapters\.cc'/u);
    const qualification = sdk.indexOf('if ($CompileAndTestOnly) {');
    const publication = sdk.indexOf(
      "New-Item -ItemType Directory -Force -Path $ArtifactRoot",
    );
    expect(qualification).toBeGreaterThan(-1);
    expect(publication).toBeGreaterThan(qualification);
    expect(sdk.slice(qualification, publication)).toContain('return');
    expect(sdk.slice(qualification, publication))
      .toContain('compile-and-test-only worker=$Worker');
  });
});

/**
 * The indicator is an always-on-top window the local user cannot close, shown
 * for the whole session. Two properties have to hold at the source level
 * because there is no Windows host in CI to observe them at runtime.
 */
describe('windows remote-desktop indicator branding', () => {
  const indicator = read('local_indicator.cc');
  const indicatorHeader = read('local_indicator.h');
  const gn = read('BUILD.gn');
  const sdk = read('build-worker-from-sdk.ps1');

  it('derives the compiled logo from the one canonical web asset', async () => {
    // Fails if either the canonical PNG or the generated header moves without
    // the other, which is what keeps this from becoming a second logo.
    expect(CANONICAL_LOGO.endsWith('imcodes-brand-logo.png')).toBe(true);
    expect(GENERATED_HEADER.endsWith('brand_logo_generated.h')).toBe(true);
    expect(readSource(GENERATED_HEADER)).toBe(await renderHeader());
  });

  it('compiles a bitmap for every DPI bucket the indicator selects from', () => {
    const generated = read('brand_logo_generated.h');
    for (const size of LOGO_SIZES) {
      expect(generated, `kLogoBgra${size} is compiled in`).toContain(`kLogoBgra${size}[]`);
      expect(generated, `${size} is in the lookup table`).toContain(`{${size}, kLogoBgra${size}}`);
    }
    // 20 logical px at 300% needs 60; anything smaller would upscale.
    expect(Math.max(...LOGO_SIZES)).toBeGreaterThanOrEqual(60);
  });

  it('shows the product name in text, not only as a mark', () => {
    // A logo alone is unreadable to a screen magnifier user and disappears
    // entirely when the bitmap cannot be composited.
    const commonI18n = readCommon('local_indicator_i18n.h');
    expect(commonI18n).toContain('kAiDeskProductName');
    expect(commonI18n).toContain('FormatLocalIndicatorHeading(');
    expect(indicator).toContain('local_indicator_i18n.h');
    expect(indicator).toContain('FormatLocalIndicatorHeading(');
    expect(indicator).toContain('FormatLocalIndicatorDetail(');
    expect(indicator).toContain('FormatLocalIndicatorStopLabel(');
  });

  it('keeps a text-only fallback when the bitmap cannot be composited', () => {
    // DrawBrandLogo returns false on DIB/AlphaBlend failure; both call sites
    // must branch on it so a failed image never costs the disclosure itself.
    expect(indicator).toContain('if (!DrawBrandLogo(');
    expect(indicator).toContain('const bool logo_drawn = DrawBrandLogo(');
    expect(indicator).toContain('if (!logo_drawn)');
  });

  it('scales its own geometry, not only its fonts', () => {
    // Fonts scaled with GetDpiForWindow while the window stayed 368x148, so
    // at 200% the layout overflowed. Every literal now goes through Scaled().
    expect(indicator).toContain('int Scaled(UINT dpi, int logical)');
    expect(indicator).toContain('CollapseRect(const RECT& client, UINT dpi)');
    expect(indicator).toContain('StopRect(const RECT& client, UINT dpi)');
    expect(indicator).not.toMatch(/RECT\s+detail_rect\{18,/);
  });

  it('honours high contrast instead of forcing the brand palette', () => {
    expect(indicator).toContain('SPI_GETHIGHCONTRAST');
    expect(indicator).toContain('HCF_HIGHCONTRASTON');
    expect(indicator).toContain('GetSysColor(');
  });

  it('renders no requester-supplied text', () => {
    // The public surface is the enforcement point: counts in, no strings.
    expect(indicatorHeader).toContain('void Update(int viewers, int controllers);');
    expect(indicatorHeader).not.toMatch(/void Update\([^)]*(wchar_t|std::wstring|std::u16string|char)/);
    // Every DrawTextW argument is either a literal or built from the two
    // atomic counters; a std::wstring built from anything else is a red flag.
    for (const [, argument] of indicator.matchAll(/DrawTextW\(dc,\s*([^,]+),/g)) {
      expect(
        /^(L"|heading\.c_str\(\)|detail\.c_str\(\)|stop_label\.c_str\(\)|value\.c_str\(\))/.test(argument.trim()),
        `DrawTextW renders a constant or a counter-derived string, got: ${argument.trim()}`,
      ).toBe(true);
    }
  });

  it('links the blend import the mark needs', () => {
    // AlphaBlend lives in msimg32; the SDK build already had it, the pinned
    // libwebrtc build did not, and the failure is a link error only on CI.
    expect(gn).toContain('"msimg32.lib"');
    expect(sdk).toContain("'msimg32.lib'");
  });
});

/**
 * The consent prompt is the local human's Allow/Deny gate. It cannot be
 * exercised on a non-Windows host, so the properties that make it safe are
 * asserted at the source level instead of left to a Windows-only review.
 */
describe('windows remote-desktop consent prompt', () => {
  const prompt = read('consent_prompt.cc');
  const promptHeader = read('consent_prompt.h');
  const indicator = read('local_indicator.cc');

  it('is a separate window from the Stop indicator', () => {
    // Folding consent into the indicator would either hide Stop behind the
    // question or make one window mean two things. Stop must stay clickable
    // exactly when a prompt is up.
    expect(prompt).toContain('kWindowClass[] = L"IMCodesRemoteDesktopConsent"');
    expect(indicator).toContain('kWindowClass[] = L"IMCodesRemoteDesktopIndicator"');
  });

  it('refuses to prompt on a protected or non-interactive desktop', () => {
    // A prompt "shown" while Winlogon is in front is invisible, and an
    // invisible prompt that later times out looks like nothing happened.
    expect(prompt).toContain('OpenInputDesktop(');
    expect(prompt).toContain('UOI_NAME');
    expect(prompt).toContain('Outcome::kUnavailable');
    expect(prompt).toMatch(/if \(!InteractiveDesktopAvailable\(\)\) return Outcome::kUnavailable;/);
  });

  it('treats silence and dismissal as refusal, never as consent', () => {
    expect(prompt).toContain('Finish(Outcome::kTimedOut)');
    // Escape and the close box deny rather than dismiss.
    expect(prompt).toMatch(/VK_ESCAPE\) Finish\(Outcome::kDenied\)/);
    expect(prompt).toMatch(/case WM_CLOSE:\s*\n\s*Finish\(Outcome::kDenied\)/);
    expect(prompt).toContain('No answer denies the request.');
  });

  it('lets the first terminal state win', () => {
    // A late click must not overwrite a timeout already reported upstream.
    expect(prompt).toContain('if (finished_.exchange(true)) return;');
  });

  it('states the mode in words rather than only a verb', () => {
    expect(prompt).toContain('Allow remote CONTROL of this computer?');
    expect(prompt).toContain("Allow someone to VIEW this computer's screen?");
  });

  it('renders the requester label as inert, bounded text', () => {
    // The label is the only attacker-influenced string on this surface.
    expect(prompt).toContain('L"Requested by: " + requester_label_');
    const labelDraw = prompt.slice(prompt.indexOf('who.c_str()'));
    expect(labelDraw.slice(0, 200)).toContain('DT_NOPREFIX');
    expect(labelDraw.slice(0, 200)).toContain('DT_END_ELLIPSIS');
    // No path may build chrome out of it.
    expect(promptHeader).toContain('untrusted');
  });

  it('carries the brand mark with a text-only fallback', () => {
    expect(prompt).toContain('kProductName[] = L"IM.codes"');
    expect(prompt).toContain('if (!DrawBrandLogo(');
  });

  it('scales its geometry and honours high contrast', () => {
    expect(prompt).toContain('int Scaled(UINT dpi, int logical)');
    expect(prompt).toContain('SPI_GETHIGHCONTRAST');
    expect(prompt).toContain('GetSysColor(');
  });
});

/**
 * The consent IPC literals exist three times -- the Node adapter, the native
 * header, and (for the outward-facing contract) shared/. C++ cannot import the
 * TS module, so duplication is unavoidable; silent drift is not. A mismatch
 * here means the worker and the daemon would disagree about what a frame is
 * called, and the daemon would wait for an answer that can never arrive.
 */
describe('consent IPC literals agree across the language boundary', () => {
  const nativeHeader = read('consent_ipc.h');

  it.each(Object.entries(WORKER_CONSENT_FRAME))('frame %s matches the native header', (_key, literal) => {
    expect(nativeHeader).toContain(`"${literal}"`);
  });

  it.each(Object.entries(WORKER_CONSENT_OUTCOME))('outcome %s matches the native header', (_key, literal) => {
    expect(nativeHeader).toContain(`"${literal}"`);
  });

  it('keeps consent frames out of the authenticated session union', () => {
    // Routing consent through Signal would mean forging a session or
    // weakening the check that protects real ones.
    const signal = readCommon('signaling_types.h');
    expect(signal).toContain('enum class Kind { kPrepare, kOffer, kIce, kLease, kMode, kStop }');
    for (const literal of Object.values(WORKER_CONSENT_FRAME)) {
      expect(signal).not.toContain(literal);
    }
  });

  it('refuses an unbounded or absent prompt deadline', () => {
    const parser = read('consent_ipc.cc');
    expect(nativeHeader).toContain('kMaxDeadlineMs');
    expect(parser).toContain('deadline <= 0');
    expect(parser).toContain('consent_ipc::kMaxDeadlineMs');
  });

  it('rejects an oversized requester label instead of truncating it', () => {
    // A silently shortened label is still drawn as the whole truth about who
    // is asking.
    const parser = read('consent_ipc.cc');
    expect(parser).toContain('kMaxRequesterLabelBytes');
    expect(parser).toMatch(/requester_label\.size\(\) > kMaxRequesterLabelBytes/);
  });

  it('never maps an unrecognised outcome onto a decision', () => {
    const parser = read('consent_ipc.cc');
    const tail = parser.slice(parser.indexOf('const char* ConsentOutcomeLiteral'));
    expect(tail).toContain('return consent_ipc::kOutcomeCancelled;');
    expect(tail.trimEnd().endsWith('}  // namespace imcodes::rd')).toBe(true);
  });

  it('routes consent frames through the native main loop and serializes pipe writes', () => {
    const main = read('worker_main.cc');
    expect(main).toContain('ConsentDispatcher consent(&writer);');
    // Intent, not an exact string: consent must be offered the frame before
    // the session runtime, and additional dispatchers may sit between them.
    // Pinning the literal chain made adding one a test failure rather than a
    // review question.
    const consentAt = main.indexOf('consent.Handle(root)');
    const privacyAt = main.indexOf('privacy.Handle(root)', consentAt);
    const runtimeAt = main.indexOf('runtime.Handle(root)', privacyAt);
    expect(consentAt).toBeGreaterThan(-1);
    expect(consentAt).toBeLessThan(privacyAt);
    expect(privacyAt).toBeLessThan(runtimeAt);
    expect(main).toContain('consent.Shutdown();');
    expect(main).toMatch(/bool Emit\([^)]*\) \{\s*std::lock_guard<std::mutex> lock\(mutex_\);/);
  });

  it('does not lose a dismiss that arrives before the prompt thread starts', () => {
    const main = read('worker_main.cc');
    const promptHeader = read('consent_prompt.h');
    const prompt = read('consent_prompt.cc');
    expect(main).toContain('prompt_.cancellation_generation()');
    expect(promptHeader).toContain('cancellation_generation_');
    expect(prompt).toContain('cancellation_generation_.fetch_add(1)');
    expect(prompt).toContain('cancellation_generation_.load() != cancellation_generation');
  });

  it('treats an unreadable Windows lock state as protected', () => {
    const main = read('worker_main.cc');
    expect(main).toContain('std::optional<bool> CurrentSessionLockedState()');
    expect(main).toContain('return CurrentSessionLockedState().value_or(true);');
  });
});

/**
 * The management-privacy shield. The owner is typing a password into a shell
 * on this machine while remote viewers watch it, so these are the properties
 * that decide whether the password reaches them.
 */
describe('windows remote-desktop privacy shield', () => {
  const capture = read('display_capture.cc');
  const captureHeader = read('display_capture.h');

  it('gates at the single broadcast chokepoint, not per capture path', () => {
    // DXGI, the GDI fallback and any future source all funnel through
    // BroadcastFrame(); gating per path means a new path can forget to.
    const broadcast = capture.slice(capture.indexOf('void DxgiDesktopSource::BroadcastFrame'));
    const body = broadcast.slice(0, broadcast.indexOf('\n}'));
    expect(body).toContain('privacy_shielded_.load()');
    expect(body).toContain('PrivacyFrame(');
    // The real buffer must not reach the broadcaster while shielded.
    expect(body).toContain('.set_video_frame_buffer(outgoing)');
    expect(body).not.toContain('.set_video_frame_buffer(buffer)');
  });

  it('drops the frame rather than falling back to real pixels', () => {
    // No picture is an acceptable outcome; the owner's password is not.
    const broadcast = capture.slice(capture.indexOf('void DxgiDesktopSource::BroadcastFrame'));
    expect(broadcast.slice(0, 900)).toContain('if (!outgoing) return;');
  });

  it('generates the opaque frame locally, with no captured or requester input', () => {
    const privacy = capture.slice(capture.indexOf('DxgiDesktopSource::PrivacyFrame'));
    const body = privacy.slice(0, privacy.indexOf('\n}'));
    // Constants only: no memcpy from a captured surface, no caller string.
    expect(body).not.toMatch(/cursor_bits_|mapped\.pData|staging_/);
    expect(body).toContain('I420Buffer::Create');
  });

  it('advances the generation on shielded frames too', () => {
    // END proves freshness with a generation strictly newer than the one the
    // shield went up at; a counter that stalled while shielded could never
    // satisfy it, and one that only counted real frames would let a cached
    // pre-end frame pass.
    expect(capture).toContain('shield_generation_.fetch_add(1);');
    expect(captureHeader).toContain('uint64_t shield_generation() const');
  });

  it('exposes engage/release as explicit operations', () => {
    expect(captureHeader).toContain('void EngagePrivacyShield();');
    expect(captureHeader).toContain('void ReleasePrivacyShield();');
  });
});

describe('privacy IPC literals agree across the language boundary', () => {
  it('keeps privacy frames out of the authenticated session union', () => {
    const signal = readCommon('json_protocol.h');
    for (const literal of Object.values(WORKER_PRIVACY_FRAME)) {
      expect(signal).not.toContain(literal);
    }
  });
});

/**
 * The native side of the privacy barrier. None of this can be executed on a
 * non-Windows host, so the ordering properties that decide whether the owner's
 * password reaches a viewer are asserted at the source level.
 */
describe('windows remote-desktop privacy dispatcher', () => {
  const worker = read('worker_main.cc');
  const protocolHeader = readCommon('signaling_types.h');
  const protocol = readCommon('json_protocol.cc');
  const peerSession = read('peer_session.cc');
  const ipcHeader = read('privacy_ipc.h');
  const ipc = read('privacy_ipc.cc');

  it('keeps the native PREPARE mode fence compatible with shared viewers and worker replacement', () => {
    const guard = worker.slice(worker.indexOf('const bool valid_initial_mode'));
    expect(guard).toContain('signal.authority.mode == kViewMode');
    expect(guard).toContain('signal.authority.input_epoch == 0');
    expect(guard).toContain('signal.authority.mode == kControlMode');
    expect(guard).toContain('signal.authority.input_epoch > 0');
  });

  it('reports a failed peer as reconnecting instead of terminal before ICE recovery', () => {
    const callback = peerSession.slice(peerSession.indexOf('void PeerSession::OnConnectionChange('));
    const body = callback.slice(0, callback.indexOf('\nvoid PeerSession::OnIceSelectedCandidatePairChanged('));
    expect(body).toContain('PeerConnectionState::kFailed) {');
    expect(body).toContain('SendStatus("connecting", false);');
    expect(body).not.toContain('SendStatus("failed"');
  });

  it('keeps the concurrent ConsentDispatcher and adds privacy beside it', () => {
    expect(worker).toContain('class ConsentDispatcher');
    expect(worker).toContain('class PrivacyDispatcher');
    expect(worker).toContain('bool handled = consent.Handle(root) || privacy.Handle(root);');
    expect(worker).toContain('if (!handled && runtime.Handle(root))');
    expect(worker).toContain('privacy.Shutdown();');
  });

  it('frame literals match the Node adapter', () => {
    for (const literal of Object.values(WORKER_PRIVACY_FRAME)) {
      expect(ipcHeader, `${literal} exists natively`).toContain(`"${literal}"`);
    }
  });

  it('releases held input BEFORE engaging the shield, and reports the real result', () => {
    // A viewer whose key is still down would keep typing into a secret
    // surface it can no longer see. The order is enforced inside
    // EngagePrivacyShield, not left to its caller.
    const engage = worker.slice(worker.indexOf('PrivacyShieldResult EngagePrivacyShield('));
    const body = engage.slice(0, engage.indexOf('\n  }'));
    const releaseAt = body.indexOf('ReleaseAllInputOnSignaling()');
    const shieldAt = body.indexOf('source.source->EngagePrivacyShield()');
    expect(releaseAt).toBeGreaterThan(-1);
    expect(shieldAt).toBeGreaterThan(-1);
    expect(releaseAt).toBeLessThan(shieldAt);
    // The flag must be the real return value, never a constant.
    expect(body).toContain('result.input_released = ReleaseAllInputOnSignaling();');
    const release = worker.slice(worker.indexOf('bool ReleaseAllInputOnSignaling()'));
    const releaseBody = release.slice(0, release.indexOf('\n  }'));
    expect(releaseBody).toContain('->ReleaseInputForPlatformTransition();');
    expect(releaseBody).toContain('return ReleaseAllSupportedInput();');
  });

  it('does not acknowledge when input could not be released', () => {
    const reconcile = worker.slice(worker.indexOf('void ReconcileLocked(bool force)'));
    const body = reconcile.slice(0, reconcile.indexOf('\n  }'));
    expect(body).toContain('!result.epoch_accepted || !result.input_released ||');
    expect(body).toContain('!result.route_generations_complete');
    // The ack must come after that guard.
    expect(body.indexOf('!result.input_released'))
      .toBeLessThan(body.indexOf('PrivacyShieldedEnvelope('));
  });

  it('uses a distinct privacy-only pre-PREPARE lifecycle and exact expected route snapshot', () => {
    expect(worker).toContain('key == L"--privacy-only"');
    expect(worker).toContain('bool privacy_only = false;');
    expect(worker).toContain('(consent_only && privacy_only)');
    expect(ipcHeader).toContain('std::vector<PrivacyRouteGeneration> expected_routes;');
    expect(ipc).toContain('RouteListField(root, "routes", &frame.expected_routes)');
    expect(worker).toContain('expected_routes_ = frame.expected_routes;');
    expect(worker).toContain('frame.revision > active_revision_');
    expect(worker).toContain('if (!SameRoutes(routes, expected_routes_)) return;');
    expect(ipc).toContain('root[key].size() == 0');
    expect(ipc).toContain('(!is_shield && members.size() != 3)');
    expect(worker).toContain('runtime.Maintenance();\n        privacy.Reconcile();');

    const requirements = [
      'key == L"--privacy-only"',
      'expected_routes_ = frame.expected_routes;',
      'frame.revision > active_revision_',
      'if (!SameRoutes(routes, expected_routes_)) return;',
      'root[key].size() == 0',
      'if (privacy_active_.load()) source->EngagePrivacyShield();',
      'runtime.Maintenance();\n        privacy.Reconcile();',
    ] as const;
    const sources = [worker, worker, worker, worker, ipc, worker, worker];
    const satisfies = (values: readonly string[]) => requirements.every(
      (needle, index) => values[index]!.includes(needle),
    );
    expect(satisfies(sources)).toBe(true);
    for (let index = 0; index < requirements.length; index += 1) {
      const mutated = [...sources];
      mutated[index] = mutated[index]!.replace(requirements[index]!, '');
      expect(satisfies(mutated),
        `pre-PREPARE privacy guard ${requirements[index]} is non-vacuous`).toBe(false);
    }
  });

  it('uses an independent route generation and never daemon generation for privacy ACK', () => {
    expect(protocolHeader).toContain('std::optional<std::int64_t> route_generation;');
    expect(protocol).toContain('root.isMember("routeGeneration")');
    expect(protocol).toContain('{"routeGeneration", "reconnectAttempt", "relayBitrateCapBps"}');
    expect(protocol).toContain('{"routeGeneration"})');
    expect(peerSession).toContain('renewal.route_generation != authority_.route_generation');
    expect(worker).toContain('route.route_generation = *session->authority().route_generation;');
    expect(worker).not.toContain('route.route_generation = session->authority().daemon_generation;');
  });

  it('blocks remote clipboard reads for the entire privacy epoch', () => {
    const sequenceGate = '!privacy_active_.load() &&\n                           ClipboardAllowedOnDesktop(indicator_->BoundDesktop())\n                       ? indicator_->ClipboardSequence()';
    const readGate = '!privacy_active_.load() &&\n                           ClipboardAllowedOnDesktop(indicator_->BoundDesktop())\n                       ? indicator_->ReadClipboardText(previous_sequence)';
    expect(worker).toContain(sequenceGate);
    expect(worker).toContain(readGate);

    const satisfies = (source: string) => source.includes(sequenceGate)
      && source.includes(readGate);
    expect(satisfies(worker)).toBe(true);
    expect(satisfies(worker.replace(sequenceGate, 'indicator_->ClipboardSequence()'))).toBe(false);
    expect(satisfies(worker.replace(readGate, 'indicator_->ReadClipboardText(previous_sequence)'))).toBe(false);
  });

  it('keeps legacy authenticated access parseable but excludes it from privacy ACK', () => {
    expect(protocolHeader).toContain('Missing remains parseable for legacy v2');
    expect(worker).toContain('if (!session->authority().route_generation)');
    expect(worker).toContain('result.route_generations_complete = false;');
    expect(worker).toContain('!result.epoch_accepted || !result.input_released ||');
    expect(worker).toContain('!result.route_generations_complete');

    const requirements = [
      'std::optional<std::int64_t> route_generation;',
      'renewal.route_generation != authority_.route_generation',
      'result.route_generations_complete = false;',
      '!result.epoch_accepted || !result.input_released ||',
    ] as const;
    const originals = [protocolHeader, peerSession, worker, worker];
    const satisfies = (values: readonly string[]) => requirements.every((needle, index) => (
      values[index]!.includes(needle)
    ));
    expect(satisfies(originals)).toBe(true);
    for (let index = 0; index < requirements.length; index += 1) {
      const mutated = [...originals];
      mutated[index] = mutated[index]!.replace(requirements[index]!, '');
      expect(satisfies(mutated), `route-generation guard ${index} is non-vacuous`).toBe(false);
    }
  });

  it('collects the route set after the switch, not before', () => {
    const engage = worker.slice(worker.indexOf('PrivacyShieldResult EngagePrivacyShield('));
    const body = engage.slice(0, engage.indexOf('\n  }'));
    expect(body.indexOf('source.source->EngagePrivacyShield()'))
      .toBeLessThan(body.indexOf('result.routes.push_back'));
  });

  it('proves a strictly newer frame generation before reporting release', () => {
    // A cached pre-release frame must not satisfy it; the counter only
    // advances when BroadcastFrame actually runs again.
    const release = worker.slice(worker.indexOf('bool Release(const PrivacyFrame& frame)'));
    const body = release.slice(0, release.indexOf('\n  }'));
    expect(body).toContain('if (fresh > deadline_generation) break;');
    expect(body.indexOf('runtime_->ReleasePrivacyShield(frame.epoch_id, active_revision_)'))
      .toBeLessThan(body.indexOf('PrivacyReleasedEnvelope('));
    expect(body).toContain('runtime_->CompletePrivacyRelease(frame.epoch_id, active_revision_)');
  });

  it('re-engages and stays silent when freshness cannot be proven', () => {
    const release = worker.slice(worker.indexOf('bool Release(const PrivacyFrame& frame)'));
    const body = release.slice(0, release.indexOf('\n  }'));
    expect(body).toContain('kFreshFrameTimeoutMs');
    expect(body).toContain('runtime_->EngagePrivacyShield(frame.epoch_id, active_revision_);');
    expect(ipcHeader).toContain('kFreshFrameTimeoutMs');
  });

  it('ignores an unknown, stale or wrong epoch without touching the shield', () => {
    const release = worker.slice(worker.indexOf('bool Release(const PrivacyFrame& frame)'));
    const body = release.slice(0, release.indexOf('\n  }'));
    expect(body).toContain('if (!active_ || active_epoch_ != frame.epoch_id) return true;');
    expect(body).toContain('frame.revision != active_revision_');
  });

  it('keeps the shield up when the pipe dies', () => {
    // Shutdown forgets the epoch but never calls ReleasePrivacyShield.
    const shutdown = worker.slice(worker.indexOf('  void Shutdown() {\n    std::lock_guard<std::mutex> lock(mutex_);\n    active_ = false;'));
    expect(shutdown.slice(0, 200)).not.toContain('ReleasePrivacyShield');
  });

  it('keeps native privacy state across PREPARE and shields a new source before Start', () => {
    expect(worker).toContain('std::atomic<bool> privacy_active_{false};');
    expect(worker).toContain('std::string privacy_epoch_;');
    expect(worker).toContain('int64_t privacy_revision_ = 0;');
    const acquire = worker.slice(worker.indexOf('DxgiDesktopSource> AcquireSource('));
    const acquireBody = acquire.slice(0, acquire.indexOf('\n  }'));
    expect(acquireBody).toContain('if (privacy_active_.load()) source->EngagePrivacyShield();');
    expect(acquireBody.indexOf('source->EngagePrivacyShield()'))
      .toBeLessThan(acquireBody.indexOf('source->Start()'));
    expect(worker).toContain('if (privacy_active_.load() || !g_input_desktop_ready.load())');

    const requirements = [
      'std::atomic<bool> privacy_active_{false};',
      'if (privacy_active_.load()) source->EngagePrivacyShield();',
      'if (privacy_active_.load() || !g_input_desktop_ready.load())',
      'CompletePrivacyRelease(frame.epoch_id, active_revision_)',
    ] as const;
    expect(requirements.every((needle) => worker.includes(needle))).toBe(true);
    for (const needle of requirements) {
      const mutated = worker.replace(needle, '');
      expect(requirements.every((candidate) => mutated.includes(candidate)),
        `privacy lifecycle guard ${needle} is non-vacuous`).toBe(false);
    }
  });

  it('always emits the routes array so an absent set cannot read as empty', () => {
    expect(ipc).toContain('root["routes"] = list;');
  });

  it('rejects a malformed epoch id rather than normalising it', () => {
    expect(ipc).toContain('if (!IsSafeId(frame.epoch_id)) return std::nullopt;');
  });
});

/**
 * The privacy frame is the only thing remote viewers see while the owner types
 * a password. It must be recognisably IM.codes -- a viewer has to be able to
 * tell "deliberately shielded" from "the feed broke" -- while carrying nothing
 * that could leak the screen it is covering.
 */
describe('windows remote-desktop privacy frame branding', () => {
  const capture = read('display_capture.cc');
  // The whole privacy helper block: the field constants, the bitmap picker
  // and the compositor are one unit, and a guard that only saw the compositor
  // would miss where the pixels actually come from.
  const privacy = capture.slice(capture.indexOf('constexpr int kBrandFieldR'));
  const composite = privacy.slice(0, privacy.indexOf('\n}  // namespace'));
  const frame = capture.slice(capture.indexOf('DxgiDesktopSource::PrivacyFrame'));
  const frameBody = frame.slice(0, frame.indexOf('\n}\n'));

  it('draws the canonical compiled logo, not a second editable asset', () => {
    // Same generated product the indicator and consent prompt use.
    expect(capture).toContain('third_party/imcodes_remote_desktop/brand_logo_generated.h');
    expect(composite).toContain('brand::kLogoBitmaps');
    expect(frameBody).toContain('CompositeBrandMark(');
  });

  it('uses no captured, requester or external bytes', () => {
    // The mark must not become a channel for the thing the epoch hides.
    expect(composite).not.toMatch(/cursor_bits_|mapped\.pData|staging_|GetDC|ReadFile|HttpSend/);
    // Its only inputs are the generated array and the field constants.
    expect(composite).toContain('bitmap->premultiplied_bgra');
    expect(composite).toContain('kBrandFieldR');
  });

  it('fails closed on odd dimensions rather than writing a half chroma block', () => {
    expect(composite).toContain('if ((width % 2) != 0 || (height % 2) != 0) return false;');
  });

  it('never assumes stride equals width', () => {
    // A stride narrower than the region would write into the next row.
    expect(composite).toContain('buffer->StrideY()');
    expect(composite).toContain('if (stride_y < width');
  });

  it('bounds-checks the destination rectangle and the source index', () => {
    expect(composite).toMatch(/left \+ edge > width \|\| top \+ edge > height/);
    expect(composite).toContain('sx >= size || sy >= size) return false;');
  });

  it('keeps the opaque field when the mark cannot be drawn', () => {
    // The flat fill happens BEFORE compositing, and a failed composite is not
    // propagated: PrivacyFrame still returns the shielded buffer.
    expect(frameBody.indexOf('SetBlack')).toBeLessThan(frameBody.indexOf('CompositeBrandMark('));
    expect(frameBody).not.toMatch(/CompositeBrandMark\([^)]*\)[^;]*\?|if \(!CompositeBrandMark/);
    expect(frameBody).toContain('return privacy_buffer_;');
  });

  it('derives the flat field and the mark from one set of constants', () => {
    // Two hand-tuned YUV triples would drift; the field is computed from RGB.
    expect(frameBody).toContain('RgbToY(kBrandFieldR, kBrandFieldG, kBrandFieldB)');
    expect(frameBody).not.toMatch(/MutableDataY\(\),\s*26,/);
  });

  it('replicates by an integer factor instead of resampling', () => {
    // A resampler would make the shielded frame host-dependent and add a
    // filtering path that could misread the source buffer.
    expect(composite).toContain('const int edge = bitmap->size * scale;');
    expect(composite).toMatch(/\(x \+ dx\) \/ scale/);
  });
});
