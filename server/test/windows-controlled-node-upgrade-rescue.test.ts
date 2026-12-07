import { describe, expect, it } from 'vitest';
import { controlledNodeUpgradeRetryDelayMs } from '../../shared/daemon-upgrade.js';
import { REMOTE_EXEC_MAX_COMMAND_BYTES, utf8ByteLength } from '../../shared/remote-exec.js';
import {
  CONTROLLED_NODE_SERVICE,
  CONTROLLED_NODE_WINDOWS_LEGACY_UPGRADE_RESCUE_DIR,
  CONTROLLED_NODE_WINDOWS_RELEASE_MANIFEST_PREFLIGHT_FAILURE,
  CONTROLLED_NODE_WINDOWS_UPGRADE_TASK_PREFIX,
} from '../../shared/controlled-node-service.js';
import {
  buildLegacyWindowsUpgradeRescueCommand,
  buildLegacyWindowsUpgradeRescueScript,
  buildLegacyWindowsUpgradeRestartCommand,
  LEGACY_WINDOWS_UPGRADE_RESCUE_GRACE_MS,
  LEGACY_WINDOWS_UPGRADE_RESCUE_READY_PREFIX,
  LEGACY_WINDOWS_UPGRADE_RESTART_READY_PREFIX,
  LEGACY_WINDOWS_UPGRADE_TASK_STALE_MINUTES,
  resolveLegacyWindowsUpgradePublisherSignerSha256,
  resolveLegacyWindowsUpgradeRestartAttempt,
} from '../src/ws/windows-controlled-node-upgrade-rescue.js';

const RESCUE_ID = '12345678-1234-4abc-8def-1234567890ab';
const RESTART_ID = 'abcdef12-3456-4abc-8def-1234567890ab';
const SIGNER_SHA256 = 'a'.repeat(64);

function decodeSetup(command: string): string {
  const encoded = command.match(/FromBase64String\('([^']+)'\)/)?.[1];
  if (!encoded) throw new Error('setup payload missing');
  return Buffer.from(encoded, 'base64').toString('utf8');
}

function decodeRestartScript(setup: string): string {
  const encoded = setup.match(/-EncodedCommand ([A-Za-z0-9+/=]+)/)?.[1];
  if (!encoded) throw new Error('restart payload missing');
  return Buffer.from(encoded, 'base64').toString('utf16le');
}

describe('legacy Windows controlled-node upgrade rescue', () => {
  it('fits the legacy exec envelope and does not depend on the old daemon version', () => {
    const built = buildLegacyWindowsUpgradeRescueCommand(RESCUE_ID);
    expect(utf8ByteLength(built.command)).toBeLessThanOrEqual(REMOTE_EXEC_MAX_COMMAND_BYTES);
    expect(built.expectedStdout).toBe(`${LEGACY_WINDOWS_UPGRADE_RESCUE_READY_PREFIX}:${RESCUE_ID}`);
    expect(built.commandSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(built.command).not.toMatch(/daemonVersion|0\.1\.2|v94/);
  });

  it('backs up and verifies old bytes, hardens ACLs, verifies the independent task, then publishes the marker last', () => {
    const setup = decodeSetup(buildLegacyWindowsUpgradeRescueCommand(RESCUE_ID).command);
    expect(setup).toContain("Join-Path $PSHOME 'Modules\\Microsoft.PowerShell.Utility\\Microsoft.PowerShell.Utility.psd1'");
    expect(setup).toContain('Import-Module -Name $utilityModulePath -ErrorAction Stop');
    expect(setup.indexOf('Import-Module -Name $utilityModulePath -ErrorAction Stop'))
      .toBeLessThan(setup.indexOf('$mainSha = (Get-FileHash'));
    const backupAt = setup.indexOf("Copy-Item -Force -LiteralPath $nodePath -Destination $backupMain");
    const backupVerifyAt = setup.indexOf('legacy upgrade rescue main backup verification failed');
    const aclAt = setup.indexOf("'/inheritance:r'");
    const registerAt = setup.indexOf('Register-ScheduledTask');
    const taskVerifyAt = setup.indexOf('legacy upgrade rescue task verification failed');
    const markerAt = setup.indexOf("Move-Item -Force -LiteralPath $markerTmp -Destination $markerPath");
    expect([backupAt, backupVerifyAt, aclAt, registerAt, taskVerifyAt, markerAt].every((value) => value >= 0)).toBe(true);
    expect(backupAt).toBeLessThan(backupVerifyAt);
    expect(backupVerifyAt).toBeLessThan(aclAt);
    expect(aclAt).toBeLessThan(registerAt);
    expect(registerAt).toBeLessThan(taskVerifyAt);
    expect(taskVerifyAt).toBeLessThan(markerAt);
    expect(setup).toContain(`$rescueTask = '${CONTROLLED_NODE_SERVICE.WINDOWS_LEGACY_UPGRADE_RESCUE_TASK}'`);
    expect(setup).toContain(`$rescueRoot = Join-Path $env:ProgramData '${CONTROLLED_NODE_WINDOWS_LEGACY_UPGRADE_RESCUE_DIR}'`);
    expect(setup).toContain("'*S-1-5-18:(OI)(CI)F'");
    expect(setup).toContain("'*S-1-5-32-544:(OI)(CI)F'");
    expect(setup).toContain("@('/setowner','*S-1-5-18')");
    expect(setup).toContain("if ($LASTEXITCODE -ne 0) { throw 'legacy upgrade rescue ACL hardening failed' }");
  });

  it('waits beyond the legacy ten-minute hard limit and restores exact main/helper state only when authenticated health is absent', () => {
    const rescue = buildLegacyWindowsUpgradeRescueScript();
    expect(rescue.indexOf('Import-Module -Name $utilityModulePath -ErrorAction Stop'))
      .toBeLessThan(rescue.indexOf('(Get-FileHash -Algorithm SHA256'));
    expect(LEGACY_WINDOWS_UPGRADE_RESCUE_GRACE_MS).toBeGreaterThan(10 * 60 * 1000);
    expect(rescue).toContain(`if ($ageMs -lt ${LEGACY_WINDOWS_UPGRADE_RESCUE_GRACE_MS}) { exit 0 }`);
    expect(rescue).toContain("[int]$lease.pid -eq [int]$process.ProcessId");
    expect(rescue).toContain('legacy upgrade rescue restored main hash mismatch');
    expect(rescue).toContain('legacy upgrade rescue helper file count mismatch');
    expect(rescue).toContain("$marker.status = 'rolled_back'");
    expect(rescue).toContain("Add-Member -InputObject $marker -NotePropertyName 'rolledBackAt'");
    expect(rescue).toContain(`Start-ScheduledTask -TaskName $mainTask`);
    expect(rescue.indexOf("$marker.status = 'rolled_back'"))
      .toBeLessThan(rescue.indexOf('Start-ScheduledTask -TaskName $mainTask'));
  });

  it('builds a verified one-shot SYSTEM restart after active tasks clear and expired product tasks self-heal', () => {
    const built = buildLegacyWindowsUpgradeRestartCommand(RESCUE_ID, RESTART_ID, SIGNER_SHA256);
    expect(utf8ByteLength(built.command)).toBeLessThanOrEqual(REMOTE_EXEC_MAX_COMMAND_BYTES);
    expect(built.expectedStdout).toBe(`${LEGACY_WINDOWS_UPGRADE_RESTART_READY_PREFIX}:${RESTART_ID}`);
    expect(built.commandSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(built.command).not.toMatch(/daemonVersion|0\.1\.2|v94/);

    const setup = decodeSetup(built.command);
    expect(setup).toContain(`$upgradePrefix = '${CONTROLLED_NODE_WINDOWS_UPGRADE_TASK_PREFIX}'`);
    expect(setup).toContain(`$rescueTask = '${CONTROLLED_NODE_SERVICE.WINDOWS_LEGACY_UPGRADE_RESCUE_TASK}'`);
    expect(setup).toContain(`$restartTask = '${CONTROLLED_NODE_SERVICE.WINDOWS_LEGACY_UPGRADE_RESTART_TASK}'`);
    expect(setup).toContain(`[string]$marker.rescueId -cne '${RESCUE_ID}'`);
    expect(setup).toContain('legacy upgrade restart source main hash mismatch');
    expect(setup).toContain("Get-ScheduledTask -TaskName ($upgradePrefix + '*') -ErrorAction Stop");
    expect(setup).toContain('-notin @($rescueTask, $restartTask)');
    expect(setup).toContain(`$staleUpgradeCutoff = (Get-Date).AddMinutes(-${LEGACY_WINDOWS_UPGRADE_TASK_STALE_MINUTES})`);
    expect(setup).toContain('Get-ScheduledTaskInfo -TaskName $upgradeTask.TaskName -ErrorAction Stop');
    expect(setup).toContain('$isInert = [int]$upgradeTask.State -in @(1,3)');
    expect(setup).toContain('$isRunning = [int]$upgradeTask.State -eq 4');
    expect(setup).toContain('$hasFutureRun = $upgradeTaskInfo.NextRunTime -and $upgradeTaskInfo.NextRunTime -gt (Get-Date)');
    expect(setup).toContain('($isInert -or $isRunning)');
    expect(setup).toContain('$upgradeTask.TaskName -match $upgradeTaskNamePattern');
    expect(setup).toContain('Stop-ScheduledTask -TaskName $upgradeTask.TaskName -ErrorAction Stop');
    expect(setup).toContain("throw 'legacy stale running upgrade task did not stop'");
    expect(setup).toContain('if (Get-ScheduledTask -TaskName $upgradeTask.TaskName -ErrorAction SilentlyContinue) { Unregister-ScheduledTask -TaskName $upgradeTask.TaskName -Confirm:$false -ErrorAction Stop }');
    expect(setup).toContain("throw 'legacy stale upgrade task removal failed'");
    expect(setup).toContain("throw 'legacy upgrade task still registered'");
    expect(setup.indexOf("throw 'legacy upgrade task still registered'"))
      .toBeLessThan(setup.indexOf('Register-ScheduledTask -TaskName $restartTask'));
    expect(setup).toContain('$env:TEMP, $env:TMP, [IO.Path]::GetTempPath()');
    expect(setup).toContain("-Directory -Filter ($upgradePrefix + '*')");
    expect(setup).toContain("$candidateOwnerSid -notin @('S-1-5-18','S-1-5-32-544')");
    expect(setup).toContain('$workerDirItem.Attributes -band [IO.FileAttributes]::ReparsePoint');
    expect(setup).toContain("[string]$upgradeResult.status -cne 'preflight_failed'");
    expect(setup).toContain(CONTROLLED_NODE_WINDOWS_RELEASE_MANIFEST_PREFLIGHT_FAILURE);
    expect(setup).toContain("throw 'legacy upgrade signed staging evidence missing'");
    expect(setup).toContain('Get-FileHash -Algorithm SHA256 -LiteralPath $workerPath');
    expect(setup).toContain(SIGNER_SHA256);
    expect(setup).toContain('$candidateVersion = [string]$workerManifest.workerVersion');
    expect(setup).toContain('$mainManifest.build.version -cne $candidateVersion');
    expect(setup).not.toContain('$expectedVersion');
    // Both anchor stores are written, and the Cert: path is derived from the
    // store name so the probe and the write can never target different stores.
    expect(setup).toContain("$anchorStoreNames = @('TrustedPeople', 'TrustedPublisher')");
    expect(setup).toContain("Get-ChildItem -LiteralPath ('Cert:\\LocalMachine\\' + $storeName)");
    // The signer is trusted for our artifacts, never promoted to a machine-wide CA.
    expect(setup).not.toContain('LocalMachine\\Root');
    // Import-Certificate cannot create a store that does not exist yet, which
    // broke every first install; the write must go through X509Store.
    expect(setup).not.toContain('Import-Certificate');
    expect(setup).toContain('X509Certificates.OpenFlags]::ReadWrite');
    expect(setup).toContain('if ($actual -cne $expected)');
    expect(setup).toContain('if (-not $hasCodeSigningEku)');
    expect(setup).toContain('$path = [string]$workerPath');
    // The anchor and EKU checks must both gate the store write.
    const storeWrite = setup.indexOf('foreach ($storeName in $anchorStoreNames)');
    expect(storeWrite).toBeGreaterThan(-1);
    expect(setup.indexOf("throw 'release signer does not match the compiled trust anchor'"))
      .toBeLessThan(storeWrite);
    expect(setup.indexOf("throw 'release signer is not valid for code signing'"))
      .toBeLessThan(storeWrite);
    expect(storeWrite).toBeLessThan(setup.indexOf('$stagedWorker = $workerPath'));
    expect(setup.indexOf("throw 'legacy upgrade task still registered'"))
      .toBeLessThan(storeWrite);
    expect(setup).toContain("-User 'SYSTEM' -RunLevel Highest -Force");
    expect(setup).toContain('legacy upgrade restart task verification failed');
    expect(setup.indexOf('legacy upgrade restart task verification failed'))
      .toBeLessThan(setup.indexOf('Start-ScheduledTask -TaskName $restartTask'));
    expect(setup).toContain("throw 'legacy upgrade bridge main manifest mismatch'");
    expect(setup).toContain("throw 'legacy upgrade bridge helper manifest mismatch'");
    expect(setup).toContain('& $verifySignedArtifact $mainPath');
    expect(setup).toContain('& $verifySignedArtifact $helperPath');
    expect(setup).toContain("$anchorPattern = 'if \\(\\$srcRemoteDesktopSignerSha256");
    expect(setup).toContain("if ($anchorMatches.Count -ne 1) { throw 'legacy upgrade bridge signer guard shape mismatch' }");
    expect(setup).toContain("$patchedUpgradeScriptPath = Join-Path $rescueRoot ('upgrade-bridge-' +");
    expect(setup).toContain("throw 'legacy upgrade bridge patched script verification failed'");
    expect(setup).toContain("Add-Member -InputObject $mainManifest.artifact -NotePropertyName 'authenticodeSignerSha256'");
    expect(setup).toContain("throw 'legacy upgrade bridge patched main manifest verification failed'");
    expect(setup.indexOf("& $verifySignedArtifact $mainPath"))
      .toBeLessThan(setup.indexOf("Add-Member -InputObject $mainManifest.artifact"));
    expect(setup.indexOf("Add-Member -InputObject $mainManifest.artifact"))
      .toBeLessThan(setup.indexOf('Start-ScheduledTask -TaskName $patchedUpgradeTask'));
    expect(setup).toContain("$stagedWorker = $workerPath; $scheduledMode = 'restart'; break");
    expect(setup).toContain("if (-not $stagedWorker -or $scheduledMode -notin @('restart','upgrade'))");
    expect(setup).toContain("$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Seconds 0)");
    expect(setup).toContain('$settings.AllowHardTerminate = $false');
    expect(setup).toContain("[bool]$registered.Settings.AllowHardTerminate");
    expect(setup.indexOf("throw 'legacy upgrade bridge patched script verification failed'"))
      .toBeLessThan(setup.indexOf('Start-ScheduledTask -TaskName $patchedUpgradeTask'));

    const restart = decodeRestartScript(setup);
    expect(restart).toContain(`$mainTask = '${CONTROLLED_NODE_SERVICE.WINDOWS_TASK}'`);
    expect(restart).toContain(`$watchdogTask = '${CONTROLLED_NODE_SERVICE.WINDOWS_WATCHDOG_TASK}'`);
    expect(restart).toContain('Import-Module -Name $utilityModulePath -ErrorAction Stop');
    expect(restart).toContain('Start-Sleep -Seconds 5');
    expect(restart).toContain('[StringComparison]::OrdinalIgnoreCase');
    expect(restart).toContain('Stop-ScheduledTask -TaskName $mainTask');
    expect(restart).toContain('Stop-Process -Id $_.ProcessId');
    expect(restart).toContain('Start-ScheduledTask -TaskName $mainTask');
    expect(restart).toContain('Unregister-ScheduledTask -TaskName $restartTask');
    expect(restart.indexOf('Stop-ScheduledTask -TaskName $mainTask'))
      .toBeLessThan(restart.indexOf('Stop-Process -Id $_.ProcessId'));
    expect(restart.indexOf('Stop-Process -Id $_.ProcessId'))
      .toBeLessThan(restart.indexOf('Start-ScheduledTask -TaskName $mainTask'));
    expect(restart.indexOf('Start-ScheduledTask -TaskName $mainTask'))
      .toBeLessThan(restart.indexOf('Unregister-ScheduledTask -TaskName $restartTask'));
  });

  it('rejects malformed rescue or restart correlation ids', () => {
    expect(() => buildLegacyWindowsUpgradeRestartCommand('not-an-id', RESTART_ID, SIGNER_SHA256))
      .toThrow('invalid_legacy_upgrade_rescue_id');
    expect(() => buildLegacyWindowsUpgradeRestartCommand(RESCUE_ID, 'not-an-id', SIGNER_SHA256))
      .toThrow('invalid_legacy_upgrade_restart_id');
    expect(() => buildLegacyWindowsUpgradeRestartCommand(RESCUE_ID, RESTART_ID, 'bad'))
      .toThrow('invalid_legacy_upgrade_release_signer');
  });

  it('derives one signer anchor from matching current main and worker manifests', async () => {
    const version = '2026.8.3411-dev.3849';
    const makeWorker = (override: Record<string, unknown> = {}) => JSON.stringify({
      manifestVersion: 2,
      workerVersion: version,
      protocolVersion: 2,
      ipcVersion: 1,
      os: 'win32',
      arch: 'x64',
      fileName: 'imcodes-remote-desktop-worker.exe',
      size: 123,
      sha256: 'b'.repeat(64),
      authenticodeSignerSha256: SIGNER_SHA256,
      libwebrtcRevision: 'f20ebb8adbf4fa781830e4384c61f732bd28a217',
      virtualDisplay: {
        archiveFileName: 'imcodes-virtual-display.zip',
        packageManifestFileName: 'imcodes-virtual-display.manifest.json',
        size: 456,
        sha256: 'd'.repeat(64),
      },
      toolchain: {
        msvc: '14.44.35207',
        windowsSdk: '10.0.26100.0',
        cmake: 'not-used-sdk',
        ninja: 'not-used-sdk',
        depotTools: 'a1bda5b6167435ad0666191f0353f242104f5845',
      },
      ...override,
    });
    const makeLegacyMain = (artifactOverride: Record<string, unknown> = {}, buildOverride: Record<string, unknown> = {}) => JSON.stringify({
      schemaVersion: 1,
      artifact: {
        fileName: 'imcodes-node.exe',
        os: 'win32',
        arch: 'x64',
        authenticodeSignerSha256: SIGNER_SHA256,
        ...artifactOverride,
      },
      build: { version, ...buildOverride },
    });
    const makeEdgeMain = (artifactOverride: Record<string, unknown> = {}, buildOverride: Record<string, unknown> = {}) => JSON.stringify({
      schemaVersion: 1,
      artifact: {
        fileName: 'imcodes-edge.exe',
        os: 'win',
        arch: 'x64',
        abiProfile: 'edge',
        authenticodeSignerSha256: SIGNER_SHA256,
        ...artifactOverride,
      },
      build: { version, ...buildOverride },
    });
    const makeRead = (files: { worker?: string; legacy?: string; edge?: string }) => (async (path: string) => {
      if (path.endsWith('imcodes-remote-desktop-worker.exe.manifest.json') && files.worker !== undefined) return files.worker;
      if (path.endsWith('imcodes-node.exe.manifest.json') && files.legacy !== undefined) return files.legacy;
      if (path.endsWith('imcodes-edge.exe.manifest.json') && files.edge !== undefined) return files.edge;
      throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
    }) as never;

    // 1. Legacy imcodes-node.exe.manifest.json only
    const legacyOnlyRead = makeRead({ worker: makeWorker(), legacy: makeLegacyMain() });
    await expect(resolveLegacyWindowsUpgradePublisherSignerSha256(version, 'C:\\artifacts', legacyOnlyRead))
      .resolves.toBe(SIGNER_SHA256);
    await expect(resolveLegacyWindowsUpgradePublisherSignerSha256(`${version}-wrong`, 'C:\\artifacts', legacyOnlyRead))
      .rejects.toThrow('windows_release_artifact_signer_manifest_mismatch');

    // 2. Edge imcodes-edge.exe.manifest.json only (os: 'win' and 'win32')
    await expect(
      resolveLegacyWindowsUpgradePublisherSignerSha256(
        version,
        '/artifacts',
        makeRead({ worker: makeWorker(), edge: makeEdgeMain() }),
      ),
    ).resolves.toBe(SIGNER_SHA256);
    await expect(
      resolveLegacyWindowsUpgradePublisherSignerSha256(
        version,
        '/artifacts',
        makeRead({ worker: makeWorker(), edge: makeEdgeMain({ os: 'win32' }) }),
      ),
    ).resolves.toBe(SIGNER_SHA256);

    // 3. Both present and matching -> succeeds
    await expect(
      resolveLegacyWindowsUpgradePublisherSignerSha256(
        version,
        '/artifacts',
        makeRead({ worker: makeWorker(), legacy: makeLegacyMain(), edge: makeEdgeMain() }),
      ),
    ).resolves.toBe(SIGNER_SHA256);

    // 4. Both present, mismatch in either manifest fails closed
    for (const badFiles of [
      { worker: makeWorker(), legacy: makeLegacyMain(), edge: makeEdgeMain({}, { version: '2026.12.0-other.1' }) },
      { worker: makeWorker(), legacy: makeLegacyMain({}, { version: '2026.12.0-other.1' }), edge: makeEdgeMain() },
      { worker: makeWorker(), legacy: makeLegacyMain(), edge: makeEdgeMain({ authenticodeSignerSha256: 'c'.repeat(64) }) },
      { worker: makeWorker(), legacy: makeLegacyMain({ authenticodeSignerSha256: 'c'.repeat(64) }), edge: makeEdgeMain() },
      { worker: makeWorker(), edge: makeEdgeMain({ abiProfile: 'modern' }) },
      { worker: makeWorker(), edge: makeEdgeMain({ fileName: 'imcodes-node.exe' }) },
      { worker: makeWorker(), edge: makeEdgeMain({ os: 'linux' }) },
      { worker: makeWorker(), edge: makeEdgeMain({ arch: 'arm64' }) },
      { worker: makeWorker(), legacy: makeLegacyMain({ abiProfile: 'edge' }) },
    ]) {
      await expect(
        resolveLegacyWindowsUpgradePublisherSignerSha256(version, '/artifacts', makeRead(badFiles)),
      ).rejects.toThrow('windows_release_artifact_signer_manifest_mismatch');
    }

    // 5. Neither present or malformed JSON -> manifest_unavailable
    await expect(
      resolveLegacyWindowsUpgradePublisherSignerSha256(version, '/artifacts', makeRead({ worker: makeWorker() })),
    ).rejects.toThrow('windows_release_artifact_manifest_unavailable');
    await expect(
      resolveLegacyWindowsUpgradePublisherSignerSha256(
        version,
        '/artifacts',
        makeRead({ worker: makeWorker(), legacy: makeLegacyMain(), edge: '{not-json' }),
      ),
    ).rejects.toThrow('windows_release_artifact_manifest_unavailable');

    // 6. Missing artifactDir or expectedVersion -> context_unavailable
    await expect(resolveLegacyWindowsUpgradePublisherSignerSha256('', '/artifacts', legacyOnlyRead))
      .rejects.toThrow('windows_release_artifact_context_unavailable');
    await expect(resolveLegacyWindowsUpgradePublisherSignerSha256(version, '', legacyOnlyRead))
      .rejects.toThrow('windows_release_artifact_context_unavailable');
  });
});

describe('legacy Windows upgrade restart cross-generation backoff', () => {
  const TARGET = '2026.9.4547-dev.5203';

  it('spaces restarts on the shared failed-upgrade schedule: 10m, 30m, 2h, then every 6h', () => {
    expect([1, 2, 3, 4, 5, 50].map((attempts) => controlledNodeUpgradeRetryDelayMs(attempts)))
      .toEqual([10 * 60_000, 30 * 60_000, 2 * 60 * 60_000, 6 * 60 * 60_000, 6 * 60 * 60_000, 6 * 60 * 60_000]);
  });

  it('dispatches immediately with no prior throttle', () => {
    expect(resolveLegacyWindowsUpgradeRestartAttempt(null, TARGET, 1_000_000)).toEqual({ attempts: 1, waitMs: 0 });
  });

  it('does not let a new connection generation bypass an unexpired backoff for the same target', () => {
    // A restart was just dispatched (attempt 1) and its backoff runs until t=1,060,000.
    const throttle = { targetVersion: TARGET, attempts: 1, notBeforeMs: 1_060_000 };
    // The node disconnected (new generation) and reconnected 5s later, well inside the
    // 60s base backoff window. Before the fix, a fresh per-generation state made this
    // fire again immediately instead of waiting out the remainder of the window.
    const resolved = resolveLegacyWindowsUpgradeRestartAttempt(throttle, TARGET, 1_005_000);
    expect(resolved.waitMs).toBe(55_000);
    expect(resolved.attempts).toBe(1);
  });

  it('advances the attempt count only once the backoff window has actually elapsed', () => {
    const throttle = { targetVersion: TARGET, attempts: 1, notBeforeMs: 1_060_000 };
    expect(resolveLegacyWindowsUpgradeRestartAttempt(throttle, TARGET, 1_060_000)).toEqual({ attempts: 2, waitMs: 0 });
    expect(resolveLegacyWindowsUpgradeRestartAttempt(throttle, TARGET, 2_000_000)).toEqual({ attempts: 2, waitMs: 0 });
  });

  it('does not penalize a genuinely new release with an older target version backoff', () => {
    const throttle = { targetVersion: '2026.9.4547-dev.5203', attempts: 3, notBeforeMs: 9_999_999_999 };
    expect(resolveLegacyWindowsUpgradeRestartAttempt(throttle, '2026.9.4550-dev.9001', 1_000_000))
      .toEqual({ attempts: 1, waitMs: 0 });
  });

  it('simulates a node that disconnects the instant every restart command runs and still backs off across generations', () => {
    // Regression test for the exact production symptom: a legacy node whose
    // restart-nudge itself causes a reconnect (new daemonGeneration) on every
    // attempt. Each iteration below is one generation: it asks whether a
    // restart may dispatch "now" (simulated as the same instant the node
    // reconnected, i.e. no time passes between generations).
    let throttle: { targetVersion: string; attempts: number; notBeforeMs: number } | null = null;
    let nowMs = 0;
    let dispatchCount = 0;
    for (let generation = 0; generation < 5; generation += 1) {
      const resolved = resolveLegacyWindowsUpgradeRestartAttempt(throttle, TARGET, nowMs);
      if (resolved.waitMs === 0) {
        dispatchCount += 1;
        throttle = {
          targetVersion: TARGET,
          attempts: resolved.attempts,
          notBeforeMs: nowMs + controlledNodeUpgradeRetryDelayMs(resolved.attempts),
        };
      }
      // The reconnect that starts the next generation happens instantly.
    }
    // Only the very first generation's restart may dispatch; every later
    // generation lands inside the still-unexpired backoff and must wait.
    expect(dispatchCount).toBe(1);
  });
});
