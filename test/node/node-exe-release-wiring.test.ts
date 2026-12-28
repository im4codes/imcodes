import { createHash } from 'node:crypto';
import { execFile as execFileCb, execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { parse as parseYaml } from 'yaml';
import { describe, expect, it } from 'vitest';
const execFile = promisify(execFileCb);
// @ts-expect-error ESM script module
import { computeAndroidInputsHash } from '../../scripts/android-inputs-hash.mjs';
// @ts-expect-error ESM script module
import {
  buildPackageTarArgs,
  isGnuTar,
  packageControlledNodeImageBundle,
  restoreControlledNodeImageBundle,
  verifyRestoredControlledNodeBundle,
} from '../../scripts/controlled-node-image-bundle.mjs';
// @ts-expect-error ESM script module
import { computeControlledNodeInputsHash } from '../../scripts/controlled-node-inputs-hash.mjs';
// @ts-expect-error ESM script module
import { generateControlledNodeReleaseManifest } from '../../scripts/generate-controlled-node-manifest.mjs';
// @ts-expect-error ESM script module
import {
  publishControlledNodeR2,
  R2_MUTABLE_CACHE_CONTROL,
} from '../../scripts/publish-controlled-node-r2.mjs';

describe('controlled-node executable release wiring', () => {
  it('packs the versioned, already-tested npm release before publishing without duplicate lifecycle tests', () => {
    const workflow = readFileSync('.github/workflows/ci.yml', 'utf8');
    const setVersion = workflow.indexOf('npm version ${{ needs.release_version.outputs.app_version }} --no-git-tag-version');
    const build = workflow.indexOf('run: npm run build', setVersion);
    const pack = workflow.indexOf('npm pack --pack-destination "$RUNNER_TEMP"');
    const publish = workflow.indexOf('npm publish "$PACKAGE_TARBALL" "${PUBLISH_ARGS[@]}" --provenance --ignore-scripts');
    expect([setVersion, build, pack, publish].every((position) => position >= 0)).toBe(true);
    expect(setVersion).toBeLessThan(build);
    expect(build).toBeLessThan(pack);
    expect(pack).toBeLessThan(publish);
  });

  it('gates the production image on all three native artifacts including macOS Universal 2', () => {
    const workflow = readFileSync('.github/workflows/ci.yml', 'utf8');

    expect(workflow).toContain('controlled-node-executables:');
    expect(workflow).toContain('controlled-node-${{ matrix.key }}');
    expect(workflow).toContain('pattern: controlled-node-*');
    expect(workflow).toContain('node scripts/node-exe-artifacts.mjs verify-set server/controlled-node-artifacts');
    expect(workflow).toContain('imcodes-node-linux imcodes-node-macos imcodes-node.exe');
    expect(workflow).toContain('dist-node-exe/${{ matrix.artifact }}.manifest.json');
    expect(workflow).toContain('dist-node-exe/computer-use-helper/**');
    expect(workflow).toContain('uses: ./.github/actions/setup-azure-artifact-signing');
    expect(workflow).toContain('uses: ./.github/actions/cleanup-azure-artifact-signing');
    expect(workflow).toContain('AZURE_ARTIFACT_SIGNING_ACCOUNT');
    expect(workflow).toContain('AZURE_ARTIFACT_SIGNING_ENDPOINT');
    expect(workflow).toContain('AZURE_ARTIFACT_SIGNING_PROFILE');
    expect(workflow).toContain('-SigningMode azure -ExpectedSignerIdentity');
    expect(workflow).toContain('dist-node-exe/remote-desktop-worker/**');
    expect(workflow).toContain('remote-desktop-worker-artifacts.mjs verify');
    expect(workflow).toContain('npx tsx scripts/qualify-windows-self-upgrade.ts');
    expect(workflow).toContain('"runner":"windows-2022"');
    expect(workflow).toContain('node scripts/resolve-libwebrtc-sdk-release.mjs');
    expect(workflow).toContain('resolve-libwebrtc-sdk-release.mjs --wait-seconds 15000');
    expect(workflow).toContain('steps.libwebrtc_sdk_cache.outputs.cache-hit');
    expect(workflow).toContain('steps.libwebrtc_sdk.outputs.sha256');
    expect(workflow).toContain('Verify cached fixed libwebrtc foundation SDK');
    expect(workflow).toContain('gh release download');
    expect(workflow).toContain('node scripts/install-libwebrtc-sdk.mjs');
    expect(workflow).toContain('build-worker-from-sdk.ps1');
    expect(workflow).toContain('RunNativeTests = $true');
    expect(workflow).not.toContain('imcodes-webrtc-checkout-windows-x64-');
    expect(workflow).not.toContain('imcodes-webrtc-build-${{ steps.windows_native_cache.outputs.identity }}');
    const workerBuild = readFileSync('native/windows-remote-desktop/build-worker.ps1', 'utf8');
    const displayBuild = readFileSync('native/windows-virtual-display/build-virtual-display.ps1', 'utf8');
    const driverKitResolver = readFileSync('scripts/resolve-windows-driver-kit.ps1', 'utf8');
    const cacheIdentityResolver = readFileSync('scripts/resolve-windows-native-cache-identity.ps1', 'utf8');
    expect(workerBuild).toContain('tools_webrtc\\libs\\generate_licenses.py');
    expect(workerBuild).toContain('THIRD_PARTY_NOTICES.webrtc.md');
    expect(workerBuild).toContain('Remove-Item -Force -LiteralPath $ThirdPartyNotices');
    expect(workerBuild).toContain("Join-Path $DepotTools 'bootstrap\\win_tools.bat'");
    expect(workerBuild).toContain("Join-Path $DepotTools 'git.bat'");
    expect(workerBuild).toContain('Start-Process -FilePath $env:ComSpec');
    expect(workerBuild).toContain('-RedirectStandardError $BootstrapStderr');
    expect(workerBuild).toContain('$PostBootstrapDepotToolsRevision -ne $DepotToolsRevision');
    expect(workerBuild).toContain('$BootstrapExitCode -ne 0');
    expect(workerBuild).toContain("$env:GIT_CONFIG_COUNT = '4'");
    expect(workerBuild).toContain("url.https://chromium.googlesource.com/external/github.com/llvm/llvm-project/.insteadOf");
    expect(workerBuild).toContain("$env:GIT_CONFIG_VALUE_0 = 'https://chromium.googlesource.com/external/github.com/llvm/llvm-project/'");
    expect(workerBuild).toContain("$env:GIT_CONFIG_KEY_1 = 'url.https://github.com/.insteadOf'");
    expect(workerBuild.indexOf('& $WinToolsBootstrap.FullName'))
      .toBeLessThan(workerBuild.indexOf('$env:DEPOT_TOOLS_UPDATE'));
    expect(workerBuild).toContain("Where-Object { $_.Name -match '^\\d+\\.\\d+\\.\\d+\\.\\d+$' }");
    expect(workerBuild.indexOf("scripts\\resolve-windows-driver-kit.ps1"))
      .toBeLessThan(workerBuild.indexOf('gclient sync'));
    expect(workerBuild).toContain('DriverKitBin = $WindowsDriverKitBin');
    expect(workerBuild).toContain("Join-Path $CheckoutRoot 'imcodes_remote_desktop.restored-build-cache'");
    expect(workerBuild.indexOf('Move-Item -LiteralPath $BuildDirectory -Destination $RestoredBuildCache'))
      .toBeLessThan(workerBuild.indexOf('git clone --filter=blob:none --no-checkout https://webrtc.googlesource.com/src.git'));
    expect(workerBuild.indexOf('Move-Item -LiteralPath $RestoredBuildCache -Destination $BuildDirectory'))
      .toBeGreaterThan(workerBuild.indexOf('gclient sync -D'));
    expect(workerBuild).toContain('[System.IO.File]::SetLastWriteTimeUtc($_.FullName, $RestoredAt)');
    expect(workerBuild).toContain('if ($_.Exception.InnerException -isnot [System.IO.FileNotFoundException]) { throw }');
    expect(workerBuild).toContain(
      '$ArtifactRoot = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($ArtifactRoot)',
    );
    expect(workerBuild.indexOf('GetUnresolvedProviderPathFromPSPath($ArtifactRoot)'))
      .toBeLessThan(workerBuild.indexOf('Push-Location $WebRtcRoot'));
    expect(displayBuild).toContain("scripts\\resolve-windows-driver-kit.ps1");
    expect(driverKitResolver).toContain("Join-Path $_.FullName 'x86\\inf2cat.exe'");
    expect(driverKitResolver).toContain("Join-Path $_.FullName 'x64\\signtool.exe'");
    expect(cacheIdentityResolver).toContain('$env:ImageVersion');
    expect(cacheIdentityResolver).toContain('resolve-windows-driver-kit.ps1');
    expect(displayBuild).toContain("'THIRD_PARTY_NOTICES.webrtc.md'");
    const signDll = displayBuild.indexOf('$Arguments += $DllPath');
    const buildCatalog = displayBuild.indexOf('& $Inf2Cat');
    const signCatalog = displayBuild.indexOf('$Arguments += $Catalog');
    expect(signDll).toBeGreaterThan(-1);
    expect(signDll).toBeLessThan(buildCatalog);
    expect(buildCatalog).toBeLessThan(signCatalog);
    expect(displayBuild).toContain('& $SignTool verify /pa /c $Catalog');
    expect(workflow).toContain("IMCODES_REQUIRE_COMPUTER_USE_HELPER: '1'");
    expect(workflow).toContain('IMCODES_BUILD_VERSION: ${{ needs.release_version.outputs.app_version }}');
    expect(workflow).toContain('APP_VERSION=${{ needs.release_version.outputs.app_version }}');
    expect(workflow).toContain('"runner":["self-hosted","macOS","ARM64","m3"]');
    expect(workflow).toContain("if: runner.os == 'macOS' && runner.arch == 'X64'");
    expect(workflow).toContain('node scripts/install-chromium-llvm-host-toolchain.mjs');
    expect(workflow).toContain('host_toolchain_args=(--host-toolchain-root "$RUNNER_TEMP/chromium-llvm-host")');
    expect(workflow).toContain('${host_toolchain_args[@]+"${host_toolchain_args[@]}"}');
    const standaloneWorkflow = readFileSync('.github/workflows/build-node-exe.yml', 'utf8');
    expect(standaloneWorkflow).toContain('- os: macos-self-hosted');
    expect(standaloneWorkflow).toContain('runner: [self-hosted, macOS, ARM64, m3]');
    expect(standaloneWorkflow).toContain("if: runner.os == 'macOS' && runner.arch == 'X64'");
    expect(standaloneWorkflow).toContain('node scripts/install-chromium-llvm-host-toolchain.mjs');
    expect(standaloneWorkflow).toContain('host_toolchain_args=(--host-toolchain-root "$RUNNER_TEMP/chromium-llvm-host")');
    expect(standaloneWorkflow).toContain('${host_toolchain_args[@]+"${host_toolchain_args[@]}"}');
    expect(standaloneWorkflow).toContain('- os: windows-2022');
    expect(standaloneWorkflow).toContain('node scripts/resolve-libwebrtc-sdk-release.mjs');
    expect(standaloneWorkflow).toContain('resolve-libwebrtc-sdk-release.mjs --wait-seconds 15000');
    expect(standaloneWorkflow).toContain('steps.libwebrtc_sdk_cache.outputs.cache-hit');
    expect(standaloneWorkflow).toContain('Verify cached fixed libwebrtc foundation SDK');
    expect(standaloneWorkflow).toContain('gh release download');
    expect(standaloneWorkflow).toContain('node scripts/install-libwebrtc-sdk.mjs');
    expect(standaloneWorkflow).toContain('build-worker-from-sdk.ps1');
    expect(standaloneWorkflow).not.toContain('imcodes-webrtc-checkout-windows-x64-');
    const sdkConsumer = readFileSync('native/windows-remote-desktop/build-worker-from-sdk.ps1', 'utf8');
    expect(sdkConsumer).toContain("'-fmsc-version=1934'");
    expect(sdkConsumer).toContain('if ($ExtraDefines.Count -ne 0)');
    expect(sdkConsumer).toContain('& $Compiler @SourceArguments');
    expect(sdkConsumer).toContain("Invoke-NativeLogged -Command { & $Executable }");
    expect(sdkConsumer).toContain("'third_party\\googletest\\src\\googletest\\include'");
    expect(sdkConsumer).toContain('$TestSdk,');
    expect(sdkConsumer).toContain('$ProductionSdk,');
    expect(sdkConsumer).toContain("'toolchain\\manifest\\as_invoker.manifest'");
    expect(sdkConsumer).toContain("'toolchain\\manifest\\common_controls.manifest'");
    expect(sdkConsumer).toContain("'toolchain\\manifest\\compatibility.manifest'");
    expect(sdkConsumer).toContain("'/MANIFEST:EMBED'");
    expect(sdkConsumer).toContain("'/MANIFESTUAC:NO'");
    expect(sdkConsumer).toContain('"/MANIFESTINPUT:$_"');
    expect(sdkConsumer).toContain("'display_preferences.cc'");
    expect(workerBuild).toContain("'display_preferences.cc', 'display_preferences.h'");
    const displayPreferences = readFileSync(
      'native/windows-remote-desktop/display_preferences.cc',
      'utf8',
    );
    const peerSession = readFileSync('native/windows-remote-desktop/peer_session.cc', 'utf8');
    const windowsPlatformAdapters = readFileSync(
      'native/windows-remote-desktop/windows_platform_adapters.cc',
      'utf8',
    );
    const virtualDisplayController = readFileSync(
      'native/windows-remote-desktop/virtual_display_controller.cc',
      'utf8',
    );
    expect(displayPreferences).toContain('schema != kPreferenceSchema');
    expect(displayPreferences).toContain('IsAllowedRemoteDisplayMode');
    expect(displayPreferences).toContain('IsAllowedRemoteDisplayScale');
    expect(windowsPlatformAdapters).toContain('CDS_UPDATEREGISTRY');
    expect(windowsPlatformAdapters).toContain('SaveVirtualDisplayPreferences');
    const setDisplayMode = peerSession.slice(
      peerSession.indexOf('bool PeerSession::SetDisplayMode('),
      peerSession.indexOf('bool PeerSession::SetDisplayScale('),
    );
    expect(setDisplayMode).not.toContain('SetDisplayDpiScale(');
    expect(setDisplayMode).toContain('display_adapter_->SetMode(');
    expect(virtualDisplayController).toContain('LoadVirtualDisplayPreferences');
    expect(sdkConsumer.indexOf('$TestSdk,'))
      .toBeLessThan(sdkConsumer.lastIndexOf('$ProductionSdk,'));

    const sdkWorkflow = readFileSync('.github/workflows/build-libwebrtc-sdk.yml', 'utf8');
    expect(sdkWorkflow).toContain('workflow_dispatch:');
    expect(sdkWorkflow).toContain('shared/remote-desktop-native-pins.json');
    expect(sdkWorkflow).toContain('native/windows-remote-desktop/sdk.BUILD.gn');
    expect(sdkWorkflow).toContain('native/windows-remote-desktop/libwebrtc-sdk.gni');
    expect(sdkWorkflow).not.toContain('- native/windows-remote-desktop/BUILD.gn');
    expect(sdkWorkflow).toContain('native/windows-remote-desktop/generate-libwebrtc-sdk-notices.py');
    expect(sdkWorkflow).not.toContain('native/windows-remote-desktop/**');
    expect(sdkWorkflow).toContain('scripts/libwebrtc-sdk-artifacts.mjs');
    expect(sdkWorkflow).toContain('${{ github.sha }}');
    expect(sdkWorkflow).not.toContain('inputs.source_commit');
    expect(sdkWorkflow).toContain('group: build-libwebrtc-sdk-windows-x64');
    expect(sdkWorkflow).toContain('Restore pinned depot_tools and CIPD bootstrap');
    expect(sdkWorkflow).toContain('Restore exported libwebrtc foundation SDK');
    expect(sdkWorkflow).toContain("steps.sdk_foundation_cache.outputs.cache-hit != 'true'");
    expect(sdkWorkflow).toContain("steps.sdk_foundation_cache.outputs.cache-hit == 'true'");
    expect(sdkWorkflow).toContain('native\\windows-remote-desktop\\build-libwebrtc-sdk.ps1');
    const sdkProducer = readFileSync('native/windows-remote-desktop/build-libwebrtc-sdk.ps1', 'utf8');
    const sdkNoticeGenerator = readFileSync(
      'native/windows-remote-desktop/generate-libwebrtc-sdk-notices.py',
      'utf8',
    );
    expect(sdkProducer).toContain("Join-Path $SourceDirectory 'generate-libwebrtc-sdk-notices.py'");
    expect(sdkProducer).toContain("@{ Source = 'sdk.BUILD.gn'; Destination = 'BUILD.gn' }");
    expect(sdkProducer).toContain("@{ Source = 'libwebrtc-sdk.gni'; Destination = 'libwebrtc-sdk.gni' }");
    expect(sdkProducer).toContain("'--root-target=//third_party/imcodes_remote_desktop'");
    expect(sdkProducer).not.toContain('$RootBuildText.Replace');
    expect(sdkProducer).toContain("Sort-Object FullName");
    expect(sdkProducer).toContain("initialize-hermetic-windows-git.ps1') -WorkspaceRoot $CheckoutRoot");
    const hermeticGit = readFileSync(
      'native/windows-remote-desktop/initialize-hermetic-windows-git.ps1',
      'utf8',
    );
    expect(hermeticGit).toContain('$env:GIT_CONFIG_GLOBAL = $GlobalConfig.FullName');
    expect(hermeticGit).toContain('$GlobalConfig.Length -ne 0');
    const nativeLogged = readFileSync(
      'native/windows-remote-desktop/invoke-native-logged.ps1',
      'utf8',
    );
    expect(nativeLogged).toContain('$NativeExitCode -ne 0');
    expect(nativeLogged).toContain("$ErrorActionPreference = 'Continue'");
    expect(sdkProducer).toContain("-Name 'sdk-autoninja'");
    const sdkGni = readFileSync('native/windows-remote-desktop/libwebrtc-sdk.gni', 'utf8');
    const sdkBuild = readFileSync('native/windows-remote-desktop/sdk.BUILD.gn', 'utf8');
    expect(sdkGni).not.toContain('rtc_static_library(');
    expect(sdkBuild).toContain('import("//webrtc.gni")');
    expect(sdkBuild).toContain('rtc_static_library("imcodes_libwebrtc_sdk")');
    expect(sdkProducer).toContain("$HeaderRoot -like '*libc++*'");
    expect(sdkProducer).toContain("'logging', 'media', 'modules'");
    expect(sdkProducer).toContain("'testing\\gmock', 'testing\\gtest'");
    expect(sdkProducer).toContain("'third_party\\googletest'");
    expect(sdkProducer).toContain("'third_party\\libc++\\src\\include\\__config'");
    expect(sdkProducer).toContain("[string]::IsNullOrEmpty($_.Extension)");
    expect(sdkProducer).toContain("'third_party\\llvm-build\\Release+Asserts\\lib\\clang\\23\\include'");
    expect(sdkProducer).toContain("'__stddef_max_align_t.h'");
    expect(sdkProducer).toContain('imcodes_libcxx_runtime_sdk.lib');
    expect(sdkNoticeGenerator).toContain('SDK_TARGETS');
    expect(sdkNoticeGenerator).toContain('imcodes_libwebrtc_test_sdk');
    expect(sdkNoticeGenerator).toContain('REQUIRED_REDISTRIBUTED_LIBRARIES');
    expect(sdkNoticeGenerator).toContain('Redistributed SDK license file is missing');
    expect(sdkNoticeGenerator).toContain('llvm-toolchain');
    expect(sdkNoticeGenerator).toContain('googletest');
    expect(sdkNoticeGenerator).not.toContain('"--format=json"');
    expect(nativeLogged).toContain('$global:LASTEXITCODE = $null');
    expect(hermeticGit).toContain("$env:GIT_CONFIG_NOSYSTEM = '1'");
    expect(hermeticGit).toContain("[version]'2.32.0'");
    expect(sdkWorkflow).not.toContain('IMCODES_WINDOWS_SIGNING_PFX_BASE64');
    expect(sdkWorkflow).toContain('node scripts/publish-libwebrtc-sdk.mjs');
    expect(sdkWorkflow).toContain('node scripts/promote-libwebrtc-sdk.mjs');
    expect(sdkWorkflow).toContain('node scripts/libwebrtc-sdk-artifacts.mjs verify-lock');
    expect(sdkWorkflow).toContain('name: libwebrtc-sdk-candidate-${{ steps.sdk.outputs.release_tag }}');
    expect(sdkWorkflow).toContain('sdk-release/imcodes-libwebrtc-sdk-windows-x64.zip');
    expect(sdkWorkflow).toContain('contents: write');
    expect(sdkWorkflow).not.toContain('build-worker.ps1');
    const sdkArchiveScript = readFileSync('scripts/windows-libwebrtc-sdk-archive.ps1', 'utf8');
    const sdkInstallScript = readFileSync('scripts/install-libwebrtc-sdk.mjs', 'utf8');
    const sdkPublishScript = readFileSync('scripts/publish-libwebrtc-sdk.mjs', 'utf8');
    expect(sdkArchiveScript).toContain("[ValidateSet('Compress', 'Expand')]");
    expect(sdkArchiveScript).toContain("'imcodes-libwebrtc-sdk.manifest.json'");
    expect(sdkArchiveScript).toContain('[IO.Compression.ZipArchiveMode]::Create');
    expect(sdkArchiveScript).toContain(
      'Sort-Object { $_.FullName.Substring($Source.FullName.Length).ToLowerInvariant() }',
    );
    expect(sdkArchiveScript).toContain(
      'New-Object DateTimeOffset(1980, 1, 1, 0, 0, 0, [TimeSpan]::Zero)',
    );
    expect(sdkArchiveScript).toContain('[IO.FileShare]::Read');
    expect(sdkArchiveScript).toContain('imcodes-libwebrtc-sdk-$MutexDigest.lock');
    expect(sdkArchiveScript).toContain('[IO.FileShare]::None');
    expect(sdkArchiveScript).toContain('catch [IO.IOException]');
    expect(sdkArchiveScript).toContain('$ArchiveLock.Dispose()');
    expect(sdkArchiveScript).toContain('Expand-Archive -LiteralPath $Archive.FullName');
    expect(sdkArchiveScript).toContain('[IO.Compression.ZipFile]::OpenRead($Archive.FullName)');
    expect(sdkArchiveScript).toContain("$_.FullName.Replace('\\', '/')");
    expect(sdkArchiveScript).toContain('$DuplicateArchiveNames.Count -ne 0');
    expect(sdkArchiveScript).toContain('$ReservedWindowsNames');
    expect(sdkArchiveScript).toContain("'lib/imcodes_libwebrtc_sdk.lib'");
    expect(sdkArchiveScript).toContain("'lib/imcodes_libcxx_runtime_sdk.lib'");
    expect(sdkArchiveScript).toContain('$ExpandedSize -gt 4GB');
    expect(sdkInstallScript).toContain("'-Mode', 'Expand'");
    expect(sdkPublishScript).toContain("'-Mode', 'Compress'");
    expect(sdkPublishScript).toContain('process.exitCode = 0');
    expect(sdkInstallScript).not.toContain("'-Command'");
    expect(sdkPublishScript).not.toContain("'-Command'");
  });

  it('builds the macOS remote-desktop components into the image, and proves they are there', () => {
    const workflow = readFileSync('.github/workflows/ci.yml', 'utf8');

    // The gap this closes: every remote-desktop build step in this job was
    // guarded `if: runner.os == 'Windows'`, so the image shipped a macOS node
    // that self-upgrades and then finds nothing to fetch -- the server answers
    // `remote_desktop_worker_not_built` and macOS remote desktop is simply
    // unavailable.
    const componentBuild = workflow.indexOf(
      'name: Build, sign and notarize the macOS remote-desktop components',
    );
    expect(componentBuild).toBeGreaterThan(-1);
    // Bounded at the NEXT step, not by a character count. A fixed-length
    // window ran past the end of this step and matched the platform guard of
    // the one after it, so flipping this step back to Windows -- the exact
    // regression being guarded -- still passed.
    const nextStep = workflow.indexOf('\n      - name:', componentBuild);
    expect(nextStep).toBeGreaterThan(componentBuild);
    const buildStep = workflow.slice(componentBuild, nextStep);
    expect(buildStep).toContain("if: runner.os == 'macOS'");
    expect(buildStep).toContain('scripts/build-macos-remote-desktop-release.mjs');
    // Both architectures, from the shell loop that drives them -- not a
    // per-arch assertion, because the workflow spells `$arch` once and lets
    // the loop supply the values.
    expect(buildStep).toContain('for arch in arm64 x64; do');
    expect(buildStep).toContain('native/macos-remote-desktop/libwebrtc-sdk-$arch.lock.json');
    expect(buildStep).toContain('--artifact-root "dist-node-exe/remote-desktop-worker/darwin-$arch"');

    // Built from the PUBLISHED, locked SDK. Rebuilding it here would take
    // hours and would not be the SDK the lock names.
    expect(buildStep).toContain('scripts/install-libwebrtc-sdk.mjs');
    expect(buildStep).toContain('scripts/libwebrtc-sdk-artifacts.mjs verify-sdk-lock');

    // And the image assembly must CHECK for them. This verifier defaults to
    // the Windows target when none is named, so the missing macOS sets were
    // never a failure -- naming every target is what makes their absence one.
    const imageVerify = workflow.indexOf(
      'name: Verify remote-desktop worker artifacts for every target',
    );
    expect(imageVerify).toBeGreaterThan(-1);
    const nextVerifyStep = workflow.indexOf('\n      - name:', imageVerify);
    expect(nextVerifyStep).toBeGreaterThan(imageVerify);
    const verifyStep = workflow.slice(imageVerify, nextVerifyStep);
    expect(verifyStep).toContain('server/controlled-node-artifacts "$IMCODES_BUILD_VERSION" win32 x64');
    expect(verifyStep).toContain('server/controlled-node-artifacts "$IMCODES_BUILD_VERSION" darwin "$arch"');

    // And the image ITSELF must be checked, which is a separate gate from the
    // directory the image is built from -- and the one that actually proves
    // the components shipped. It defaulted to the Windows target too.
    const smoke = workflow.indexOf('/app/controlled-node-executables');
    expect(smoke).toBeGreaterThan(-1);
    const smokeStep = workflow.slice(smoke, workflow.indexOf('\n      - name:', smoke));
    expect(smokeStep).toContain('"${{ needs.release_version.outputs.controlled_node_version }}" win32 x64');
    expect(smokeStep).toContain('"${{ needs.release_version.outputs.controlled_node_version }}" darwin "$arch"');

    // The upload has to carry them, or the Docker job downloads a set that
    // never left the build runner.
    expect(workflow).toContain('dist-node-exe/remote-desktop-worker/**');
  });

  it('exposes the embedded runtime version without bootstrapping or installing', () => {
    const entry = readFileSync('src/node/index.ts', 'utf8');
    expect(entry).toContain("process.argv[2] === '--version'");
    expect(entry).toContain('process.stdout.write(`${DAEMON_VERSION}\\n`)');
  });

  it('keeps first-run installation output user-facing on every platform', () => {
    const entry = readFileSync('src/node/index.ts', 'utf8');
    const installUi = readFileSync('src/node/install-report.ts', 'utf8');
    const buildScript = readFileSync('scripts/build-node-exe.mjs', 'utf8');

    expect(installUi).toContain("'IM.codes 安装中，请稍候...'");
    expect(entry).toContain('isInstallerLaunch(');
    // Neither terminal outcome may be silent.
    expect(entry).toContain('formatInstallSuccess(');
    expect(entry).toContain('formatInstallFailure(');
    expect(entry).toContain('waitForControlledNodeOnlineLease(');
    expect(entry.indexOf('waitForControlledNodeOnlineLease('))
      .toBeLessThan(entry.indexOf('formatInstallSuccess('));
    expect(buildScript).toContain("'process.env.WS_NO_BUFFER_UTIL': JSON.stringify('1')");
    expect(buildScript).toContain("'process.env.WS_NO_UTF_8_VALIDATE': JSON.stringify('1')");
    expect(buildScript).not.toContain("execArgv: ['--no-warnings']");
  });

  it('raises the UAC level after postject and strictly before signing', () => {
    const buildScript = readFileSync('scripts/build-node-exe.mjs', 'utf8');
    const manifestAt = buildScript.indexOf("runWindowsReleaseSigning('Manifest'");
    const signAt = buildScript.indexOf("runWindowsReleaseSigning('Sign', outPath");
    const injectAt = buildScript.indexOf('await inject(officialNode.nodeBin, outPath)');
    expect(manifestAt).toBeGreaterThan(-1);
    expect(signAt).toBeGreaterThan(-1);
    expect(injectAt).toBeGreaterThan(-1);
    // mt.exe rewrites the resource section and drops the Authenticode
    // certificate table while doing so (measured: 81,471,184 -> 81,463,296
    // bytes, exactly the 7,888-byte table, Valid -> NotSigned). Raising the
    // manifest after signing would therefore ship an unsigned release without
    // failing the build, which is why this ordering is asserted rather than
    // merely commented.
    expect(injectAt).toBeLessThan(manifestAt);
    expect(manifestAt).toBeLessThan(signAt);
  });

  it('accepts the Manifest mode and defaults it to requireAdministrator', () => {
    const signScript = readFileSync('scripts/windows-sign-release-artifact.ps1', 'utf8');
    expect(signScript).toContain("[ValidateSet('Remove', 'Sign', 'Verify', 'Manifest')]");
    expect(signScript).toContain("[string]$RequestedExecutionLevel = 'requireAdministrator'");
    // Signing credentials gate 'Sign' only, so unsigned developer builds still
    // get the same elevation behaviour as CI.
    const build = readFileSync('scripts/build-node-exe.mjs', 'utf8');
    expect(build).toContain("runWindowsReleaseSigning('Manifest', outPath)");
    // Both SDK tools must resolve through one shared discovery path.
    expect(signScript).toContain('function Resolve-WindowsSdkTool');
    expect(signScript).toContain("Resolve-WindowsSdkTool -ToolName 'mt.exe'");
    expect(signScript).toContain("Resolve-WindowsSdkTool -ToolName 'signtool.exe'");
    // The written level is read back out of the artifact, not trusted from the
    // tool's exit code.
    expect(signScript).toContain('Reading back the updated PE application manifest failed.');
  });

  it('copies the artifacts into the image and configures the serving directory', () => {
    const dockerfile = readFileSync('server/Dockerfile', 'utf8');

    expect(dockerfile).toContain('COPY server/controlled-node-artifacts/ ./controlled-node-executables/');
    expect(dockerfile).toContain('COPY scripts/node-exe-artifacts.mjs ./scripts/node-exe-artifacts.mjs');
    expect(dockerfile).toContain('COPY scripts/remote-desktop-worker-artifacts.mjs ./scripts/remote-desktop-worker-artifacts.mjs');

    // DERIVED, not hand-listed. The previous version asserted a fixed set of COPY
    // lines, so when remote-desktop-worker-artifacts.mjs gained an import of
    // shared/remote-desktop-macos-identity.json nothing noticed, and the runtime
    // image failed at startup with ERR_MODULE_NOT_FOUND. Every relative import of
    // a script we copy must itself be copied.
    const copiedScripts = [...dockerfile.matchAll(/^COPY (scripts\/[\w.-]+\.mjs) /gmu)].map((m) => m[1]);
    expect(copiedScripts.length).toBeGreaterThan(0);
    for (const script of copiedScripts) {
      const body = readFileSync(script, 'utf8');
      const relativeImports = [...body.matchAll(/from '(\.\.?\/[^']+)'/gu)].map((m) => m[1]);
      for (const spec of relativeImports) {
        const resolved = spec.replace(/^\.\.\//u, '').replace(/^\.\//u, '');
        expect(dockerfile, `${script} imports ${spec}; the runtime stage must COPY ${resolved}`)
          .toContain(`COPY ${resolved} ./${resolved}`);
      }
    }
    expect(dockerfile).toContain('COPY shared/remote-desktop-native-pins.json ./shared/remote-desktop-native-pins.json');
    expect(dockerfile).toContain('ENV IMCODES_NODE_EXE_DIR=/app/controlled-node-executables');
  });

  it('publishes immutable image metadata bound to the full build commit', () => {
    const workflow = readFileSync('.github/workflows/ci.yml', 'utf8');

    expect(workflow).toContain('id: build_push');
    expect(workflow).toContain('COMMIT_SHA: ${{ github.sha }}');
    expect(workflow).toContain('IMAGE_REPOSITORY: ${{ env.IMAGE }}');
    expect(workflow).toContain('IMAGE_DIGEST: ${{ steps.build_push.outputs.digest }}');
    expect(workflow).toContain('name: release-metadata');
    expect(workflow).toContain('path: release-metadata/release.env');
  });

  it('anchors Node bytes to official checksums and uses the pinned postject package', () => {
    const buildScript = readFileSync('scripts/build-node-exe.mjs', 'utf8');
    const packageJson = JSON.parse(readFileSync('package.json', 'utf8')) as { devDependencies?: Record<string, string> };

    expect(buildScript).toContain("const OFFICIAL_NODE_DIST = 'https://nodejs.org/dist'");
    expect(buildScript).toContain('verifyOfficialNodeArtifact');
    expect(buildScript).toContain('await downloadFile(`${OFFICIAL_NODE_DIST}/${NODE_VERSION}/SHASUMS256.txt`');
    expect(buildScript).not.toContain("sh('curl'");
    expect(buildScript).toContain("process.env.IMCODES_BUILD_VERSION?.trim() || packageVersion");
    expect(buildScript).toContain("'process.env.IMCODES_BUILD_VERSION': JSON.stringify(buildVersion)");
    expect(buildScript).not.toContain("'process.env.IMCODES_BUILD_VERSION': JSON.stringify(packageVersion)");
    expect(buildScript).not.toContain("sh('npx', ['-y', 'postject'");
    expect(buildScript).toContain("postjectApi.inject(destination, 'NODE_SEA_BLOB'");
    expect(buildScript).toContain('if (isWin) {');
    expect(buildScript).toContain('sh(process.execPath, [postjectBin, ...args]);');
    expect(packageJson.devDependencies?.postject).toBe('1.0.0-alpha.6');
    expect(buildScript).toContain("await Promise.all(['arm64', 'x64'].map");
    expect(buildScript).toContain("sh('lipo', ['-create'");
    expect(buildScript).toContain("const artifactArch = platform === 'darwin' ? 'universal' : arch");
  });

  it('strips the upstream signature before SEA injection and signs all final Windows executables before manifest hashing', () => {
    const buildScript = readFileSync('scripts/build-node-exe.mjs', 'utf8');
    const signingConfig = readFileSync('scripts/windows-signing-config.mjs', 'utf8');
    const signingScript = readFileSync('scripts/windows-sign-release-artifact.ps1', 'utf8');
    const setupAction = readFileSync('.github/actions/setup-azure-artifact-signing/action.yml', 'utf8');
    const cleanupAction = readFileSync('.github/actions/cleanup-azure-artifact-signing/action.yml', 'utf8');

    expect(buildScript).toContain('function runWindowsReleaseSigning(');
    expect(buildScript).toContain('resolveWindowsSigningConfig');
    expect(signingConfig).toContain('IMCODES_WINDOWS_SIGNING_CERT_THUMBPRINT');
    expect(signingConfig).toContain('IMCODES_AZURE_SIGNING_DLIB_PATH');
    expect(signingConfig).toContain('AZURE_ARTIFACT_SIGNING_ENDPOINT');
    expect(buildScript).toContain('windows-sign-release-artifact.ps1');
    expect(buildScript.indexOf("runWindowsReleaseSigning('Remove', destination);"))
      .toBeLessThan(buildScript.indexOf("postjectApi.inject(destination, 'NODE_SEA_BLOB'"));
    expect(buildScript).toContain("join(buildDir, 'computer-use-helper', 'win32-x64', 'open-computer-use.exe')");
    expect(buildScript.indexOf("runWindowsReleaseSigning('Sign', outPath, windowsReleaseSignerSha256);"))
      .toBeLessThan(buildScript.indexOf('const manifest = await createNodeExeManifest({'));
    expect(signingScript).toContain("'sign', '/s', 'My', '/sha1', $CodeSigningCertificateThumbprint");
    expect(signingScript).toContain("'/dlib', $ResolvedDlibPath");
    expect(signingScript).toContain("'/dmdf', $ResolvedMetadataPath");
    expect(signingScript).toContain('& $SignTool remove /s $ResolvedArtifact');
    expect(signingScript).toContain("'/tr', $TimestampUrl, '/td', 'sha256'");
    expect(signingScript).toContain('Get-AuthenticodeSignature -LiteralPath $ResolvedArtifact');
    expect(signingScript).toContain("Join-Path $PSHOME 'Modules\\Microsoft.PowerShell.Security\\Microsoft.PowerShell.Security.psd1'");
    expect(signingScript).toContain('Import-Module -Name $SecurityModulePath -ErrorAction Stop');
    expect(signingScript).toContain('$Signature.Status -ne [System.Management.Automation.SignatureStatus]::Valid');
    expect(signingScript).toContain('$ActualSignerSha256 -cne $ExpectedSignerSha256.ToLowerInvariant()');
    expect(signingScript).toContain('Test-ImcodesAzureArtifactSigningCert $Signature.SignerCertificate');
    expect(signingScript).toContain('& $SignTool verify /pa /all $ResolvedArtifact');

    expect(setupAction).toContain('Microsoft.ArtifactSigning.Client');
    expect(setupAction).toContain('35375a4bc4e1102da729fc3d8d9925f774c3baae6b8b7ff6398d948ca9ab0d8a');
    expect(setupAction).not.toContain('AZURE_CLIENT_SECRET=');
    expect(cleanupAction).toContain('azure-artifact-signing-metadata.json');
    expect(cleanupAction).toContain('Windows Azure signing material cleanup was incomplete.');

    for (const workflowPath of ['.github/workflows/build-node-exe.yml', '.github/workflows/ci.yml']) {
      const workflow = readFileSync(workflowPath, 'utf8');
      expect(workflow).toContain('uses: ./.github/actions/setup-azure-artifact-signing');
      expect(workflow).toContain('uses: ./.github/actions/cleanup-azure-artifact-signing');
      expect(workflow).not.toContain('Cert:\\LocalMachine\\Root');
    }
  });

  it('self-hosts the Computer Use helper from a pinned npm package during CI builds', () => {
    const packageJson = JSON.parse(readFileSync('package.json', 'utf8')) as { devDependencies?: Record<string, string> };
    const copyScript = readFileSync('scripts/copy-computer-use-helper.mjs', 'utf8');
    const runner = readFileSync('src/node/computer-use-runner.ts', 'utf8');
    const workflow = readFileSync('.github/workflows/build-node-exe.yml', 'utf8');

    expect(packageJson.devDependencies?.['open-computer-use']).toBe('1.1.4');
    const packageLock = JSON.parse(readFileSync('package-lock.json', 'utf8')) as {
      packages?: Record<string, { version?: string; integrity?: string }>;
    };
    expect(packageLock.packages?.['node_modules/open-computer-use']).toMatchObject({
      version: '1.1.4',
      integrity: 'sha512-rx2QUxvzb1ZFGKQjtk8J1eBIyUwv4xCSt7Pz7bA4Pq/zBNFGiGRe8Y36e/pxCDpvBXcZK7nZORSTv2P/0pPtWQ==',
    });
    expect(copyScript).toContain("require.resolve('open-computer-use/package.json')");
    expect(copyScript).toContain('open-computer-use must use an exact semver pin');
    expect(copyScript).toContain('npm package manifest must be a regular non-symlink file');
    expect(copyScript).toContain('manifest.version !== pinnedOpenComputerUseVersion');
    expect(runner).not.toContain('fileURLToPath(import.meta.url)');
    expect(runner).toContain('entryFilePath = options.entryFilePath === undefined ? process.argv[1]');
    expect(copyScript).toContain('Open Computer Use.app');
    expect(copyScript).toContain('open-computer-use.app.zip');
    expect(copyScript).toContain("['--verify', '--deep', '--strict', appPath]");
    expect(copyScript).toContain("for (const arch of ['x86_64', 'arm64'])");
    expect(copyScript).toContain("execFileSync('/usr/bin/lipo', [helperBinary, '-verify_arch', arch], { stdio: 'pipe' });");
    expect(copyScript).not.toMatch(/['"]-verify_arch['"]\s*,\s*['"]x86_64['"]\s*,\s*['"]arm64['"]/);
    expect(copyScript).not.toContain("'--force', '--sign', '-'");
    expect(workflow).toContain("IMCODES_REQUIRE_COMPUTER_USE_HELPER: '1'");
    expect(workflow).toContain('echo "IMCODES_BUILD_VERSION=$VERSION" >> "$GITHUB_ENV"');
  });

  it('signs, notarizes and proves the macOS executable, in that order', () => {
    // The chain used to be half-built: the release workflow imported a signing
    // identity and cleaned it up afterwards, with nothing in between that
    // signed or notarized anything. Every macOS artifact shipped ad-hoc signed
    // and was refused by Gatekeeper on download, and nothing failed to say so.
    for (const file of ['.github/workflows/ci.yml', '.github/workflows/build-node-exe.yml']) {
      const workflow = readFileSync(file, 'utf8');
      const importIdentity = workflow.indexOf('node scripts/macos-release-signing.mjs import');
      const notaryKey = workflow.indexOf('IMCODES_MACOS_NOTARY_KEY_BASE64');
      const build = workflow.indexOf('run: npm run build:node-exe');
      const notarize = workflow.indexOf('macos-release-signing.mjs notarize dist-node-exe/imcodes-node-macos');
      const runs = workflow.indexOf('./dist-node-exe/imcodes-node-macos --version');
      const cleanup = workflow.indexOf('node scripts/macos-release-signing.mjs cleanup');

      expect([importIdentity, notaryKey, build, notarize, runs, cleanup].every((at) => at >= 0), file).toBe(true);
      // The identity has to exist before the build, because the build is what
      // signs; notarizing has to follow the build, for the obvious reason.
      expect(importIdentity, file).toBeLessThan(build);
      expect(notaryKey, file).toBeLessThan(build);
      expect(build, file).toBeLessThan(notarize);
      expect(notarize, file).toBeLessThan(cleanup);
      // Launching the signed binary is the only step that catches a wrong
      // entitlement set: such a binary signs and notarizes perfectly and then
      // dies for the user instead.
      expect(runs, file).toBeLessThan(cleanup);
    }
  });

  it('keeps the signing material out of the artifact and removes it even on failure', () => {
    for (const file of ['.github/workflows/ci.yml', '.github/workflows/build-node-exe.yml']) {
      const workflow = readFileSync(file, 'utf8');
      expect(workflow, file).toContain("if: always() && runner.os == 'macOS'");
      // The private key reaches the runner as a secret and must never be
      // reachable from the published artifact set.
      expect(workflow, file).not.toContain('dist-node-exe/imcodes-macos-notary.p8');
    }
  });

  it('signs with the pinned fingerprint and the entitlements the runtime needs', () => {
    const build = readFileSync('scripts/build-node-exe.mjs', 'utf8');
    expect(build).toContain("'--options', 'runtime'");
    expect(build).toContain("'native', 'macos-node', 'imcodes-node.entitlements'");
    // A common name can match several certificates; a release pins one.
    expect(build).toContain('IMCODES_MACOS_SIGNING_IDENTITY must be a SHA-1 fingerprint');
    // Without an identity the build still has to produce a runnable binary, or
    // every local macOS build breaks.
    expect(build).toContain("sh('codesign', ['--force', '--sign', '-', artifactPath]);");

    const entitlements = readFileSync('native/macos-node/imcodes-node.entitlements', 'utf8');
    expect(entitlements).toContain('com.apple.security.cs.allow-jit');
    expect(entitlements).toContain('com.apple.security.cs.allow-unsigned-executable-memory');
    // Would let the process load a dylib signed by anyone, and the SEA is
    // native-free by construction.
    expect(entitlements).not.toContain('disable-library-validation');
    // codesign's entitlements parser rejects XML comments outright, while
    // `plutil -lint` accepts them -- so the failure lands at signing time.
    expect(entitlements).not.toContain('<!--');
  });

  it('builds, notarizes and staples the aiDesk bundle, and ships it', () => {
    // The bundle is what macOS attributes permissions to, and unlike the bare
    // executable it can carry its own notarization ticket -- so an unstapled
    // one that shipped would silently need the network on first launch.
    for (const file of ['.github/workflows/ci.yml', '.github/workflows/build-node-exe.yml']) {
      const workflow = readFileSync(file, 'utf8');
      const build = workflow.indexOf('run: npm run build:node-exe');
      const notarize = workflow.indexOf('macos-release-signing.mjs notarize "$APP"');
      // Uploaded only inside containers that keep permissions -- see the
      // test below for why the bare directory must not be one of them.
      const upload = workflow.indexOf('dist-node-exe/*.dmg');

      expect([build, notarize, upload].every((at) => at >= 0), file).toBe(true);
      expect(build, file).toBeLessThan(notarize);
      // The notarize command includes stapling AND bounded validation before
      // returning. macos-notarization-workflow.test.ts exercises that gate's
      // normal, transient and permanent failures. Do not require a second raw
      // validate here: it bypasses those retries and repeats the CloudKit call.
      expect(notarize, file).toBeLessThan(upload);
    }
  });

  it('wraps the app in a stapled disk image, built after the app is stapled', () => {
    // Order matters for a reason a user feels: the image is built from the app
    // as it stands, so an app stapled afterwards would ship inside an image
    // holding an unstapled copy -- and dragging it out would need the network.
    for (const file of ['.github/workflows/ci.yml', '.github/workflows/build-node-exe.yml']) {
      const workflow = readFileSync(file, 'utf8');
      const stapleApp = workflow.indexOf('macos-release-signing.mjs notarize "$APP"');
      const buildDmg = workflow.indexOf('node scripts/build-aidesk-app.mjs dmg dist-node-exe');
      const notarizeDmg = workflow.indexOf('macos-release-signing.mjs notarize "$DMG"');
      const upload = workflow.indexOf('dist-node-exe/*.dmg');

      expect([stapleApp, buildDmg, notarizeDmg, upload].every((at) => at >= 0), file).toBe(true);
      expect(stapleApp, file).toBeLessThan(buildDmg);
      expect(buildDmg, file).toBeLessThan(notarizeDmg);
      expect(notarizeDmg, file).toBeLessThan(upload);
    }
  });

  it('never uploads the bundle as a bare directory', () => {
    // Measured on a Mac, not assumed: GitHub artifacts normalise every file to
    // 644, so an app uploaded as a directory comes back with its executables
    // stripped of `+x` and dies with "permission denied". The signature
    // survives, which makes the corpse look healthy. It travels inside the
    // sidecar archive and the disk image instead, both of which keep the
    // permission bits.
    for (const file of ['.github/workflows/ci.yml', '.github/workflows/build-node-exe.yml']) {
      const workflow = readFileSync(file, 'utf8');
      expect(workflow, file).not.toContain('dist-node-exe/aiDesk.to by IM.codes.app/**');
      expect(workflow, file).toContain('dist-node-exe/*.dmg');
      // The archive that carries it is produced by the build, not by a step
      // here -- see the manifest-ordering test below.
      expect(workflow, file).toContain('dist-node-exe/computer-use-helper/**');
    }
  });

  it('builds the helper archive before the manifest records its hash', () => {
    // The manifest records the archive's size and sha256. Replacing the
    // archive afterwards makes every consumer reject the whole artifact set as
    // tampered with -- which is exactly how CI failed, with a message about
    // the helper being "missing or empty" while the file sat there intact.
    const build = readFileSync('scripts/build-node-exe.mjs', 'utf8');
    const publish = build.indexOf('publishAideskHelperSidecar');
    const manifest = build.indexOf('await createNodeExeManifest(');
    expect(publish, 'the bundle is published during the build').toBeGreaterThanOrEqual(0);
    expect(publish).toBeLessThan(manifest);

    // And CI must not put it back afterwards.
    for (const file of ['.github/workflows/ci.yml', '.github/workflows/build-node-exe.yml']) {
      const workflow = readFileSync(file, 'utf8');
      expect(workflow, file).not.toContain('build-aidesk-app.mjs sidecar');
    }
  });

  it('leaves a local build with the upstream archive that actually works', () => {
    // Without a release identity the bundle is ad-hoc signed, and the runtime's
    // own verifier requires a Developer ID authority -- so replacing the
    // archive on a developer machine would hand the daemon a helper it refuses.
    // Better the upstream one, which works.
    const build = readFileSync('scripts/build-node-exe.mjs', 'utf8');
    expect(build).toContain("process.env.IMCODES_MACOS_SIGNING_IDENTITY?.trim()");
    const guard = build.indexOf("if (platform === 'darwin' && process.env.IMCODES_MACOS_SIGNING_IDENTITY");
    const publish = build.indexOf('publishAideskHelperSidecar');
    expect(guard, 'the replacement is guarded').toBeGreaterThanOrEqual(0);
    expect(guard).toBeLessThan(publish);
  });
});

describe('headless compatibility release wiring', () => {
  it('ships a separately pinned artifact without changing modern OS/CPU legs or building GUI', () => {
    const action = readFileSync('.github/actions/build-controlled-node-compat/action.yml', 'utf8');
    const wrapper = readFileSync('scripts/build-node-compat-exe.mjs', 'utf8');
    const parsed = parseYaml(action);
    expect(parsed.runs.using).toBe('composite');
    expect(parsed.runs.steps).toHaveLength(3);
    for (const step of parsed.runs.steps) { expect(step.shell).toBe('bash'); expect(typeof step.run).toBe('string'); }
    expect(parsed.steps).toBeUndefined();
    expect(action).toContain('shared/controlled-node-abi-profiles.json');
    expect(action).toContain('npm run check:node-exe-deps');
    expect(action).toContain('node scripts/build-node-compat-exe.mjs');
    expect(action).not.toContain('build-worker');
    expect(action).not.toContain('signing');
    expect(wrapper).toContain('NODE_EXE_ABI_PROFILE: pin.id');
    expect(wrapper).toContain('verifyNodeExeManifestSet');
    expect(wrapper).toContain('source-commit-${pin.id}.txt');
    for (const path of ['.github/workflows/ci.yml', '.github/workflows/build-node-exe.yml']) {
      const workflow = readFileSync(path, 'utf8');
      expect(workflow).toContain('uses: ./.github/actions/build-controlled-node-compat');
      expect(workflow).toContain('dist-node-exe/${{ steps.compat.outputs.artifact }}.manifest.json');
    }
    const workflow = readFileSync('.github/workflows/ci.yml', 'utf8');
    const parsedWorkflow = parseYaml(workflow) as {
      jobs: { docker: { needs: string[] } };
    };
    expect(parsedWorkflow.jobs.docker.needs).toEqual(
      expect.arrayContaining([
        'release_version',
        'controlled-node-executables',
        'controlled-node-compat-executable',
        'controlled-node-edge-executables',
      ]),
    );
    expect(workflow).toContain('imcodes-node-linux imcodes-node-macos imcodes-node.exe imcodes-node-linux-glibc217');
    expect(workflow).toContain('controlled-node-compat');
  });

  it('wires unified desktop client manifests/runtime into Docker smoke while excluding full installers from the image', () => {
    const workflow = parseYaml(readFileSync('.github/workflows/ci.yml', 'utf8')) as {
      jobs: {
        docker: {
          steps: Array<{ name?: string; run?: string; with?: Record<string, string> }>;
        };
      };
    };
    const dockerSteps = workflow.jobs.docker.steps;
    const chmodStep = dockerSteps.find((s) => s.name === 'Restore executable bits actions/download-artifact drops');
    expect(chmodStep?.run).toContain("! -name '*.deb'");
    expect(chmodStep?.run).toContain("! -name '*.pkg'");
    expect(chmodStep?.run).toContain("! -name '*.iss'");
    expect(chmodStep?.run).toContain("! -name '*.ps1'");
    expect(chmodStep?.run).toContain("! -name '*.cmd'");
    expect(chmodStep?.run).toContain("! -name '*.txt'");
    expect(chmodStep?.run).not.toContain("! -name '*.sh'");

    const manifestStageStep = dockerSteps.find(
      (s) => s.name === 'Generate controlled-node release artifacts manifest and stage flat release assets',
    );
    expect(manifestStageStep?.run).toContain('desktop-release.manifest.json');
    expect(manifestStageStep?.run).toContain('desktop-release-darwin-arm64.manifest.json');
    expect(manifestStageStep?.run).toContain('desktop-release-darwin-x64.manifest.json');
    expect(manifestStageStep?.run).toContain('imcodes-desktop-${IMCODES_BUILD_VERSION}-linux-amd64.deb');
    expect(manifestStageStep?.run).toContain('imcodes-desktop-${IMCODES_BUILD_VERSION}-linux-x64.sh');
    expect(manifestStageStep?.run).toContain('imcodes-desktop-${IMCODES_BUILD_VERSION}-darwin-arm64.pkg');
    expect(manifestStageStep?.run).toContain('imcodes-desktop-${IMCODES_BUILD_VERSION}-darwin-x64.pkg');
    expect(manifestStageStep?.run).toContain('imcodes-desktop-${IMCODES_BUILD_VERSION}-win32-x64.exe');

    const smokeStep = dockerSteps.find((s) => s.name === 'Container startup smoke test');
    expect(smokeStep?.run).toContain("fs.existsSync(path.join(root, 'installers'))");
    expect(smokeStep?.run).toContain("entry.endsWith('.tar.gz') || entry.endsWith('.zip')");
    expect(smokeStep?.run).toContain('release-artifacts-manifest.json');
    expect(smokeStep?.run).toContain('validateDesktopReleaseManifest');
    expect(smokeStep?.run).toContain('validateDaemonRuntimeManifest');
    expect(smokeStep?.run).toMatch(/validateDaemonRuntimeManifest\([^;]+,\s*t\)/);

    const dockerignore = readFileSync('.dockerignore', 'utf8')
      .split(/\r?\n/u)
      .map((line) => line.trim());
    expect(dockerignore).toContain('server/controlled-node-artifacts/installers');
    expect(dockerignore).toContain('server/controlled-node-artifacts/daemon-runtime/*.tar.gz');
    expect(dockerignore).toContain('server/controlled-node-artifacts/daemon-runtime/*.zip');
    expect(dockerignore).not.toContain('server/controlled-node-artifacts/daemon-runtime');
    expect(dockerignore).not.toContain('server/controlled-node-artifacts/daemon-runtime/*.manifest.json');
  });

  it('includes Windows controlled-node builds and Windows docker gates across dev, main, and master while preserving dev versioning', () => {
    const workflow = parseYaml(readFileSync('.github/workflows/ci.yml', 'utf8')) as {
      jobs: {
        release_version: {
          outputs?: Record<string, string>;
          steps: Array<{ id?: string; run?: string }>;
        };
        'controlled-node-executables': {
          strategy?: { matrix?: { include?: string } };
        };
        docker: {
          steps: Array<{ name?: string; run?: string }>;
        };
      };
    };

    expect(workflow.jobs.release_version.outputs?.controlled_node_matrix)
      .toBe('${{ steps.version.outputs.controlled_node_matrix }}');
    expect(workflow.jobs['controlled-node-executables'].strategy?.matrix?.include)
      .toBe('${{ fromJSON(needs.release_version.outputs.controlled_node_matrix) }}');

    const versionStep = workflow.jobs.release_version.steps.find((s) => s.id === 'version');
    expect(versionStep?.run).toBeTruthy();

    const tmpRoot = mkdtempSync(join(tmpdir(), 'imcodes-ci-matrix-'));
    try {
      const runVersionStep = (ref: string) => {
        const outFile = join(tmpRoot, `out-${ref.replaceAll('/', '_')}.txt`);
        writeFileSync(outFile, '');
        execFileSync('bash', ['--noprofile', '--norc', '-c', versionStep!.run!], {
          env: {
            ...process.env,
            GITHUB_REF: ref,
            GITHUB_RUN_NUMBER: '42',
            GITHUB_OUTPUT: outFile,
          },
          stdio: 'pipe',
        });
        const lines = readFileSync(outFile, 'utf8').trim().split('\n');
        const matrixLine = lines.find((l) => l.startsWith('controlled_node_matrix='));
        const appVersionLine = lines.find((l) => l.startsWith('app_version='));
        expect(matrixLine, ref).toBeTruthy();
        expect(appVersionLine, ref).toBeTruthy();
        return {
          appVersion: appVersionLine!.slice('app_version='.length),
          matrix: JSON.parse(matrixLine!.slice('controlled_node_matrix='.length)) as Array<{
            key: string;
            runner: string;
            artifact: string;
          }>,
        };
      };

      const devResult = runVersionStep('refs/heads/dev');
      expect(devResult.appVersion).toMatch(/^\d+\.\d+\.\d+-dev\.42$/);
      expect(devResult.matrix).toEqual([
        { key: 'linux', runner: 'ubuntu-latest', artifact: 'imcodes-node-linux' },
        { key: 'macos', runner: ['self-hosted', 'macOS', 'ARM64', 'm3'], artifact: 'imcodes-node-macos' },
        { key: 'windows', runner: 'windows-2022', artifact: 'imcodes-node.exe' },
      ]);

      for (const releaseRef of ['refs/heads/main', 'refs/heads/master']) {
        const relResult = runVersionStep(releaseRef);
        expect(relResult.appVersion).toMatch(/^\d+\.\d+\.\d+$/);
        expect(relResult.matrix).toEqual([
          { key: 'linux', runner: 'ubuntu-latest', artifact: 'imcodes-node-linux' },
          { key: 'macos', runner: ['self-hosted', 'macOS', 'ARM64', 'm3'], artifact: 'imcodes-node-macos' },
          { key: 'windows', runner: 'windows-2022', artifact: 'imcodes-node.exe' },
        ]);
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }

    const dockerSteps = workflow.jobs.docker.steps;
    const byName = (name: string) => {
      const step = dockerSteps.find((s) => s.name === name);
      expect(step?.run, name).toBeTruthy();
      return step!.run!;
    };

    const verifyExeSet = byName('Verify controlled-node executable set');
    expect(verifyExeSet).not.toContain('refs/heads/dev');
    expect(verifyExeSet).toContain('imcodes-node-linux imcodes-node-macos imcodes-node.exe imcodes-node-linux-glibc217');

    const verifyRevision = byName('Verify native artifacts came from this exact source revision');
    expect(verifyRevision).not.toContain('refs/heads/dev');
    expect(verifyRevision).toContain('platforms=(linux macos windows "$glibc217_id")');

    const verifyWorker = byName('Verify remote-desktop worker artifacts for every target');
    expect(verifyWorker).not.toContain('refs/heads/dev');
    expect(verifyWorker).toContain('server/controlled-node-artifacts "$IMCODES_BUILD_VERSION" win32 x64');
    expect(verifyWorker).toContain('aidesk-local-ui/win32-x64');

    const verifyDaemonRuntime = byName('Verify daemon-runtime bundles for every desktop target');
    expect(verifyDaemonRuntime).not.toContain('refs/heads/dev');
    expect(verifyDaemonRuntime).toContain('targets=(linux-x64 darwin-arm64 darwin-x64 win32-x64)');

    const stageAssets = byName('Generate controlled-node release artifacts manifest and stage flat release assets');
    expect(stageAssets).not.toContain('refs/heads/dev');
    expect(stageAssets).toContain('desktop-release-win32-x64.manifest.json');
    expect(stageAssets).toContain('desktop-release-darwin-x64.manifest.json');
    expect(stageAssets).toContain('imcodes-desktop-${IMCODES_BUILD_VERSION}-win32-x64.exe');
    expect(stageAssets).toContain('imcodes-desktop-${IMCODES_BUILD_VERSION}-darwin-x64.pkg');

    const smoke = byName('Container startup smoke test');
    expect(smoke).not.toContain('refs/heads/dev');
    expect(smoke).toContain('imcodes-node-linux imcodes-node-macos imcodes-node.exe imcodes-node-linux-glibc217');
    expect(smoke).toContain('win32 x64');
    expect(smoke).toContain("const targets = ['linux-x64', 'darwin-arm64', 'darwin-x64', 'win32-x64'];");

    for (const rel of ['.github/workflows/ci.yml', '.github/workflows/build-node-exe.yml']) {
      const wfText = readFileSync(rel, 'utf8');
      expect(wfText, rel).toContain('TARGETS=(darwin-arm64 darwin-x64)');
      expect(wfText, rel).toContain('for MAC_ARCH in arm64 x64; do');
    }
  });

  it('generateControlledNodeReleaseManifest succeeds on dev artifacts without Windows binaries or manifests', () => {
    const dir = mkdtempSync(join(tmpdir(), 'imcodes-dev-manifest-'));
    const stageDir = join(dir, 'stage');
    const artifactsDir = join(dir, 'artifacts');
    try {
      mkdirSync(artifactsDir, { recursive: true });
      const ver = '2026.11.100-dev.1';
      const gitSha = 'a'.repeat(40);

      for (const bin of [
        { filename: 'imcodes-node-linux', os: 'linux', arch: 'x64' },
        { filename: 'imcodes-node-macos', os: 'darwin', arch: 'universal' },
        { filename: 'imcodes-node-linux-glibc217', os: 'linux', arch: 'x64' },
      ]) {
        const bytes = Buffer.from(`bin-${bin.filename}`);
        writeFileSync(join(artifactsDir, bin.filename), bytes);
        writeFileSync(join(artifactsDir, `${bin.filename}.manifest.json`), JSON.stringify({
          schemaVersion: 1,
          build: { version: ver },
          artifact: {
            fileName: bin.filename,
            os: bin.os,
            arch: bin.arch,
            sha256: createHash('sha256').update(bytes).digest('hex'),
            size: bytes.length,
          },
        }));
      }

      for (const target of ['linux-x64', 'darwin-arm64']) {
        writeFileSync(join(artifactsDir, `desktop-release-${target}.manifest.json`), JSON.stringify({
          schemaVersion: 1,
          releaseVersion: ver,
          gitSha,
          targets: {
            [target]: {
              components: {},
              installers: [],
            },
          },
        }));
      }

      const { manifest } = generateControlledNodeReleaseManifest({
        artifactsDir,
        version: ver,
        stageDir,
      });

      expect(manifest.artifacts['node:linux:x64']).toBeDefined();
      expect(manifest.artifacts['node:mac:universal']).toBeDefined();
      expect(manifest.artifacts['node:linux:x64:glibc217']).toBeDefined();
      expect(manifest.artifacts['node:win:x64']).toBeUndefined();
      expect(manifest.artifacts['desktop-release-manifest:linux:x64']).toBeDefined();
      expect(manifest.artifacts['desktop-release-manifest:mac:arm64']).toBeDefined();
      expect(manifest.artifacts['desktop-release-manifest:win:x64']).toBeUndefined();
      expect(manifest.artifacts['desktop-release-manifest']).toBeDefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('publishes controlled-node artifacts without aws s3 sync --delete and sets no-cache on R2 syncs', () => {
    const workflow = parseYaml(readFileSync('.github/workflows/ci.yml', 'utf8')) as {
      jobs: {
        'publish-controlled-node-artifacts': {
          env: Record<string, string>;
          needs: string[];
          steps: Array<{
            name?: string;
            uses?: string;
            id?: string;
            if?: string;
            run?: string;
            with?: Record<string, unknown>;
            env?: Record<string, string>;
          }>;
        };
        'android-release': {
          steps: Array<{ name?: string; uses?: string; run?: string }>;
        };
      };
    };
    const publishArtifactsJob = workflow.jobs['publish-controlled-node-artifacts'];
    expect(publishArtifactsJob.needs).not.toContain('docker');
    expect([...publishArtifactsJob.needs].sort()).toEqual([
      'controlled-node-compat-executable',
      'controlled-node-edge-executables',
      'controlled-node-executables',
      'e2e-tests',
      'edge-node-tests',
      'lint',
      'macos-remote-desktop-tests',
      'macos-unit-tests',
      'release_version',
      'secret-scan',
      'server-db-tests',
      'server-tests',
      'typecheck',
      'unit-tests',
      'web-chat-perf',
      'web-tests-components',
      'web-tests-unit',
      'windows-conpty-tests',
      'windows-unit-tests',
    ]);
    const publishArtifactSteps = publishArtifactsJob.steps;
    const ghReleaseStep = publishArtifactSteps.find((s) => s.name === 'Publish controlled-node artifacts GitHub Release');
    expect(ghReleaseStep?.uses).toBe('softprops/action-gh-release@v2');
    expect(publishArtifactsJob.env.CONTROLLED_NODE_RELEASE_TAG).toBe('controlled-node-v${{ needs.release_version.outputs.app_version }}');
    expect(ghReleaseStep?.with).toMatchObject({
      tag_name: '${{ env.CONTROLLED_NODE_RELEASE_TAG }}',
      draft: true,
      prerelease: "${{ github.ref == 'refs/heads/dev' }}",
      make_latest: false,
    });
    expect(ghReleaseStep?.with).not.toHaveProperty('files');

    const r2Step = publishArtifactSteps.find((s) => s.name === 'Sync controlled-node artifacts to R2 (optional)');
    const assetStep = publishArtifactSteps.find((s) => s.name === 'Upload and verify controlled-node GitHub Release assets');
    expect(r2Step?.run).toBeTruthy();
    expect(assetStep?.run).toBeTruthy();
    expect(publishArtifactSteps.indexOf(r2Step!)).toBeLessThan(publishArtifactSteps.indexOf(ghReleaseStep!));
    expect(publishArtifactSteps.indexOf(ghReleaseStep!)).toBeLessThan(publishArtifactSteps.indexOf(assetStep!));
    expect(r2Step?.id).toBe('controlled_node_r2');
    expect(ghReleaseStep?.id).toBe('controlled_node_release');
    expect(ghReleaseStep?.if).toBe("${{ !cancelled() && needs.release_version.outputs.controlled_node_changed == 'true' && (steps.controlled_node_r2.outcome == 'success' || steps.controlled_node_r2.outcome == 'failure') }}");
    expect(r2Step?.if).toBe("${{ success() && needs.release_version.outputs.controlled_node_changed == 'true' }}");
    expect(assetStep?.if).toBe("${{ !cancelled() && steps.controlled_node_release.outcome == 'success' }}");
    expect(assetStep?.env).toEqual({
      GH_TOKEN: '${{ secrets.GITHUB_TOKEN }}',
      RELEASE_ID: '${{ steps.controlled_node_release.outputs.id }}',
    });
    expect(r2Step?.run).toContain('exit 0');
    expect(r2Step?.run).toContain('r2_channel="dev"');
    expect(r2Step?.run).toContain('r2_channel="master"');
    expect(r2Step?.run).toContain('AWS_REQUEST_CHECKSUM_CALCULATION="when_required"');
    expect(r2Step?.run).toContain('AWS_RESPONSE_CHECKSUM_VALIDATION="when_required"');
    expect(r2Step?.run).toContain('aws configure set default.s3.multipart_threshold 100MB');
    expect(r2Step?.run).toContain('aws configure set default.s3.multipart_chunksize 64MB');
    expect(r2Step?.run).toContain('aws configure set default.s3.max_concurrent_requests 4');
    expect(r2Step?.run).not.toMatch(/aws s3 sync[^\n]*dist-controlled-node-release[^\n]*--delete/);
    expect(r2Step?.run).toContain('node scripts/publish-controlled-node-r2.mjs');

    const androidSteps = workflow.jobs['android-release'].steps;
    const androidGhStep = androidSteps.find((s) => s.name === 'Create GitHub Release');
    expect(androidGhStep?.uses).toBe('softprops/action-gh-release@v2');

    const androidR2Step = androidSteps.find((s) => s.name === 'Sync Android APKs to R2 (optional)');
    expect(androidR2Step?.run).toBeTruthy();
    expect(androidR2Step?.run).toContain('imcodes-with-fcm-latest.apk');
    expect(androidR2Step?.run).toContain('imcodes-without-fcm-latest.apk');
    expect(androidR2Step?.run).toContain('latest.json');
    expect(androidR2Step?.run).not.toMatch(/cp\s+[^\n]*\.aab/u);
    expect(androidR2Step?.run).toContain('dest="s3://${R2_BUCKET}${prefix:+/${prefix}}/${r2_channel}/android"');
    expect(androidR2Step?.run).toContain('AWS_REQUEST_CHECKSUM_CALCULATION="when_required"');
    expect(androidR2Step?.run).toContain('AWS_RESPONSE_CHECKSUM_VALIDATION="when_required"');
    expect(androidR2Step?.run).toContain('aws configure set default.s3.multipart_threshold 100MB');
    expect(androidR2Step?.run).toContain('aws configure set default.s3.multipart_chunksize 64MB');
    expect(androidR2Step?.run).toContain('aws configure set default.s3.max_concurrent_requests 4');
    expect(androidR2Step?.run).toContain('for attempt in 1 2 3');
    expect(androidR2Step?.run).toMatch(/aws s3 sync dist-android-release "\$dest"\s+\\\s+--delete\s+\\\s+--cache-control "no-cache, max-age=0, must-revalidate"\s+\\\s+--endpoint-url/);
  });

  it.each([
    { version: '2026.12.8392-dev.7410', mode: 'recover' },
    { version: '2026.12.8392', mode: 'recover' },
    { version: '2026.12.8392', mode: 'exhaust' },
    { version: '2026.12.8392', mode: 'missing' },
  ])('handles controlled-node release uploads for $version ($mode)', ({ version, mode }) => {
    const workflow = parseYaml(readFileSync('.github/workflows/ci.yml', 'utf8'));
    const uploadStep = workflow.jobs['publish-controlled-node-artifacts'].steps.find(
      (step: { name?: string }) => step.name === 'Upload and verify controlled-node GitHub Release assets',
    );
    expect(uploadStep?.run).toBeTruthy();

    // Run #7410 staged the manifest plus these 35 assets listed in it.
    const runtimeTargets = ['darwin-arm64', 'darwin-x64', 'linux-x64', 'win32-x64'];
    const names = [
      ...runtimeTargets.flatMap((target) => [
        `daemon-runtime-${target}.manifest.json`,
        `daemon-runtime-${target}.${target === 'win32-x64' ? 'zip' : 'tar.gz'}`,
        `desktop-release-${target}.manifest.json`,
      ]),
      ...['darwin-arm64.pkg', 'darwin-x64.pkg', 'linux-amd64.deb', 'linux-x64.sh', 'win32-x64.exe']
        .map((suffix) => `imcodes-desktop-${version}-${suffix}`),
      'desktop-release.manifest.json',
      'release-artifacts-manifest.json',
      'aidesk-local-ui-win32-x64-THIRD-PARTY-NOTICES.txt',
      'aidesk-local-ui-win32-x64.exe',
      'aidesk-local-ui-win32-x64.manifest.json',
      'imcodes-linux-remote-desktop-worker-linux-x64',
      'imcodes-linux-remote-desktop-worker-linux-x64.manifest.json',
      'imcodes-node-linux',
      'imcodes-node-linux-glibc217',
      'imcodes-node-macos',
      'imcodes-node.exe',
      'imcodes-remote-desktop-darwin-arm64.set',
      'imcodes-remote-desktop-darwin-x64.set',
      'imcodes-remote-desktop-worker-win32-x64.exe',
      'imcodes-remote-desktop-worker-win32-x64.exe.manifest.json',
      'imcodes-virtual-display-win32-x64.zip',
      'open-computer-use-darwin-universal.app.zip',
      'open-computer-use-linux-x64',
      'open-computer-use-win32-x64.exe',
    ];
    expect(new Set(names).size).toBe(36);
    const dir = mkdtempSync(join(tmpdir(), 'imcodes-ci-gh-release-'));
    const retryAsset = 'daemon-runtime-darwin-arm64.tar.gz';
    try {
      const stageDir = join(dir, 'dist-controlled-node-release');
      mkdirSync(stageDir);
      for (const name of names) writeFileSync(join(stageDir, name), 'asset');

      const ghStub = `
        gh() {
          test "$GH_TOKEN" = test-release-token || return 90
          case "$1 $2" in
            'release upload')
              test "$#" -eq 7 && test "$3" = "$CONTROLLED_NODE_RELEASE_TAG" &&
                test "$5" = --repo && test "$6" = "$GITHUB_REPOSITORY" &&
                test "$7" = --clobber || return 90
              name="$(basename "$4")"
              printf '%s\\n' "$name" >> attempts
              if [ "$name" = "$RETRY_ASSET" ]; then
                if [ "$TEST_MODE" = exhaust ] || [ ! -e retry_seen ]; then
                  touch retry_seen
                  echo 'HTTP 422 already_exists' >&2
                  return 1
                fi
              fi
              if [ "$TEST_MODE" != missing ] || [ "$name" != "$RETRY_ASSET" ]; then
                printf '%s\\n' "$name" >> confirmed
              fi
              ;;
            'api --paginate')
              test "$3" = "repos/$GITHUB_REPOSITORY/releases/$RELEASE_ID/assets?per_page=100" &&
                test "$4" = --jq && test "$5" = '.[] | select(.state == "uploaded") | .name' || return 90
              cat confirmed
              ;;
            'release edit')
              test "$3" = "$CONTROLLED_NODE_RELEASE_TAG" && test "$4" = --repo &&
                test "$5" = "$GITHUB_REPOSITORY" && test "$6" = --draft=false &&
                test "$7" = --latest=false || return 90
              printf '%s\\n' "$3" > published
              ;;
            *) return 90 ;;
          esac
        }
        sleep() { printf '%s\\n' "$1" >> pauses; }
      `;
      const tag = `controlled-node-v${version}`;
      const result = spawnSync('bash', ['-c', `${ghStub}\n${uploadStep.run}`], {
        cwd: dir,
        encoding: 'utf8',
        env: {
          ...process.env,
          CONTROLLED_NODE_RELEASE_TAG: tag,
          RELEASE_ID: '42',
          GITHUB_REPOSITORY: 'fixture/project',
          GH_TOKEN: 'test-release-token',
          RETRY_ASSET: retryAsset,
          TEST_MODE: mode,
        },
      });
      const attempts = readFileSync(join(dir, 'attempts'), 'utf8').trim().split('\n');
      const pauses = readFileSync(join(dir, 'pauses'), 'utf8').trim().split('\n');
      if (mode === 'exhaust') {
        expect(result.status).toBe(1);
        expect(result.stderr).toContain('Release asset upload failed after 3 attempts');
        expect(attempts.filter((name) => name === retryAsset)).toHaveLength(3);
        expect(pauses).toEqual(['5', '10']);
        expect(() => readFileSync(join(dir, 'published'))).toThrow(/ENOENT/u);
        return;
      }
      expect(attempts.filter((name) => name === retryAsset)).toHaveLength(2);
      expect(attempts.filter((name, index) => name === retryAsset && attempts[index + 1] === retryAsset)).toHaveLength(1);
      expect(attempts.filter((name) => name !== retryAsset).sort()).toEqual(names.filter((name) => name !== retryAsset).sort());
      expect(pauses).toEqual(['5']);
      if (mode === 'missing') {
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(`Missing uploaded release asset: dist-controlled-node-release/${retryAsset}`);
        expect(() => readFileSync(join(dir, 'published'))).toThrow(/ENOENT/u);
      } else {
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain('Verified 36 controlled-node release assets.');
        expect(readFileSync(join(dir, 'published'), 'utf8').trim()).toBe(tag);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('retries transient InvalidPart failures, preserves prefix siblings, protects subpaths, and verifies head-object parity on R2 publish', async () => {
    const workflow = parseYaml(readFileSync('.github/workflows/ci.yml', 'utf8')) as {
      jobs: {
        'publish-controlled-node-artifacts': { steps: Array<{ name?: string; run?: string }> };
        'android-release': { steps: Array<{ name?: string; run?: string }> };
      };
    };
    const controlledRun = workflow.jobs['publish-controlled-node-artifacts'].steps.find(
      (s) => s.name === 'Sync controlled-node artifacts to R2 (optional)',
    )?.run;
    const androidRun = workflow.jobs['android-release'].steps.find(
      (s) => s.name === 'Sync Android APKs to R2 (optional)',
    )?.run;
    expect(controlledRun).toBeTruthy();
    expect(androidRun).toBeTruthy();

    const dir = mkdtempSync(join(tmpdir(), 'imcodes-ci-r2-retry-'));
    try {
      const binDir = join(dir, 'bin');
      const awsLog = join(dir, 'aws.log');
      const stateFile = join(dir, 'attempts');
      mkdirSync(binDir, { recursive: true });
      mkdirSync(join(dir, 'scripts'), { recursive: true });
      copyFileSync(resolve('scripts/publish-controlled-node-r2.mjs'), join(dir, 'scripts/publish-controlled-node-r2.mjs'));

      const distDir = join(dir, 'dist-controlled-node-release');
      mkdirSync(distDir, { recursive: true });
      const winWorkerBytes = Buffer.from('win-worker-binary-payload');
      const linuxNodeBytes = Buffer.from('linux-node-binary-payload');
      writeFileSync(join(distDir, 'imcodes-remote-desktop-worker-win32-x64.exe'), winWorkerBytes);
      writeFileSync(join(distDir, 'imcodes-node-linux'), linuxNodeBytes);
      const manifestJson = JSON.stringify({
        schemaVersion: 1,
        version: '2026.11.7132-dev.7022',
        generatedAt: new Date().toISOString(),
        artifacts: {
          'remote-desktop-worker:win:x64': {
            asset: 'remote-desktop-worker',
            assetFilename: 'imcodes-remote-desktop-worker-win32-x64.exe',
            relativePath: 'imcodes-remote-desktop-worker-win32-x64.exe',
            sha256: createHash('sha256').update(winWorkerBytes).digest('hex'),
            sizeBytes: winWorkerBytes.length,
          },
          'node:linux:x64': {
            asset: 'node',
            assetFilename: 'imcodes-node-linux',
            relativePath: 'imcodes-node-linux',
            sha256: createHash('sha256').update(linuxNodeBytes).digest('hex'),
            sizeBytes: linuxNodeBytes.length,
          },
        },
      });
      writeFileSync(join(distDir, 'release-artifacts-manifest.json'), manifestJson);
      const manifestSize = Buffer.byteLength(manifestJson);

      writeFileSync(join(dir, 'imcodes-with-fcm-v1.apk'), 'apk-with-fcm');
      writeFileSync(join(dir, 'imcodes-without-fcm-v1.apk'), 'apk-without-fcm');
      mkdirSync(join(dir, 'web/android/app'), { recursive: true });
      writeFileSync(join(dir, 'web/android/app/build.gradle'), 'versionName "1.0.0"\n');

      writeFileSync(
        join(binDir, 'aws'),
        `#!/usr/bin/env bash
echo "$*" >> "${awsLog}"
if [ "$1" = "configure" ]; then
  exit 0
fi
if [ "$AWS_REQUEST_CHECKSUM_CALCULATION" != "when_required" ] || [ "$AWS_RESPONSE_CHECKSUM_VALIDATION" != "when_required" ]; then
  echo "missing checksum env vars" >&2
  exit 99
fi
if [ "$1" = "s3api" ] && [ "$2" = "list-objects-v2" ]; then
  printf '{"Contents":[{"Key":"releases/dev/imcodes-remote-desktop-worker-win32-x64.exe"},{"Key":"releases/dev/stale-old-desktop.exe"},{"Key":"releases/dev/android/keep.apk"},{"Key":"releases/dev/npm/keep.tgz"}],"IsTruncated":false}\n'
  exit 0
fi
if [ "$1" = "s3api" ] && [ "$2" = "head-object" ]; then
  case "$*" in
    *release-artifacts-manifest.json*) printf '{"ContentLength":%s}\n' "${manifestSize}" ;;
    *imcodes-remote-desktop-worker-win32-x64.exe*) printf '{"ContentLength":%s}\n' "${winWorkerBytes.length}" ;;
    *imcodes-node-linux*) printf '{"ContentLength":%s}\n' "${linuxNodeBytes.length}" ;;
    *) echo "unexpected head-object key: $*" >&2; exit 255 ;;
  esac
  exit 0
fi
if [ "$1" = "s3api" ] && [ "$2" = "delete-object" ]; then
  exit 0
fi
count=0
if [ -f "${stateFile}" ]; then
  count=$(cat "${stateFile}")
fi
count=$((count + 1))
printf '%s' "$count" > "${stateFile}"
if [ "$count" -le "\${FAIL_UNTIL_ATTEMPT:-99}" ]; then
  echo "An error occurred (InvalidPart) when calling the CompleteMultipartUpload operation" >&2
  exit 255
fi
exit 0
`,
        { mode: 0o755 },
      );

      const baseEnv = {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH ?? ''}`,
        R2_ACCOUNT_ID: 'acct123',
        R2_BUCKET: 'bucket123',
        R2_ACCESS_KEY_ID: 'key123',
        R2_SECRET_ACCESS_KEY: 'secret123',
        R2_PREFIX: 'releases',
        GITHUB_REF: 'refs/heads/dev',
        ANDROID_TAG: 'v1',
        ANDROID_BRANCH: 'dev',
        R2_SYNC_RETRY_DELAY_SECONDS: '0',
      };

      // Controlled-node publish step: transient InvalidPart on first cp attempt recovers cleanly,
      // uploads binaries before manifest, deletes ONLY stale-old-desktop.exe, and verifies all 3 objects.
      writeFileSync(awsLog, '');
      rmSync(stateFile, { force: true });
      const recoverCtrl = spawnSync('bash', ['-c', controlledRun!], {
        cwd: dir,
        encoding: 'utf8',
        env: { ...baseEnv, FAIL_UNTIL_ATTEMPT: '1' },
      });
      expect(recoverCtrl.status, `controlled-node transient InvalidPart should recover: ${recoverCtrl.stderr}`).toBe(0);
      const ctrlLines = readFileSync(awsLog, 'utf8').trim().split('\n');
      expect(ctrlLines).toContain('configure set default.s3.multipart_threshold 100MB');
      expect(ctrlLines).toContain('configure set default.s3.multipart_chunksize 64MB');
      expect(ctrlLines).toContain('configure set default.s3.max_concurrent_requests 4');
      expect(ctrlLines.some((l) => l.includes(`--cache-control ${R2_MUTABLE_CACHE_CONTROL}`))).toBe(true);
      // Manifest uploaded AFTER non-manifest binaries
      const cpLines = ctrlLines.filter((l) => l.startsWith('s3 cp '));
      expect(cpLines.at(-1)).toContain('release-artifacts-manifest.json');
      // Only genuine stale top-level object deleted; uploaded prefix-sibling & android/npm subpaths untouched!
      const deleteLines = ctrlLines.filter((l) => l.startsWith('s3api delete-object '));
      expect(deleteLines).toHaveLength(1);
      expect(deleteLines[0]).toContain('releases/dev/stale-old-desktop.exe');
      expect(deleteLines.join('\n')).not.toContain('imcodes-remote-desktop-worker-win32-x64.exe');
      expect(deleteLines.join('\n')).not.toContain('android/');
      expect(deleteLines.join('\n')).not.toContain('npm/');
      // All 3 objects checked with head-object
      expect(ctrlLines.filter((l) => l.startsWith('s3api head-object '))).toHaveLength(3);

      // Controlled-node fails after 3 attempts on persistent upload error.
      writeFileSync(awsLog, '');
      rmSync(stateFile, { force: true });
      const failCtrl = spawnSync('bash', ['-c', controlledRun!], {
        cwd: dir,
        encoding: 'utf8',
        env: { ...baseEnv, FAIL_UNTIL_ATTEMPT: '99' },
      });
      expect(failCtrl.status).not.toBe(0);
      expect(readFileSync(awsLog, 'utf8').trim().split('\n').filter((l) => l.startsWith('s3 cp '))).toHaveLength(3);

      // Direct unit test: post-publish head-object size mismatch fails closed!
      await expect(publishControlledNodeR2({
        distDir,
        accountId: 'acct123',
        bucket: 'bucket123',
        accessKeyId: 'key123',
        secretAccessKey: 'secret123',
        prefix: 'releases',
        channel: 'dev',
        retryDelaySeconds: 0,
        sleep: async () => {},
        runAws: async (args) => {
          if (args[0] === 's3api' && args[1] === 'list-objects-v2') {
            return { stdout: '{"Contents":[],"IsTruncated":false}', stderr: '' };
          }
          if (args[0] === 's3api' && args[1] === 'head-object') {
            if (args.includes('releases/dev/imcodes-remote-desktop-worker-win32-x64.exe')) {
              return { stdout: '{"ContentLength":999999}', stderr: '' };
            }
            return { stdout: JSON.stringify({ ContentLength: args.join(' ').includes('manifest') ? manifestSize : linuxNodeBytes.length }), stderr: '' };
          }
          return { stdout: '', stderr: '' };
        },
      })).rejects.toThrow(/r2_verify_size_mismatch:imcodes-remote-desktop-worker-win32-x64\.exe/);

      // Resolve Android release version step computes strictly monotonic >2 versionCode & fails closed on invalid run number.
      const resolveAndroidStep = workflow.jobs['android-release'].steps.find((s) => s.id === 'android_version')?.run;
      expect(resolveAndroidStep).toBeTruthy();
      const ghOutputPath = join(dir, 'android-version.out');
      const resolveOk = spawnSync('bash', ['-c', resolveAndroidStep!], {
        cwd: dir,
        encoding: 'utf8',
        env: { ...process.env, GITHUB_RUN_NUMBER: '42', GITHUB_OUTPUT: ghOutputPath },
      });
      expect(resolveOk.status, resolveOk.stderr).toBe(0);
      const resolvedOut = readFileSync(ghOutputPath, 'utf8');
      expect(resolvedOut).toContain('version_code=1042');
      expect(resolvedOut).toContain('version_name=1.1.1042');
      const resolveInvalid = spawnSync('bash', ['-c', resolveAndroidStep!], {
        cwd: dir,
        encoding: 'utf8',
        env: { ...process.env, GITHUB_RUN_NUMBER: '0', GITHUB_OUTPUT: ghOutputPath },
      });
      expect(resolveInvalid.status).not.toBe(0);

      // Verify built APK version metadata step handles large (>256KB) multi-line aapt2 output without SIGPIPE
      // and fails closed if either APK has a mismatched versionCode or versionName.
      const verifyApkStep = workflow.jobs['android-release'].steps.find((s) => s.name === 'Verify built APK version metadata')?.run;
      expect(verifyApkStep).toBeTruthy();
      const sdkDir = join(dir, 'android-sdk');
      const aapt2Dir = join(sdkDir, 'build-tools/36.0.0');
      mkdirSync(aapt2Dir, { recursive: true });
      const aapt2Stub = join(aapt2Dir, 'aapt2');
      writeFileSync(
        aapt2Stub,
        `#!/usr/bin/env bash
set -euo pipefail
apk="$3"
code="\${STUB_CODE_DEFAULT:-1042}"
name="\${STUB_NAME_DEFAULT:-1.1.1042}"
if [[ "$apk" == *"without-fcm"* ]]; then
  code="\${STUB_CODE_WITHOUT_FCM:-$code}"
  name="\${STUB_NAME_WITHOUT_FCM:-$name}"
fi
printf "package: name='com.im.codes' versionCode='%s' versionName='%s' platformBuildVersionName='15' compileSdkVersion='36'\\n" "$code" "$name"
pad="uses-permission: name='android.permission.INTERNET' padding-long-line-to-exceed-64kb-pipe-buffer-0123456789abcdef0123456789abcdef"
for ((i = 0; i < 2500; i++)); do
  printf '%s-%d\\n' "$pad" "$i"
done
`,
        { mode: 0o755 },
      );
      const verifyBaseEnv = {
        ...process.env,
        ANDROID_HOME: sdkDir,
        ANDROID_TAG: 'v1',
        ANDROID_VERSION_CODE: '1042',
        ANDROID_VERSION_NAME: '1.1.1042',
      };
      const verifyOk = spawnSync('bash', ['-c', verifyApkStep!], {
        cwd: dir,
        encoding: 'utf8',
        env: verifyBaseEnv,
      });
      expect(verifyOk.status, `long aapt2 output must not fail with SIGPIPE: ${verifyOk.stderr}`).toBe(0);

      const verifyMismatchCode = spawnSync('bash', ['-c', verifyApkStep!], {
        cwd: dir,
        encoding: 'utf8',
        env: { ...verifyBaseEnv, STUB_CODE_WITHOUT_FCM: '2' },
      });
      expect(verifyMismatchCode.status).not.toBe(0);

      const verifyMismatchName = spawnSync('bash', ['-c', verifyApkStep!], {
        cwd: dir,
        encoding: 'utf8',
        env: { ...verifyBaseEnv, STUB_NAME_WITHOUT_FCM: '1.1' },
      });
      expect(verifyMismatchName.status).not.toBe(0);

      // Android R2 sync retry & --cache-control contract + baked CI versionCode/versionName override.
      const androidSyncFrag = 's3 sync dist-android-release s3://bucket123/releases/dev/android --delete';
      writeFileSync(awsLog, '');
      rmSync(stateFile, { force: true });
      const recoverAndroid = spawnSync('bash', ['-c', androidRun!], {
        cwd: dir,
        encoding: 'utf8',
        env: {
          ...baseEnv,
          FAIL_UNTIL_ATTEMPT: '1',
          ANDROID_VERSION_CODE: '1042',
          ANDROID_VERSION_NAME: '1.1.1042',
        },
      });
      expect(recoverAndroid.status, `android transient InvalidPart should recover: ${recoverAndroid.stderr}`).toBe(0);
      const recoverAndroidLines = readFileSync(awsLog, 'utf8').trim().split('\n');
      expect(recoverAndroidLines.filter((l) => l.includes(androidSyncFrag))).toHaveLength(2);
      expect(recoverAndroidLines.some((l) => l.includes(`--cache-control ${R2_MUTABLE_CACHE_CONTROL}`))).toBe(true);
      const androidLatest = JSON.parse(readFileSync(join(dir, 'dist-android-release/latest.json'), 'utf8')) as {
        version?: string;
        versionCode?: number;
      };
      expect(androidLatest.versionCode).toBe(1042);
      expect(androidLatest.version).toBe('1.1.1042');

      writeFileSync(awsLog, '');
      rmSync(stateFile, { force: true });
      const invalidAndroid = spawnSync('bash', ['-c', androidRun!], {
        cwd: dir,
        encoding: 'utf8',
        env: {
          ...baseEnv,
          FAIL_UNTIL_ATTEMPT: '0',
          ANDROID_VERSION_CODE: '0',
          ANDROID_VERSION_NAME: '1.1.0',
        },
      });
      expect(invalidAndroid.status).not.toBe(0);

      writeFileSync(awsLog, '');
      rmSync(stateFile, { force: true });
      const failAndroid = spawnSync('bash', ['-c', androidRun!], {
        cwd: dir,
        encoding: 'utf8',
        env: { ...baseEnv, FAIL_UNTIL_ATTEMPT: '99' },
      });
      expect(failAndroid.status).not.toBe(0);
      expect(readFileSync(awsLog, 'utf8').trim().split('\n').filter((l) => l.includes(androidSyncFrag))).toHaveLength(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('stages Linux remote-desktop worker and deterministic macOS component-set archives into release-artifacts-manifest.json', () => {
    const dir = mkdtempSync(join(tmpdir(), 'imcodes-rd-manifest-'));
    const stageDir = join(dir, 'stage');
    const artifactsDir = join(dir, 'artifacts');
    try {
      const ver = '2026.11.7088-dev.6988';
      const linuxDir = join(artifactsDir, 'remote-desktop-worker', 'linux-x64');
      mkdirSync(linuxDir, { recursive: true });
      const linuxBin = Buffer.from('linux-rd-worker-binary');
      writeFileSync(join(linuxDir, 'imcodes-linux-remote-desktop-worker'), linuxBin);
      writeFileSync(join(linuxDir, 'imcodes-linux-remote-desktop-worker.manifest.json'), JSON.stringify({
        schemaVersion: 1,
        build: { version: ver },
        artifact: {
          fileName: 'imcodes-linux-remote-desktop-worker',
          size: linuxBin.length,
          sha256: createHash('sha256').update(linuxBin).digest('hex'),
        },
      }));

      for (const arch of ['arm64', 'x64'] as const) {
        const macDir = join(artifactsDir, 'remote-desktop-worker', `darwin-${arch}`);
        mkdirSync(macDir, { recursive: true });
        const compEntries: Record<string, { fileName: string; size: number; sha256: string }> = {};
        const compSpecs = [
          ['worker', 'imcodes-remote-desktop-worker'],
          ['launchAgent', 'imcodes-remote-desktop-launch-agent'],
          ['disclosure', 'imcodes-remote-desktop-disclosure'],
          ['virtualDisplayHelper', 'imcodes-virtual-display-helper'],
        ] as const;
        for (const [kind, fileName] of compSpecs) {
          const bytes = Buffer.from(`${arch}-${kind}-payload`);
          writeFileSync(join(macDir, fileName), bytes);
          compEntries[kind] = {
            fileName,
            size: bytes.length,
            sha256: createHash('sha256').update(bytes).digest('hex'),
          };
        }
        writeFileSync(join(macDir, 'imcodes-remote-desktop.manifest.json'), JSON.stringify({
          manifestVersion: 4,
          artifactKind: 'macos-component-set',
          workerVersion: ver,
          os: 'darwin',
          arch,
          components: compEntries,
        }));
      }

      const { manifest } = generateControlledNodeReleaseManifest({
        artifactsDir,
        version: ver,
        stageDir,
      });

      const linuxEntry = manifest.artifacts['remote-desktop-worker:linux:x64'];
      expect(linuxEntry).toBeDefined();
      expect(linuxEntry.assetFilename).toBe('imcodes-linux-remote-desktop-worker-linux-x64');
      expect(linuxEntry.version).toBe(ver);
      expect(readFileSync(join(stageDir, linuxEntry.assetFilename))).toEqual(linuxBin);

      const linuxManEntry = manifest.artifacts['remote-desktop-worker-manifest:linux:x64'];
      expect(linuxManEntry).toBeDefined();
      expect(linuxManEntry.assetFilename).toBe('imcodes-linux-remote-desktop-worker-linux-x64.manifest.json');

      for (const arch of ['arm64', 'x64'] as const) {
        const setEntry = manifest.artifacts[`remote-desktop-macos-component-set:mac:${arch}`];
        expect(setEntry).toBeDefined();
        expect(setEntry.assetFilename).toBe(`imcodes-remote-desktop-darwin-${arch}.set`);
        expect(setEntry.version).toBe(ver);
        const stagedBytes = readFileSync(join(stageDir, setEntry.assetFilename));
        expect(stagedBytes.length).toBe(setEntry.sizeBytes);
        expect(createHash('sha256').update(stagedBytes).digest('hex')).toBe(setEntry.sha256);
        expect(stagedBytes.subarray(0, 24).toString('utf8')).toBe('IMCODES-MACOS-RD-SET-V1\n');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('signs, notarizes, verifies, and cleans up imcodes-edge-macos in CI and build-edge-node workflows', () => {
    const ciWorkflow = readFileSync('.github/workflows/ci.yml', 'utf8');
    const ciEdgeStart = ciWorkflow.indexOf('  controlled-node-edge-executables:');
    expect(ciEdgeStart).toBeGreaterThanOrEqual(0);
    const ciEdgeSection = ciWorkflow.slice(ciEdgeStart, ciWorkflow.indexOf('\n  controlled-node-release-manifest:', ciEdgeStart));

    const buildEdgeWorkflow = readFileSync('.github/workflows/build-edge-node.yml', 'utf8');
    const buildEdgeStart = buildEdgeWorkflow.indexOf('  build-edge:');
    expect(buildEdgeStart).toBeGreaterThanOrEqual(0);
    const buildEdgeSection = buildEdgeWorkflow.slice(buildEdgeStart);

    for (const [label, section] of [
      ['ci.yml#controlled-node-edge-executables', ciEdgeSection],
      ['build-edge-node.yml#build-edge', buildEdgeSection],
    ] as const) {
      const importIdentity = section.indexOf('node scripts/macos-release-signing.mjs import');
      const notaryKey = section.indexOf('IMCODES_MACOS_NOTARY_KEY_BASE64');
      const buildEdge = section.indexOf('node scripts/build-edge-node.mjs --target "${{ matrix.target }}" --out-dir dist-node-exe');
      const codesignVerify = section.indexOf('codesign --verify --strict --verbose=2 dist-node-exe/imcodes-edge-macos');
      const runsVersion = section.indexOf('./dist-node-exe/imcodes-edge-macos --version');
      const notarize = section.indexOf('node scripts/macos-release-signing.mjs notarize dist-node-exe/imcodes-edge-macos');
      const cleanupEdge = section.indexOf('node scripts/macos-release-signing.mjs cleanup');

      expect([importIdentity, notaryKey, buildEdge, codesignVerify, runsVersion, notarize, cleanupEdge].every((at) => at >= 0), label).toBe(true);
      expect(importIdentity, label).toBeLessThan(buildEdge);
      expect(notaryKey, label).toBeLessThan(buildEdge);
      expect(buildEdge, label).toBeLessThan(codesignVerify);
      expect(codesignVerify, label).toBeLessThan(runsVersion);
      expect(runsVersion, label).toBeLessThan(notarize);
      expect(notarize, label).toBeLessThan(cleanupEdge);
      expect(section, label).toContain("if: always() && runner.os == 'macOS'");
      expect(section, label).toContain("IMCODES_MACOS_NOTARY_KEY_PATH: ${{ env.IMCODES_MACOS_NOTARY_KEY_PATH || format('{0}/imcodes-macos-notary.p8', runner.temp) }}");
      const exportNotaryPathAt = section.indexOf('echo "IMCODES_MACOS_NOTARY_KEY_PATH=$KEY_PATH" >> "$GITHUB_ENV"');
      const decodeNotaryKeyAt = section.indexOf('base64 --decode > "$KEY_PATH"');
      expect(exportNotaryPathAt, label).toBeGreaterThanOrEqual(0);
      expect(decodeNotaryKeyAt, label).toBeGreaterThan(exportNotaryPathAt);
      expect(section, label).not.toContain('dist-node-exe/imcodes-macos-notary.p8');
    }

    expect(buildEdgeWorkflow).toContain('build_flags: --target macos --smoke');

    const buildEdgeScript = readFileSync('scripts/build-edge-node.mjs', 'utf8');
    expect(buildEdgeScript).toContain("if (spec.os === 'mac' && !smoke)");
    expect(buildEdgeScript).toContain('Release macos build requires valid 40-hex IMCODES_MACOS_SIGNING_IDENTITY');
    expect(buildEdgeScript).toMatch(/'--options',\s*'runtime'/);
    expect(buildEdgeScript).toContain("'--timestamp'");
    expect(buildEdgeScript).toContain("'--sign', '-'");
    expect(buildEdgeScript).toContain("'--verify', '--strict'");

    const edgeIntegration = readFileSync('test/node/edge-node.integration.test.ts', 'utf8');
    expect(edgeIntegration).toContain("hostKey === 'macos' && !process.env.IMCODES_MACOS_SIGNING_IDENTITY");
    const portForwardInterop = readFileSync('test/node/port-forward-edge-interop.integration.test.ts', 'utf8');
    expect(portForwardInterop).toContain("hostKey === 'macos' && !process.env.IMCODES_MACOS_SIGNING_IDENTITY");
  });

  it('skips unchanged controlled-node and Android APK builds safely via deterministic hash compare while guarding Docker', async () => {
    const workflow = parseYaml(readFileSync('.github/workflows/ci.yml', 'utf8')) as {
      jobs: {
        release_version: {
          outputs: Record<string, string>;
          steps: Array<{ id?: string; run?: string }>;
        };
        'controlled-node-executables': { if?: string };
        'controlled-node-compat-executable': { if?: string };
        'controlled-node-edge-executables': { if?: string };
        docker: {
          if?: string;
          steps: Array<{ name?: string; id?: string; if?: string; run?: string }>;
        };
        'publish-controlled-node-artifacts': {
          if?: string;
          needs?: string[];
          steps: Array<{ name?: string; id?: string; if?: string; run?: string }>;
        };
        'android-release': {
          if?: string;
          steps: Array<{ name?: string; run?: string }>;
        };
      };
    };

    for (const key of [
      'app_version',
      'controlled_node_matrix',
      'controlled_node_changed',
      'controlled_node_version',
      'controlled_node_commit',
      'controlled_node_input_hash',
      'controlled_node_bundle_url',
      'controlled_node_bundle_sha256',
      'android_changed',
      'android_input_hash',
    ]) {
      expect(workflow.jobs.release_version.outputs[key]).toBe(`\${{ steps.version.outputs.${key} }}`);
    }

    for (const nativeJob of [
      'controlled-node-executables',
      'controlled-node-compat-executable',
      'controlled-node-edge-executables',
    ] as const) {
      expect(workflow.jobs[nativeJob].if).toContain("needs.release_version.outputs.controlled_node_changed == 'true'");
    }

    const dockerIf = workflow.jobs.docker.if ?? '';
    expect(dockerIf).toContain('!cancelled()');
    for (const reqJob of [
      'lint',
      'typecheck',
      'secret-scan',
      'unit-tests',
      'macos-unit-tests',
      'windows-unit-tests',
      'windows-conpty-tests',
      'web-tests-unit',
      'web-tests-components',
      'web-chat-perf',
      'server-tests',
      'server-db-tests',
      'e2e-tests',
      'edge-node-tests',
      'release_version',
    ]) {
      expect(dockerIf).toContain(`needs.${reqJob}.result == 'success'`);
    }
    for (const optJob of [
      'controlled-node-executables',
      'controlled-node-compat-executable',
      'controlled-node-edge-executables',
    ]) {
      expect(dockerIf).toContain(
        `(needs.${optJob}.result == 'success' || (needs.release_version.outputs.controlled_node_changed == 'false' && needs.${optJob}.result == 'skipped'))`,
      );
    }

    const androidIf = workflow.jobs['android-release'].if ?? '';
    expect(androidIf).toContain("github.event_name == 'workflow_dispatch'");
    expect(androidIf).toContain("needs.release_version.outputs.android_changed == 'true'");
    expect(androidIf).not.toMatch(/github\.ref == 'refs\/heads\/master'\s*\|\|\s*github\.event_name/);

    const dockerSteps = workflow.jobs.docker.steps;
    expect(dockerSteps.find((s) => s.name === 'Package slim controlled-node image bundle')?.if)
      .toBe("needs.release_version.outputs.controlled_node_changed == 'true'");
    const restoreStep = dockerSteps.find((s) => s.name === 'Restore and verify cached controlled-node image bundle');
    expect(restoreStep?.if).toBe("needs.release_version.outputs.controlled_node_changed == 'false'");
    expect(restoreStep?.run).toContain('node scripts/controlled-node-image-bundle.mjs restore');
    expect(restoreStep?.run).toContain('GITHUB_SHA="$CONTROLLED_NODE_COMMIT"');
    expect(restoreStep?.run).toContain('node scripts/node-exe-artifacts.mjs verify-set server/controlled-node-artifacts');
    expect(restoreStep?.run).toContain('node scripts/remote-desktop-worker-artifacts.mjs verify');
    expect(restoreStep?.run).toContain('node scripts/daemon-runtime-artifacts.mjs verify');
    expect(restoreStep?.run).toContain('--manifest-only');
    expect(restoreStep?.run).toContain('node scripts/controlled-node-image-bundle.mjs verify-restored');

    const publishArtifactsSteps = workflow.jobs['publish-controlled-node-artifacts'].steps;
    expect(workflow.jobs['publish-controlled-node-artifacts'].needs).not.toContain('docker');
    expect(workflow.jobs['publish-controlled-node-artifacts'].needs).toEqual(
      expect.arrayContaining([
        'lint',
        'typecheck',
        'secret-scan',
        'unit-tests',
        'windows-unit-tests',
        'windows-conpty-tests',
        'web-tests-unit',
        'web-tests-components',
        'web-chat-perf',
        'server-tests',
        'server-db-tests',
        'e2e-tests',
        'edge-node-tests',
        'release_version',
        'controlled-node-executables',
        'controlled-node-compat-executable',
        'controlled-node-edge-executables',
      ]),
    );
    const pubArtifactsIf = workflow.jobs['publish-controlled-node-artifacts'].if ?? '';
    expect(pubArtifactsIf).toContain("needs.release_version.outputs.controlled_node_changed == 'true'");
    expect(pubArtifactsIf).toContain('!cancelled()');
    for (const reqJob of ['lint', 'typecheck', 'secret-scan', 'unit-tests', 'release_version', 'controlled-node-executables', 'controlled-node-compat-executable', 'controlled-node-edge-executables']) {
      expect(pubArtifactsIf).toContain(`needs.${reqJob}.result == 'success'`);
    }
    for (const gatedJob of ['windows-unit-tests', 'windows-conpty-tests', 'web-tests-unit', 'web-tests-components', 'web-chat-perf', 'server-tests', 'server-db-tests', 'e2e-tests', 'edge-node-tests']) {
      expect(pubArtifactsIf).toContain(`needs.${gatedJob}.result == 'success'`);
    }
    const r2UploadStep = publishArtifactsSteps.find((s) => s.name === 'Sync controlled-node artifacts to R2 (optional)');
    expect(r2UploadStep?.if).toBe("${{ success() && needs.release_version.outputs.controlled_node_changed == 'true' }}");
    const metaUploadStep = publishArtifactsSteps.find((s) => s.name === 'Upload controlled-node slim image bundle and metadata to R2 (optional)');
    expect(metaUploadStep?.if).toBe("${{ success() && needs.release_version.outputs.controlled_node_changed == 'true' && steps.controlled_node_r2.outcome == 'success' }}");
    expect(metaUploadStep?.run).toContain('controlled-node-image-bundle.tar.gz');
    expect(metaUploadStep?.run).toContain('controlled-node-meta.json');

    const ghReleaseStep = publishArtifactsSteps.find((s) => s.name === 'Publish controlled-node artifacts GitHub Release');
    const ghAssetStep = publishArtifactsSteps.find((s) => s.name === 'Upload and verify controlled-node GitHub Release assets');
    const evaluatePublishPlan = (opts: {
      cancelled: boolean;
      upstreamSuccess: boolean;
      changed: 'true' | 'false';
      r2ExecutionOutcome?: 'success' | 'failure';
      ghReleaseExecutionOutcome?: 'success' | 'failure';
    }) => {
      const r2Condition = !opts.cancelled && opts.upstreamSuccess && opts.changed === 'true';
      expect(r2UploadStep?.if).toBe("${{ success() && needs.release_version.outputs.controlled_node_changed == 'true' }}");
      const r2Outcome = r2Condition ? (opts.r2ExecutionOutcome ?? 'success') : 'skipped';

      const metaCondition = !opts.cancelled && opts.upstreamSuccess && r2Outcome !== 'failure' && opts.changed === 'true' && r2Outcome === 'success';
      expect(metaUploadStep?.if).toBe("${{ success() && needs.release_version.outputs.controlled_node_changed == 'true' && steps.controlled_node_r2.outcome == 'success' }}");

      const ghCondition = !opts.cancelled && opts.changed === 'true' && (r2Outcome === 'success' || r2Outcome === 'failure');
      expect(ghReleaseStep?.if).toBe("${{ !cancelled() && needs.release_version.outputs.controlled_node_changed == 'true' && (steps.controlled_node_r2.outcome == 'success' || steps.controlled_node_r2.outcome == 'failure') }}");
      const ghOutcome = ghCondition ? (opts.ghReleaseExecutionOutcome ?? 'success') : 'skipped';

      const assetCondition = !opts.cancelled && ghOutcome === 'success';
      expect(ghAssetStep?.if).toBe("${{ !cancelled() && steps.controlled_node_release.outcome == 'success' }}");
      return { r2Runs: r2Condition, metaRuns: metaCondition, ghRuns: ghCondition, assetsRun: assetCondition };
    };

    // Upstream Docker smoke/push failure blocks R2, meta, and GitHub Release
    expect(evaluatePublishPlan({ cancelled: false, upstreamSuccess: false, changed: 'true' }))
      .toEqual({ r2Runs: false, metaRuns: false, ghRuns: false, assetsRun: false });
    // Normal changed build publishes R2 -> meta -> GitHub Release
    expect(evaluatePublishPlan({ cancelled: false, upstreamSuccess: true, changed: 'true', r2ExecutionOutcome: 'success' }))
      .toEqual({ r2Runs: true, metaRuns: true, ghRuns: true, assetsRun: true });
    // R2 failure skips meta upload but still attempts independent GitHub Release
    expect(evaluatePublishPlan({ cancelled: false, upstreamSuccess: true, changed: 'true', r2ExecutionOutcome: 'failure' }))
      .toEqual({ r2Runs: true, metaRuns: false, ghRuns: true, assetsRun: true });
    // Unchanged controlled-node skips all publishing steps
    expect(evaluatePublishPlan({ cancelled: false, upstreamSuccess: true, changed: 'false' }))
      .toEqual({ r2Runs: false, metaRuns: false, ghRuns: false, assetsRun: false });

    const smokeStep = dockerSteps.find((s) => s.name === 'Container startup smoke test');
    expect(smokeStep?.run).toContain('needs.release_version.outputs.controlled_node_version');
    expect(smokeStep?.run).toContain('needs.release_version.outputs.controlled_node_commit');
    expect(smokeStep?.run).toContain('-e GITHUB_SHA="${{ needs.release_version.outputs.controlled_node_commit }}"');

    const versionStep = workflow.jobs.release_version.steps.find((s) => s.id === 'version');
    expect(versionStep?.run).toBeTruthy();

    const localCtrlHash = computeControlledNodeInputsHash();
    const localAndroidHash = computeAndroidInputsHash();
    const remoteVersion = '2026.12.9123-dev.55';
    const remoteCommit = 'd'.repeat(40);
    const remoteBundleSha = 'e'.repeat(64);

    const server = createServer((req, res) => {
      if (req.url === '/dev/meta/controlled-node-meta.json' || req.url === '/master/meta/controlled-node-meta.json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          schemaVersion: 1,
          inputHash: localCtrlHash,
          version: req.url.startsWith('/dev/') ? remoteVersion : '2026.12.9123',
          sourceCommit: remoteCommit,
          bundleFilename: 'controlled-node-image-bundle.tar.gz',
          bundleSha256: remoteBundleSha,
          bundleSizeBytes: 98765,
        }));
        return;
      }
      if (req.url === '/dev/android/latest.json' || req.url === '/master/android/latest.json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          schemaVersion: 1,
          tag: 'android-v1.0.0',
          version: '1.0.0',
          inputHash: localAndroidHash,
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolvePromise) => server.listen(0, '127.0.0.1', () => resolvePromise()));
    const addr = server.address();
    const baseUrl = typeof addr === 'object' && addr ? `http://127.0.0.1:${addr.port}` : '';

    const tmpRoot = mkdtempSync(join(tmpdir(), 'imcodes-ci-hash-step-'));
    try {
      const runVersion = async (extraEnv: Record<string, string>) => {
        const outFile = join(tmpRoot, `out-${Math.random().toString(36).slice(2)}.txt`);
        writeFileSync(outFile, '');
        await execFile('bash', ['--noprofile', '--norc', '-c', versionStep!.run!], {
          env: {
            ...process.env,
            GITHUB_RUN_NUMBER: '77',
            GITHUB_SHA: 'a'.repeat(40),
            GITHUB_OUTPUT: outFile,
            ...extraEnv,
          },
        });
        const entries: Record<string, string> = {};
        for (const line of readFileSync(outFile, 'utf8').trim().split('\n')) {
          const eq = line.indexOf('=');
          if (eq > 0) entries[line.slice(0, eq)] = line.slice(eq + 1);
        }
        return entries;
      };

      // Matching remote hashes on both dev and master yield changed=false + remote version/commit reuse
      for (const [ref, ch] of [['refs/heads/dev', 'dev'], ['refs/heads/master', 'master']] as const) {
        const res = await runVersion({
          GITHUB_REF: ref,
          GITHUB_EVENT_NAME: 'push',
          CONTROLLED_NODE_COMPARE_URL_OVERRIDE: `${baseUrl}/${ch}/meta/controlled-node-meta.json`,
          ANDROID_COMPARE_URL_OVERRIDE: `${baseUrl}/${ch}/android/latest.json`,
        });
        expect(res.controlled_node_changed).toBe('false');
        expect(res.controlled_node_version).toBe(ch === 'dev' ? remoteVersion : '2026.12.9123');
        expect(res.controlled_node_commit).toBe(remoteCommit);
        expect(res.controlled_node_bundle_url).toBe(`${baseUrl}/${ch}/meta/controlled-node-image-bundle.tar.gz`);
        expect(res.controlled_node_bundle_sha256).toBe(remoteBundleSha);
        expect(res.controlled_node_input_hash).toBe(localCtrlHash);
        expect(res.android_changed).toBe('false');
        expect(res.android_input_hash).toBe(localAndroidHash);
      }

      // workflow_dispatch and refs/heads/main force rebuild even if remote hashes match
      for (const [ref, eventName] of [['refs/heads/master', 'workflow_dispatch'], ['refs/heads/main', 'push']] as const) {
        const res = await runVersion({
          GITHUB_REF: ref,
          GITHUB_EVENT_NAME: eventName,
          CONTROLLED_NODE_COMPARE_URL_OVERRIDE: `${baseUrl}/master/meta/controlled-node-meta.json`,
          ANDROID_COMPARE_URL_OVERRIDE: `${baseUrl}/master/android/latest.json`,
        });
        expect(res.controlled_node_changed).toBe('true');
        expect(res.controlled_node_version).toBe(res.app_version);
        expect(res.controlled_node_commit).toBe('a'.repeat(40));
        expect(res.android_changed).toBe('true');
      }

      // Sync Android APKs step includes inputHash in latest.json when ANDROID_INPUT_HASH is set
      const androidRun = workflow.jobs['android-release'].steps.find((s) => s.name === 'Sync Android APKs to R2 (optional)')?.run;
      expect(androidRun).toContain('ANDROID_INPUT_HASH');
      expect(androidRun).toContain('inputHash');
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
      await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
    }
  });

  it('packages, verifies SHA-256 + safe entries, restores +x bits, and blocks tampered/unsafe tarballs in controlled-node-image-bundle', () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'imcodes-bundle-test-'));
    try {
      const srcDir = join(tmpRoot, 'src-artifacts');
      const outDir = join(tmpRoot, 'restored-artifacts');
      mkdirSync(join(srcDir, 'daemon-runtime'), { recursive: true });
      mkdirSync(join(srcDir, 'installers'), { recursive: true });
      const binPath = join(srcDir, 'imcodes-node-linux');
      writeFileSync(binPath, '#!/bin/sh\necho hi\n');
      chmodSync(binPath, 0o644);
      writeFileSync(join(srcDir, 'release-provenance.json'), '{"schemaVersion":1}\n');
      writeFileSync(join(srcDir, 'daemon-runtime', 'daemon-runtime-linux-x64.manifest.json'), '{}');
      writeFileSync(join(srcDir, 'daemon-runtime', 'daemon-runtime-linux-x64.tar.gz'), 'huge-archive');
      writeFileSync(join(srcDir, 'installers', 'desktop.pkg'), 'huge-installer');

      const bundleFile = join(tmpRoot, 'controlled-node-image-bundle.tar.gz');
      const packaged = packageControlledNodeImageBundle({ artifactsDir: srcDir, outFile: bundleFile });
      expect(packaged.sizeBytes).toBeGreaterThan(0);
      expect(packaged.sha256).toMatch(/^[0-9a-f]{64}$/);

      // Valid restore succeeds, drops installers & daemon-runtime archives, and sets +x on binaries (not JSON)
      restoreControlledNodeImageBundle({
        bundlePath: bundleFile,
        expectedSha256: packaged.sha256,
        artifactsDir: outDir,
      });
      expect(existsSync(join(outDir, 'imcodes-node-linux'))).toBe(true);
      expect(existsSync(join(outDir, 'daemon-runtime', 'daemon-runtime-linux-x64.manifest.json'))).toBe(true);
      expect(existsSync(join(outDir, 'installers'))).toBe(false);
      expect(existsSync(join(outDir, 'daemon-runtime', 'daemon-runtime-linux-x64.tar.gz'))).toBe(false);
      expect(statSync(join(outDir, 'imcodes-node-linux')).mode & 0o111).not.toBe(0);
      expect(statSync(join(outDir, 'release-provenance.json')).mode & 0o111).toBe(0);

      // SHA-256 mismatch fails closed BEFORE extraction
      expect(() =>
        restoreControlledNodeImageBundle({
          bundlePath: bundleFile,
          expectedSha256: '0'.repeat(64),
          artifactsDir: join(tmpRoot, 'never-created'),
        }),
      ).toThrow(/bundle_sha256_mismatch/);
      expect(existsSync(join(tmpRoot, 'never-created'))).toBe(false);

      // Symlink tar archive fails closed
      const evilSrc = join(tmpRoot, 'evil-src');
      mkdirSync(evilSrc, { recursive: true });
      symlinkSync('/etc/passwd', join(evilSrc, 'leak'));
      const evilTar = join(tmpRoot, 'evil-symlink.tar.gz');
      execFileSync('tar', ['-czf', evilTar, '-C', evilSrc, '.']);
      const evilSha = createHash('sha256').update(readFileSync(evilTar)).digest('hex');
      expect(() =>
        restoreControlledNodeImageBundle({
          bundlePath: evilTar,
          expectedSha256: evilSha,
          artifactsDir: join(tmpRoot, 'never-evil'),
        }),
      ).toThrow(/unsafe_tar_entry_type/);
      expect(existsSync(join(tmpRoot, 'never-evil'))).toBe(false);

      // Tar flavor detection and GNU vs BSD (macOS bsdtar) package flag selection
      expect(isGnuTar({ versionOutput: 'tar (GNU tar) 1.35\n' })).toBe(true);
      expect(isGnuTar({ versionOutput: 'bsdtar 3.5.3 - libarchive 3.5.3 zlib/1.2.12\n' })).toBe(false);

      const gnuArgs = buildPackageTarArgs({ artifactsDir: srcDir, outFile: bundleFile, gnuTar: true });
      expect(gnuArgs).toEqual([
        '--sort=name',
        '--owner=0',
        '--group=0',
        '--numeric-owner',
        '--exclude=installers',
        '--exclude=installers/*',
        '--exclude=windows-transition',
        '--exclude=windows-transition/*',
        '--exclude=daemon-runtime/*.tar.gz',
        '--exclude=daemon-runtime/*.zip',
        '-czf',
        bundleFile,
        '-C',
        srcDir,
        '.',
      ]);

      const bsdArgs = buildPackageTarArgs({ artifactsDir: srcDir, outFile: bundleFile, gnuTar: false });
      expect(bsdArgs).toEqual([
        '--uid',
        '0',
        '--gid',
        '0',
        '--numeric-owner',
        '--no-mac-metadata',
        '--exclude=installers',
        '--exclude=installers/*',
        '--exclude=windows-transition',
        '--exclude=windows-transition/*',
        '--exclude=daemon-runtime/*.tar.gz',
        '--exclude=daemon-runtime/*.zip',
        '-czf',
        bundleFile,
        '-C',
        srcDir,
        '.',
      ]);
      expect(bsdArgs).not.toContain('--sort=name');
      expect(bsdArgs).not.toContain('--owner=0');
      expect(bsdArgs).not.toContain('--group=0');

      if (process.platform === 'linux' && existsSync('/usr/bin/tar')) {
        const shimBin = join(tmpRoot, 'bsdtar-shim-bin');
        const shimScript = join(tmpRoot, 'bsdtar-shim.cjs');
        const shimLog = join(tmpRoot, 'bsdtar-invocations.jsonl');
        const shimOutDir = join(tmpRoot, 'bsdtar-restored');
        const shimBundle = join(tmpRoot, 'bsdtar-bundle.tar.gz');
        mkdirSync(shimBin, { recursive: true });
        writeFileSync(
          shimScript,
          `const { appendFileSync } = require('node:fs');
const { execFileSync } = require('node:child_process');
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(shimLog)}, JSON.stringify(args) + '\\n');
if (args[0] === '--version') {
  process.stdout.write('bsdtar 3.5.3 - libarchive 3.5.3 zlib/1.2.12\\n');
  process.exit(0);
}
for (const arg of args) {
  if (arg.startsWith('--sort=') || arg.startsWith('--owner=') || arg.startsWith('--group=')) {
    process.stderr.write('bsdtar: Option ' + arg + ' is not supported\\n');
    process.exit(1);
  }
}
const mapped = [];
for (const arg of args) {
  if (arg === '--no-mac-metadata') continue;
  if (arg === '--uid') { mapped.push('--owner'); continue; }
  if (arg === '--gid') { mapped.push('--group'); continue; }
  mapped.push(arg);
}
const res = execFileSync('/usr/bin/tar', mapped, { encoding: 'utf8' });
process.stdout.write(res);
`,
        );
        writeFileSync(
          join(shimBin, 'tar'),
          `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(shimScript)} "$@"\n`,
          { mode: 0o755 },
        );
        const shimEnv = { ...process.env, PATH: `${shimBin}:${process.env.PATH ?? ''}` };
        const pkgOut = JSON.parse(
          execFileSync(
            process.execPath,
            ['scripts/controlled-node-image-bundle.mjs', 'package', '--artifacts-dir', srcDir, '--out', shimBundle],
            { env: shimEnv, encoding: 'utf8' },
          ),
        ) as { sha256: string };
        execFileSync(
          process.execPath,
          [
            'scripts/controlled-node-image-bundle.mjs',
            'restore',
            '--bundle',
            shimBundle,
            '--expected-sha256',
            pkgOut.sha256,
            '--artifacts-dir',
            shimOutDir,
          ],
          { env: shimEnv, encoding: 'utf8' },
        );
        expect(existsSync(join(shimOutDir, 'installers'))).toBe(false);
        expect(existsSync(join(shimOutDir, 'daemon-runtime', 'daemon-runtime-linux-x64.tar.gz'))).toBe(false);
        expect(existsSync(join(shimOutDir, 'imcodes-node-linux'))).toBe(true);
        const loggedCalls = readFileSync(shimLog, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as string[]);
        expect(loggedCalls[0]).toEqual(['--version']);
        expect(loggedCalls[1]).toEqual(
          expect.arrayContaining(['--uid', '0', '--gid', '0', '--numeric-owner', '--no-mac-metadata', '-czf']),
        );
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('round-trips a realistic slim bundle through package, restore, manifest-only daemon-runtime verify, and verify-restored', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'imcodes-slim-reuse-e2e-'));
    try {
      const srcDir = join(tmpRoot, 'src-artifacts');
      const outDir = join(tmpRoot, 'restored-artifacts');
      mkdirSync(join(srcDir, 'daemon-runtime'), { recursive: true });
      mkdirSync(join(srcDir, 'installers'), { recursive: true });

      const version = '2026.12.9123-dev.4';
      const commit = 'b'.repeat(40);
      const runnerCommit = 'c'.repeat(40);
      const shaHex = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');

      const targets = [
        { target: 'linux-x64', os: 'linux', arch: 'x64', normOs: 'linux', ext: 'tar.gz', nodeRel: 'bin/node' },
        { target: 'darwin-arm64', os: 'darwin', arch: 'arm64', normOs: 'mac', ext: 'tar.gz', nodeRel: 'bin/node' },
        { target: 'darwin-x64', os: 'darwin', arch: 'x64', normOs: 'mac', ext: 'tar.gz', nodeRel: 'bin/node' },
        { target: 'win32-x64', os: 'win32', arch: 'x64', normOs: 'win', ext: 'zip', nodeRel: 'node.exe' },
      ] as const;

      const desktopTargets: Record<string, unknown> = {};
      const raArtifacts: Record<string, unknown> = {};
      const manifestFiles: Array<{ path: string; sha256: string }> = [];

      // Minimal valid controlled-node executable + manifest for verify-set with overridden GITHUB_SHA
      const nodeBinPath = join(srcDir, 'imcodes-node-linux');
      const nodeBytes = Buffer.from('#!/bin/sh\necho node\n');
      writeFileSync(nodeBinPath, nodeBytes);
      const helperPath = join(srcDir, 'computer-use-helper', 'linux-x64', 'open-computer-use');
      mkdirSync(join(helperPath, '..'), { recursive: true });
      writeFileSync(helperPath, 'helper-bin');
      const nodeManifest = {
        schemaVersion: 1,
        artifact: { fileName: 'imcodes-node-linux', os: 'linux', arch: 'x64', size: nodeBytes.length, sha256: shaHex(nodeBytes) },
        computerUseHelper: {
          relativePath: 'computer-use-helper/linux-x64/open-computer-use',
          size: Buffer.byteLength('helper-bin'),
          sha256: shaHex('helper-bin'),
        },
        toolchain: {
          nodeVersion: 'v24.16.0',
          nodeArchive: 'node-v24.16.0-linux-x64.tar.gz',
          nodeArchiveSha256: 'd'.repeat(64),
          postjectVersion: '1.0.0-alpha.6',
        },
        build: { commit, version },
      };
      const nodeManifestPath = join(srcDir, 'imcodes-node-linux.manifest.json');
      writeFileSync(nodeManifestPath, `${JSON.stringify(nodeManifest, null, 2)}\n`);
      manifestFiles.push({ path: 'imcodes-node-linux.manifest.json', sha256: shaHex(readFileSync(nodeManifestPath)) });

      for (const t of targets) {
        const drArchiveName = `daemon-runtime-${t.target}.${t.ext}`;
        const drArchiveBytes = Buffer.from(`fake-archive-${t.target}`);
        writeFileSync(join(srcDir, 'daemon-runtime', drArchiveName), drArchiveBytes);

        const drManifest = {
          schemaVersion: 1,
          artifact: {
            fileName: drArchiveName,
            format: t.ext,
            os: t.os,
            arch: t.arch,
            size: drArchiveBytes.length,
            sha256: shaHex(drArchiveBytes),
          },
          entrypoint: { node: t.nodeRel, script: 'package/dist/src/index.js' },
          toolchain: {
            nodeVersion: 'v24.16.0',
            nodeProvider: 'official-node',
            nodeArchive: `node-v24.16.0-${t.target}.${t.ext}`,
            nodeArchiveSha256: 'a'.repeat(64),
          },
          build: { commit, version },
          totalUncompressedBytes: 20,
          fileCount: 2,
          files: [
            { path: t.nodeRel, size: 10, sha256: '1'.repeat(64), executable: true },
            { path: 'package/dist/src/index.js', size: 10, sha256: '2'.repeat(64), executable: false },
          ],
        };
        const drManifestRel = `daemon-runtime/daemon-runtime-${t.target}.manifest.json`;
        const drManifestPath = join(srcDir, drManifestRel);
        writeFileSync(drManifestPath, `${JSON.stringify(drManifest, null, 2)}\n`);
        const drManifestBytes = readFileSync(drManifestPath);
        const drManifestSha = shaHex(drManifestBytes);
        manifestFiles.push({ path: drManifestRel, sha256: drManifestSha });

        const installerSpec = t.target === 'linux-x64'
          ? { kind: 'deb', fileName: `imcodes-desktop-${version}-linux-amd64.deb` }
          : t.target === 'win32-x64'
            ? { kind: 'exe', fileName: `imcodes-desktop-${version}-win32-x64.exe` }
            : { kind: 'pkg', fileName: `imcodes-desktop-${version}-${t.target}.pkg` };
        const installerPath = join(srcDir, 'installers', installerSpec.fileName);
        const installerBytes = Buffer.from(`installer-payload-${t.target}`);
        writeFileSync(installerPath, installerBytes);
        const installerManifestName = `${installerSpec.fileName}.manifest.json`;
        const installerManifestRel = `installers/${installerManifestName}`;
        const installerManifestPath = join(srcDir, installerManifestRel);
        writeFileSync(installerManifestPath, `${JSON.stringify({
          schemaVersion: 1,
          artifact: {
            kind: installerSpec.kind,
            fileName: installerSpec.fileName,
            os: t.os,
            arch: t.arch,
            size: installerBytes.length,
            sha256: shaHex(installerBytes),
          },
          build: { commit, version },
        }, null, 2)}\n`);
        manifestFiles.push({ path: installerManifestRel, sha256: shaHex(readFileSync(installerManifestPath)) });

        const targetBundle = {
          target: t.target,
          os: t.os,
          arch: t.arch,
          components: {
            'daemon-runtime': {
              component: 'daemon-runtime',
              version,
              fileName: drArchiveName,
              relativePath: `daemon-runtime/${drArchiveName}`,
              sha256: drManifest.artifact.sha256,
              sizeBytes: drArchiveBytes.length,
              manifestFileName: `daemon-runtime-${t.target}.manifest.json`,
              manifestSha256: drManifestSha,
              compat: { os: t.os, arch: t.arch, nodeVersion: 'v24.16.0' },
            },
          },
          installers: [
            {
              kind: installerSpec.kind,
              fileName: installerSpec.fileName,
              relativePath: `installers/${installerSpec.fileName}`,
              sha256: shaHex(installerBytes),
              sizeBytes: installerBytes.length,
              version,
              manifestFileName: installerManifestName,
            },
          ],
        };
        desktopTargets[t.target] = targetBundle;

        const targetReleaseFile = `desktop-release-${t.target}.manifest.json`;
        const targetReleasePath = join(srcDir, targetReleaseFile);
        writeFileSync(targetReleasePath, `${JSON.stringify({
          schemaVersion: 1,
          releaseVersion: version,
          gitSha: commit,
          generatedAt: '2026-12-09T00:00:00.000Z',
          targets: { [t.target]: targetBundle },
        }, null, 2)}\n`);
        const targetReleaseBytes = readFileSync(targetReleasePath);
        manifestFiles.push({ path: targetReleaseFile, sha256: shaHex(targetReleaseBytes) });

        raArtifacts[`daemon-runtime:${t.normOs}:${t.arch}`] = {
          asset: 'daemon-runtime',
          assetFilename: drArchiveName,
          sha256: drManifest.artifact.sha256,
          sizeBytes: drArchiveBytes.length,
          version,
          os: t.normOs,
          arch: t.arch,
        };
        raArtifacts[`daemon-runtime-manifest:${t.normOs}:${t.arch}`] = {
          asset: 'daemon-runtime-manifest',
          assetFilename: `daemon-runtime-${t.target}.manifest.json`,
          sha256: drManifestSha,
          sizeBytes: drManifestBytes.length,
          version,
          os: t.normOs,
          arch: t.arch,
        };
        raArtifacts[`desktop-release-manifest:${t.normOs}:${t.arch}`] = {
          asset: 'desktop-release-manifest',
          assetFilename: targetReleaseFile,
          sha256: shaHex(targetReleaseBytes),
          sizeBytes: targetReleaseBytes.length,
          version,
          os: t.normOs,
          arch: t.arch,
        };
      }

      manifestFiles.sort((a, b) => a.path.localeCompare(b.path));
      writeFileSync(join(srcDir, 'release-provenance.json'), `${JSON.stringify({
        schemaVersion: 1,
        sourceCommit: commit,
        appVersion: version,
        manifestFiles,
      }, null, 2)}\n`);

      const mergedReleasePath = join(srcDir, 'desktop-release.manifest.json');
      writeFileSync(mergedReleasePath, `${JSON.stringify({
        schemaVersion: 1,
        releaseVersion: version,
        gitSha: commit,
        generatedAt: '2026-12-09T00:00:00.000Z',
        targets: desktopTargets,
      }, null, 2)}\n`);
      const mergedBytes = readFileSync(mergedReleasePath);
      raArtifacts['desktop-release-manifest'] = {
        asset: 'desktop-release-manifest',
        assetFilename: 'desktop-release.manifest.json',
        sha256: shaHex(mergedBytes),
        sizeBytes: mergedBytes.length,
        version,
      };
      writeFileSync(join(srcDir, 'release-artifacts-manifest.json'), `${JSON.stringify({
        schemaVersion: 1,
        version,
        generatedAt: '2026-12-09T00:00:00.000Z',
        artifacts: raArtifacts,
      }, null, 2)}\n`);

      const bundleFile = join(tmpRoot, 'controlled-node-image-bundle.tar.gz');
      const packaged = packageControlledNodeImageBundle({ artifactsDir: srcDir, outFile: bundleFile });
      restoreControlledNodeImageBundle({ bundlePath: bundleFile, expectedSha256: packaged.sha256, artifactsDir: outDir });

      // Archives & installers were excluded from the slim bundle
      expect(existsSync(join(outDir, 'installers'))).toBe(false);
      for (const t of targets) {
        expect(existsSync(join(outDir, 'daemon-runtime', `daemon-runtime-${t.target}.${t.ext}`))).toBe(false);
      }

      // 1. node-exe verify-set succeeds when runner GITHUB_SHA is overridden to CONTROLLED_NODE_COMMIT (and fails otherwise)
      expect(() =>
        execFileSync(
          process.execPath,
          ['scripts/node-exe-artifacts.mjs', 'verify-set', outDir, 'imcodes-node-linux'],
          { env: { ...process.env, GITHUB_SHA: runnerCommit, IMCODES_BUILD_VERSION: version }, stdio: 'pipe' },
        ),
      ).toThrow();
      execFileSync(
        process.execPath,
        ['scripts/node-exe-artifacts.mjs', 'verify-set', outDir, 'imcodes-node-linux'],
        { env: { ...process.env, GITHUB_SHA: commit, IMCODES_BUILD_VERSION: version }, stdio: 'pipe' },
      );

      // 2. daemon-runtime verify --manifest-only succeeds for all 4 slim manifests without archives
      for (const t of targets) {
        execFileSync(
          process.execPath,
          [
            'scripts/daemon-runtime-artifacts.mjs',
            'verify',
            join(outDir, 'daemon-runtime', `daemon-runtime-${t.target}.manifest.json`),
            '--expected-version',
            version,
            '--expected-commit',
            commit,
            '--os',
            t.os,
            '--arch',
            t.arch,
            '--manifest-only',
          ],
          { stdio: 'pipe' },
        );
      }

      // 3. verify-restored CLI + API pass on valid restored slim bundle
      await expect(verifyRestoredControlledNodeBundle({
        artifactsDir: outDir,
        expectedVersion: version,
        expectedCommit: commit,
      })).resolves.toMatchObject({ version, commit });
      execFileSync(
        process.execPath,
        [
          'scripts/controlled-node-image-bundle.mjs',
          'verify-restored',
          '--artifacts-dir',
          outDir,
          '--expected-version',
          version,
          '--expected-commit',
          commit,
        ],
        { stdio: 'pipe' },
      );

      // Mismatched version or commit fails closed
      await expect(verifyRestoredControlledNodeBundle({
        artifactsDir: outDir,
        expectedVersion: '2026.12.9999',
        expectedCommit: commit,
      })).rejects.toThrow(/mismatch/);
      await expect(verifyRestoredControlledNodeBundle({
        artifactsDir: outDir,
        expectedVersion: version,
        expectedCommit: runnerCommit,
      })).rejects.toThrow(/mismatch/);

      // Tampering a daemon-runtime manifest digest in release-artifacts-manifest fails closed
      const tamperedRaPath = join(outDir, 'release-artifacts-manifest.json');
      const origRa = readFileSync(tamperedRaPath, 'utf8');
      const parsedRa = JSON.parse(origRa);
      parsedRa.artifacts['daemon-runtime:linux:x64'].sha256 = '0'.repeat(64);
      writeFileSync(tamperedRaPath, `${JSON.stringify(parsedRa, null, 2)}\n`);
      await expect(verifyRestoredControlledNodeBundle({
        artifactsDir: outDir,
        expectedVersion: version,
        expectedCommit: commit,
      })).rejects.toThrow(/daemon-runtime entry mismatch/);
      writeFileSync(tamperedRaPath, origRa);

      // Corrupting a non-excluded manifest fails provenance checksum verification
      const restoredNodeManifestPath = join(outDir, 'imcodes-node-linux.manifest.json');
      const origNodeManifest = readFileSync(restoredNodeManifestPath, 'utf8');
      writeFileSync(restoredNodeManifestPath, `${origNodeManifest} `);
      await expect(verifyRestoredControlledNodeBundle({
        artifactsDir: outDir,
        expectedVersion: version,
        expectedCommit: commit,
      })).rejects.toThrow(/provenance_manifest_sha256_mismatch/);
      writeFileSync(restoredNodeManifestPath, origNodeManifest);

      // Deleting a non-excluded manifest fails missing_provenance_manifest
      rmSync(restoredNodeManifestPath);
      await expect(verifyRestoredControlledNodeBundle({
        artifactsDir: outDir,
        expectedVersion: version,
        expectedCommit: commit,
      })).rejects.toThrow(/missing_provenance_manifest/);
      writeFileSync(restoredNodeManifestPath, origNodeManifest);

      // Adding an unexpected unrecorded manifest on disk fails unrecorded_provenance_manifest
      const extraManifestPath = join(outDir, 'unexpected.manifest.json');
      writeFileSync(extraManifestPath, '{}\n');
      await expect(verifyRestoredControlledNodeBundle({
        artifactsDir: outDir,
        expectedVersion: version,
        expectedCommit: commit,
      })).rejects.toThrow(/unrecorded_provenance_manifest/);
      rmSync(extraManifestPath);

      // Malformed excluded installer path in provenance fails closed
      const provPath = join(outDir, 'release-provenance.json');
      const origProv = readFileSync(provPath, 'utf8');
      const badProv = JSON.parse(origProv);
      badProv.manifestFiles.push({ path: 'installers/../escape.manifest.json', sha256: 'a'.repeat(64) });
      writeFileSync(provPath, `${JSON.stringify(badProv, null, 2)}\n`);
      await expect(verifyRestoredControlledNodeBundle({
        artifactsDir: outDir,
        expectedVersion: version,
        expectedCommit: commit,
      })).rejects.toThrow(/invalid_provenance_manifest_entry/);
      writeFileSync(provPath, origProv);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('gates publish job safely across changed, unchanged (skipped controlled-node-edge-executables), failure, and cancelled states and bundles edge helpers via both paths', async () => {
    const workflowText = readFileSync('.github/workflows/ci.yml', 'utf8');
    const parsed = parseYaml(workflowText) as {
      jobs: {
        publish: {
          if: string;
          needs: string[];
          steps: Array<{ name?: string; if?: string; uses?: string; run?: string; with?: Record<string, string> }>;
        };
      };
    };

    const publish = parsed.jobs.publish;
    expect(publish.needs).toContain('controlled-node-edge-executables');
    expect(publish.needs).toContain('release_version');
    expect(publish.if).toContain('!cancelled()');

    // Evaluate the GitHub Actions expression grammar of publish.if directly across all state combinations
    const requiredSuccessNeeds = publish.needs.filter((n) => n !== 'controlled-node-edge-executables');
    const evalPublishIf = (ctx: {
      cancelled: boolean;
      ref: string;
      controlledNodeChanged: 'true' | 'false';
      edgeResult: 'success' | 'skipped' | 'failure' | 'cancelled';
      needOverrides?: Record<string, 'success' | 'failure' | 'skipped' | 'cancelled'>;
    }): boolean => {
      if (ctx.cancelled) return false;
      const onReleaseBranch =
        ctx.ref === 'refs/heads/master' || ctx.ref === 'refs/heads/main' || ctx.ref === 'refs/heads/dev';
      if (!onReleaseBranch) return false;
      for (const need of requiredSuccessNeeds) {
        const res = ctx.needOverrides?.[need] ?? 'success';
        if (res !== 'success') return false;
      }
      if (ctx.edgeResult === 'success') return true;
      return ctx.controlledNodeChanged === 'false' && ctx.edgeResult === 'skipped';
    };

    // Spot-check that the actual YAML condition explicitly mentions every required gate & !cancelled()
    for (const need of requiredSuccessNeeds) {
      expect(publish.if).toContain(`needs.${need}.result == 'success'`);
    }
    expect(publish.if).toContain(
      "needs.controlled-node-edge-executables.result == 'success' || (needs.release_version.outputs.controlled_node_changed == 'false' && needs.controlled-node-edge-executables.result == 'skipped')",
    );

    // 1. Unchanged controlled-node -> edge job skipped -> publish STILL runs!
    expect(evalPublishIf({
      cancelled: false,
      ref: 'refs/heads/dev',
      controlledNodeChanged: 'false',
      edgeResult: 'skipped',
    })).toBe(true);

    // 2. Changed controlled-node -> edge job succeeded -> publish runs!
    expect(evalPublishIf({
      cancelled: false,
      ref: 'refs/heads/main',
      controlledNodeChanged: 'true',
      edgeResult: 'success',
    })).toBe(true);

    // 3. Required gate failure or cancellation blocks publish
    expect(evalPublishIf({
      cancelled: false,
      ref: 'refs/heads/dev',
      controlledNodeChanged: 'false',
      edgeResult: 'skipped',
      needOverrides: { 'unit-tests': 'failure' },
    })).toBe(false);
    expect(evalPublishIf({
      cancelled: true,
      ref: 'refs/heads/dev',
      controlledNodeChanged: 'false',
      edgeResult: 'skipped',
    })).toBe(false);
    expect(evalPublishIf({
      cancelled: false,
      ref: 'refs/heads/dev',
      controlledNodeChanged: 'true',
      edgeResult: 'skipped',
    })).toBe(false);

    // Both artifact staging steps are wired cleanly
    const downloadStep = publish.steps.find((s) => s.name === 'Download built edge PTY helpers');
    const restoreStep = publish.steps.find((s) => s.name === 'Restore cached edge PTY helpers');
    expect(downloadStep?.if).toContain("controlled_node_changed == 'true'");
    expect(downloadStep?.with?.pattern).toBe('controlled-node-edge-*');
    expect(downloadStep?.with?.path).toBe('dist-edge-helpers');
    expect(restoreStep?.if).toContain("controlled_node_changed == 'false'");
    expect(restoreStep?.run).toContain('controlled-node-image-bundle.mjs restore');
    expect(restoreStep?.run).toContain('--artifacts-dir dist-edge-helpers');

    // Verify scripts/copy-edge-helper.mjs stages all 5 targets byte-for-byte, never aliases bare host binary across arches, and fails closed if incomplete
    const { copyEdgeHelpers, findArtifactForTarget, hostPlatformKey, TARGETS } = await import('../../scripts/copy-edge-helper.mjs');
    const tmpRoot = mkdtempSync(join(tmpdir(), 'imcodes-copy-edge-helper-'));
    try {
      const stageDir = join(tmpRoot, 'dist-edge-helpers');
      const altStageDir = join(tmpRoot, 'alt-edge-helpers');
      const outDir = join(tmpRoot, 'out-edge-helper');
      mkdirSync(stageDir, { recursive: true });
      mkdirSync(altStageDir, { recursive: true });

      const formalNames = ['imcodes-edge-linux', 'imcodes-edge-linux-arm64', 'imcodes-edge-linux-armv7', 'imcodes-edge-macos', 'imcodes-edge.exe'];
      for (const name of formalNames) {
        writeFileSync(join(stageDir, name), `#!/bin/sh\necho "--pty-host ${name}"\n`, 'utf8');
      }
      // Also plant a bare host binary in stageDir: formal target artifacts must win over bare `imcodes-edge` on every host
      writeFileSync(join(stageDir, 'imcodes-edge'), '#!/bin/sh\necho "--pty-host bare-host-only"\n', 'utf8');

      execFileSync(process.execPath, ['scripts/copy-edge-helper.mjs'], {
        env: {
          ...process.env,
          IMCODES_EDGE_HELPER_SOURCE: stageDir,
          IMCODES_EDGE_HELPER_DEST: outDir,
          IMCODES_REQUIRE_EDGE_HELPER: '1',
        },
        stdio: 'pipe',
      });
      expect(readFileSync(join(outDir, 'linux-x64', 'imcodes-edge'), 'utf8')).toBe('#!/bin/sh\necho "--pty-host imcodes-edge-linux"\n');
      expect(readFileSync(join(outDir, 'linux-arm64', 'imcodes-edge'), 'utf8')).toBe('#!/bin/sh\necho "--pty-host imcodes-edge-linux-arm64"\n');
      expect(readFileSync(join(outDir, 'linux-armv7', 'imcodes-edge'), 'utf8')).toBe('#!/bin/sh\necho "--pty-host imcodes-edge-linux-armv7"\n');
      expect(readFileSync(join(outDir, 'darwin-universal', 'imcodes-edge'), 'utf8')).toBe('#!/bin/sh\necho "--pty-host imcodes-edge-macos"\n');
      expect(readFileSync(join(outDir, 'win32-x64', 'imcodes-edge.exe'), 'utf8')).toBe('#!/bin/sh\necho "--pty-host imcodes-edge.exe"\n');

      // CLI integration fail-closed check (host-independent: remove a non-host target without local bare fallback)
      const currentHostKey = hostPlatformKey();
      const nonHostTarget = TARGETS.find((t) => t.platformKey !== currentHostKey && t.platformKey !== 'win32-x64')!;
      rmSync(join(stageDir, nonHostTarget.artifactName));
      expect(() => execFileSync(process.execPath, ['scripts/copy-edge-helper.mjs'], {
        env: {
          ...process.env,
          IMCODES_EDGE_HELPER_SOURCE: stageDir,
          IMCODES_EDGE_HELPER_DEST: outDir,
          IMCODES_REQUIRE_EDGE_HELPER: '1',
        },
        stdio: 'pipe',
      })).toThrow();
      writeFileSync(join(stageDir, nonHostTarget.artifactName), `restored-${nonHostTarget.artifactName}`, 'utf8');
      execFileSync(process.execPath, ['scripts/copy-edge-helper.mjs'], {
        env: {
          ...process.env,
          IMCODES_EDGE_HELPER_SOURCE: stageDir,
          IMCODES_EDGE_HELPER_DEST: outDir,
          IMCODES_REQUIRE_EDGE_HELPER: '1',
        },
        stdio: 'pipe',
      });
      expect(readFileSync(join(outDir, nonHostTarget.platformKey, nonHostTarget.binName), 'utf8')).toBe(
        `restored-${nonHostTarget.artifactName}`,
      );

      // Parameterized cross-arch isolation across linux-x64, linux-arm64, and linux-armv7 hosts
      const linuxHostKeys = ['linux-x64', 'linux-arm64', 'linux-armv7'] as const;
      for (const simulatedHostKey of linuxHostKeys) {
        for (const crossKey of linuxHostKeys) {
          if (crossKey === simulatedHostKey) continue;
          const crossSpec = TARGETS.find((t) => t.platformKey === crossKey)!;
          const crossSrc = join(tmpRoot, `src-${simulatedHostKey}-miss-${crossKey}`);
          const crossDest = join(tmpRoot, `dest-${simulatedHostKey}-miss-${crossKey}`);
          mkdirSync(crossSrc, { recursive: true });
          for (const t of TARGETS) {
            if (t.platformKey === crossKey) continue;
            writeFileSync(join(crossSrc, t.artifactName), `formal-${t.artifactName}`, 'utf8');
          }
          writeFileSync(join(crossSrc, 'imcodes-edge'), `bare-host-${simulatedHostKey}`, 'utf8');

          // Missing non-host target MUST fail closed even when bare `imcodes-edge` exists
          expect(() => copyEdgeHelpers({
            sourceRoots: [crossSrc],
            destRoot: crossDest,
            hostKey: simulatedHostKey,
            requireHelper: true,
            localCargoCandidates: [],
          })).toThrow(/missing helper/);

          // Restoring the missing target succeeds and copies exact target bytes
          writeFileSync(join(crossSrc, crossSpec.artifactName), `exact-${crossKey}-bytes`, 'utf8');
          copyEdgeHelpers({
            sourceRoots: [crossSrc],
            destRoot: crossDest,
            hostKey: simulatedHostKey,
            requireHelper: true,
            localCargoCandidates: [],
          });
          expect(readFileSync(join(crossDest, crossKey, 'imcodes-edge'), 'utf8')).toBe(`exact-${crossKey}-bytes`);
        }

        // With ONLY bare `imcodes-edge` + `imcodes-edge.exe`, ONLY simulatedHostKey + win32-x64 populate; all other Linux/macOS targets stay absent
        const bareDir = join(tmpRoot, `bare-${simulatedHostKey}`);
        const bareOut = join(tmpRoot, `bare-out-${simulatedHostKey}`);
        mkdirSync(bareDir, { recursive: true });
        writeFileSync(join(bareDir, 'imcodes-edge'), `bare-${simulatedHostKey}`, 'utf8');
        writeFileSync(join(bareDir, 'imcodes-edge.exe'), 'win32-only', 'utf8');
        copyEdgeHelpers({
          sourceRoots: [bareDir],
          destRoot: bareOut,
          hostKey: simulatedHostKey,
          requireHelper: false,
          localCargoCandidates: [],
        });
        expect(readFileSync(join(bareOut, simulatedHostKey, 'imcodes-edge'), 'utf8')).toBe(`bare-${simulatedHostKey}`);
        expect(readFileSync(join(bareOut, 'win32-x64', 'imcodes-edge.exe'), 'utf8')).toBe('win32-only');
        for (const otherKey of [...linuxHostKeys, 'darwin-universal'] as const) {
          if (otherKey === simulatedHostKey) continue;
          expect(existsSync(join(bareOut, otherKey, 'imcodes-edge'))).toBe(false);
        }
      }

      // Host key mapping preserves Windows x64 fallback for win32/arm64 and fails closed (null) on unsupported OS/arch without writing to linux-x64
      expect(hostPlatformKey('win32', 'arm64')).toBe('win32-x64');
      expect(hostPlatformKey('win32', 'x64')).toBe('win32-x64');
      expect(hostPlatformKey('darwin', 'arm64')).toBe('darwin-universal');
      expect(hostPlatformKey('freebsd', 'x64')).toBeNull();
      expect(hostPlatformKey('linux', 'riscv64')).toBeNull();

      const singleBareFile = join(tmpRoot, 'single-imcodes-edge');
      writeFileSync(singleBareFile, 'single-file-payload', 'utf8');
      const linuxX64Target = TARGETS.find((t) => t.platformKey === 'linux-x64')!;
      expect(findArtifactForTarget(linuxX64Target, [singleBareFile], hostPlatformKey('win32', 'arm64'))).toBeNull();
      expect(findArtifactForTarget(linuxX64Target, [singleBareFile], hostPlatformKey('freebsd', 'x64'))).toBeNull();

      const unsupportedDir = join(tmpRoot, 'unsupported-host');
      const unsupportedOut = join(tmpRoot, 'unsupported-out');
      mkdirSync(unsupportedDir, { recursive: true });
      writeFileSync(join(unsupportedDir, 'imcodes-edge'), 'bare-untagged', 'utf8');
      expect(() => copyEdgeHelpers({
        sourceRoots: [unsupportedDir],
        destRoot: unsupportedOut,
        hostKey: hostPlatformKey('freebsd', 'x64'),
        requireHelper: true,
        localCargoCandidates: [],
      })).toThrow(/missing helper/);
      expect(existsSync(join(unsupportedOut, 'linux-x64', 'imcodes-edge'))).toBe(false);

      // Precedence check: bare host `imcodes-edge` in earlier root must NOT shadow `imcodes-edge-linux-armv7` in later root
      const bareHostOnlyDir = join(tmpRoot, 'bare-host-only');
      mkdirSync(bareHostOnlyDir, { recursive: true });
      writeFileSync(join(bareHostOnlyDir, 'imcodes-edge'), 'x64-only', 'utf8');
      writeFileSync(join(altStageDir, 'imcodes-edge-linux-armv7'), 'alt-armv7-bytes', 'utf8');
      expect(findArtifactForTarget(
        { platformKey: 'linux-armv7', artifactName: 'imcodes-edge-linux-armv7', binName: 'imcodes-edge' },
        [bareHostOnlyDir, altStageDir],
        'linux-x64',
      )).toBe(join(altStageDir, 'imcodes-edge-linux-armv7'));
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('verifies both virtual display DLL and CAT against the expected Azure publisher before recording manifest identities', () => {
    const vdScript = readFileSync('native/windows-virtual-display/build-virtual-display.ps1', 'utf8')
      .replaceAll('\r\n', '\n');
    const satisfiesAzureDualVerify = (src: string) => {
      const azureIdx = src.indexOf("if ($EffectiveSigningMode -eq 'azure') {\n  foreach ($AzureVerifyFile in @('imcodes-virtual-display.dll', 'imcodes-virtual-display.cat'))");
      const verifyCmdIdx = src.indexOf("-ExpectedSignerIdentity $AzurePublisherId", azureIdx);
      const manifestIdx = src.indexOf('$VdManifest = [ordered]@');
      const dllIdentityIdx = src.indexOf('$VdManifest.dllSignerIdentity = $AzurePublisherId');
      const catIdentityIdx = src.indexOf('$VdManifest.catalogSignerIdentity = $AzurePublisherId');
      return azureIdx !== -1
        && verifyCmdIdx > azureIdx
        && manifestIdx > verifyCmdIdx
        && dllIdentityIdx > manifestIdx
        && catIdentityIdx > manifestIdx
        && src.slice(azureIdx, manifestIdx).includes("-Mode Verify")
        && src.slice(azureIdx, manifestIdx).includes("-ArtifactPath (Join-Path $ArtifactRoot $AzureVerifyFile)")
        && src.slice(azureIdx, manifestIdx).includes('throw "Virtual display signer identity verification failed: $AzureVerifyFile"');
    };

    expect(satisfiesAzureDualVerify(vdScript)).toBe(true);
    // Counterexample: removing imcodes-virtual-display.cat from Azure publisher verification (e.g. trusted third-party .cat swap) MUST fail guard.
    const catOmitted = vdScript.replaceAll(", 'imcodes-virtual-display.cat'", '');
    expect(satisfiesAzureDualVerify(catOmitted)).toBe(false);
    // Counterexample: moving verification after manifest emission MUST fail guard.
    const checkBlock = vdScript.slice(
      vdScript.indexOf("if ($EffectiveSigningMode -eq 'azure') {\n  foreach ($AzureVerifyFile"),
      vdScript.indexOf('$DllSignature = Get-AuthenticodeSignature'),
    );
    const afterManifest = vdScript.replace(checkBlock, '') + '\n' + checkBlock;
    expect(satisfiesAzureDualVerify(afterManifest)).toBe(false);
  });
});
