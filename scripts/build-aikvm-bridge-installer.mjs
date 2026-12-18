#!/usr/bin/env node
/**
 * Builds, signs, verifies, and packages the transparent Windows user-space helper
 * `imcodes-aikvm-bridge` (installed `uiAccess="true"` Inno Setup installer + optional
 * portable `uiAccess="false"` binary + optional read-only FAT/ISO MSD image).
 *
 * Strictly reuses `scripts/windows-signing-config.mjs` and
 * `scripts/windows-sign-release-artifact.ps1` (Azure Artifact Signing / PFX) — never
 * duplicates custom Authenticode signing logic.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import {
  buildWindowsSigningPsArgs,
  parsePrintedSignerSha256,
  resolveWindowsPowerShellPath,
  resolveWindowsSigningConfig,
} from './windows-signing-config.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, '..');
const SIGN_SCRIPT = join(REPO_ROOT, 'scripts', 'windows-sign-release-artifact.ps1');

export const AIKVM_BRIDGE_APP_ID = '{{6D3D4E98-7C5A-4D2B-A9F1-5B8E2C4D7A10}';
export const AIKVM_BRIDGE_INSTALL_DIR = '{autopf}\\IM.codes\\AIKVM Bridge';
export const AIKVM_BRIDGE_RUN_VALUE = 'IM.codes AIKVM Bridge';
export const AIKVM_BRIDGE_EXE = 'imcodes-aikvm-bridge.exe';
export const AIKVM_BRIDGE_PORTABLE_EXE = 'imcodes-aikvm-bridge-portable.exe';
export const AIKVM_BRIDGE_SETUP_BASENAME = 'imcodes-aikvm-bridge-setup';

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function readCrateVersion() {
  const toml = readFileSync(join(REPO_ROOT, 'crates', 'imcodes-aikvm-bridge', 'Cargo.toml'), 'utf8');
  const m = toml.match(/^version\s*=\s*"([^"]+)"/m);
  return m ? m[1] : '0.1.2';
}

export function renderAikvmBridgeIss({
  version,
  exeSourcePath,
  outputDir,
  outputBaseFilename = AIKVM_BRIDGE_SETUP_BASENAME,
} = {}) {
  const safeVersion = String(version || readCrateVersion()).trim();
  const safeSource = String(exeSourcePath || AIKVM_BRIDGE_EXE).trim();
  const safeOutDir = String(outputDir || 'output').trim();
  return `; IM.codes AIKVM Bridge Installer (Inno Setup 6)
; Transparent standard user-space UI Automation helper over USB CDC-ACM serial.
; Requires user-approved UAC once during install into Program Files so Windows allows
; official uiAccess="true" execution for the Authenticode-signed asInvoker helper.
; Zero process hiding, zero silent elevation, cleanly removable via Add/Remove Programs.

[Setup]
AppId=${AIKVM_BRIDGE_APP_ID}
AppName=IM.codes AIKVM Bridge
AppVersion=${safeVersion}
AppPublisher=IM.codes
DefaultDirName=${AIKVM_BRIDGE_INSTALL_DIR}
DisableDirPage=yes
UsePreviousAppDir=yes
DefaultGroupName=IM.codes AIKVM Bridge
PrivilegesRequired=admin
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
UninstallDisplayIcon={app}\\${AIKVM_BRIDGE_EXE}
UninstallDisplayName=IM.codes AIKVM Bridge
Compression=lzma2/fast
SolidCompression=yes
WizardStyle=modern
CloseApplications=yes
OutputDir=${safeOutDir}
OutputBaseFilename=${outputBaseFilename}
; External Authenticode signing runs via scripts/windows-sign-release-artifact.ps1

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Files]
Source: "${safeSource}"; DestDir: "{app}"; DestName: "${AIKVM_BRIDGE_EXE}"; Flags: ignoreversion

[Registry]
; Standard visible Windows logon startup entry (visible in Task Manager -> Startup apps).
Root: HKLM; Subkey: "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Run"; ValueType: string; ValueName: "${AIKVM_BRIDGE_RUN_VALUE}"; ValueData: """{app}\\${AIKVM_BRIDGE_EXE}"""; Flags: uninsdeletevalue

[Run]
; Launch immediately in the interactive user session after user-approved install finishes.
Filename: "{app}\\${AIKVM_BRIDGE_EXE}"; Description: "Start IM.codes AIKVM Bridge"; Flags: nowait postinstall runasoriginaluser skipifsilent
Filename: "{app}\\${AIKVM_BRIDGE_EXE}"; Flags: nowait runasoriginaluser; Check: WizardSilent

[UninstallRun]
; Signal graceful stop event first, then terminate any remaining instance before file removal.
Filename: "{app}\\${AIKVM_BRIDGE_EXE}"; Parameters: "--stop"; Flags: runhidden waituntilterminated; RunOnceId: "StopAIKVMBridgeGraceful"
Filename: "taskkill.exe"; Parameters: "/IM ${AIKVM_BRIDGE_EXE} /F /T"; Flags: runhidden waituntilterminated; RunOnceId: "StopAIKVMBridgeForce"

[UninstallDelete]
Type: dirifempty; Name: "{app}"
`;
}

function findIsccExecutable(explicitPath) {
  if (explicitPath && existsSync(explicitPath)) return explicitPath;
  const candidates = [
    'C:\\Program Files (x86)\\Inno Setup 6\\ISCC.exe',
    'C:\\Program Files\\Inno Setup 6\\ISCC.exe',
  ];
  return candidates.find((p) => existsSync(p)) || null;
}

function runSignScript(psArgs) {
  const ps = resolveWindowsPowerShellPath(process.env);
  const out = execFileSync(
    ps,
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SIGN_SCRIPT, ...psArgs],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] },
  );
  if (out) process.stdout.write(out);
  return out;
}

function verifyManifestAsInvoker(exePath) {
  runSignScript([
    '-Mode',
    'Manifest',
    '-ArtifactPath',
    exePath,
    '-RequestedExecutionLevel',
    'asInvoker',
    '-VerifyOnly',
  ]);
}

function signAndVerifyArtifact(exePath, signingConfig) {
  const out = runSignScript(
    buildWindowsSigningPsArgs({
      mode: 'Sign',
      artifactPath: exePath,
      config: signingConfig,
      printSignerSha256: true,
    }),
  );
  return {
    authenticodeSignerSha256: parsePrintedSignerSha256(out),
    ...(signingConfig.mode === 'azure' ? { authenticodeSignerIdentity: signingConfig.publisherId } : {}),
  };
}

function writeArtifactManifest(artifactPath, version, extra = {}) {
  const manifest = {
    name: AIKVM_BRIDGE_SETUP_BASENAME,
    file: artifactPath.split(/[\\/]/).pop(),
    version,
    sha256: sha256File(artifactPath),
    bytes: readFileSync(artifactPath).length,
    ...extra,
  };
  writeFileSync(`${artifactPath}.manifest.json`, `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

function packageMsdIso(outIsoPath, inputFiles) {
  const stageDir = `${outIsoPath}.stage`;
  rmSync(stageDir, { recursive: true, force: true });
  mkdirSync(stageDir, { recursive: true });
  try {
    for (const file of inputFiles) {
      if (file && existsSync(file)) {
        copyFileSync(file, join(stageDir, file.split(/[\\/]/).pop()));
      }
    }
    const isoTools = ['xorriso', 'genisoimage', 'mkisofs'];
    let tool = null;
    for (const cand of isoTools) {
      try {
        execFileSync('which', [cand], { stdio: 'ignore' });
        tool = cand;
        break;
      } catch {
        // continue
      }
    }
    if (!tool) {
      throw new Error('Packaging an MSD ISO requires xorriso, genisoimage, or mkisofs on PATH.');
    }
    mkdirSync(dirname(outIsoPath), { recursive: true });
    if (tool === 'xorriso') {
      execFileSync(
        'xorriso',
        ['-as', 'mkisofs', '-R', '-J', '-V', 'IMCODES_AIKVM', '-o', outIsoPath, stageDir],
        { stdio: 'inherit' },
      );
    } else {
      execFileSync(tool, ['-R', '-J', '-V', 'IMCODES_AIKVM', '-o', outIsoPath, stageDir], {
        stdio: 'inherit',
      });
    }
    return outIsoPath;
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

function parseArgs(argv) {
  const out = {
    outDir: join(REPO_ROOT, 'dist-aikvm-bridge'),
    version: process.env.IMCODES_BUILD_VERSION?.trim() || readCrateVersion(),
    emitIssOnly: null,
    isccPath: null,
    withPortable: false,
    smoke: false,
    requireIscc: false,
    packageMsd: null,
    triple: 'x86_64-pc-windows-msvc',
    skipBuild: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === '--out-dir') out.outDir = resolve(argv[++i]);
    else if (tok === '--version') out.version = argv[++i];
    else if (tok === '--emit-iss-only') out.emitIssOnly = resolve(argv[++i]);
    else if (tok === '--iscc-path') out.isccPath = argv[++i];
    else if (tok === '--triple') out.triple = argv[++i];
    else if (tok === '--package-msd') out.packageMsd = resolve(argv[++i]);
    else if (tok === '--with-portable') out.withPortable = true;
    else if (tok === '--smoke') out.smoke = true;
    else if (tok === '--require-iscc') out.requireIscc = true;
    else if (tok === '--skip-build') out.skipBuild = true;
    else throw new Error(`Unknown argument: ${tok}`);
  }
  return out;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.emitIssOnly) {
    mkdirSync(dirname(opts.emitIssOnly), { recursive: true });
    writeFileSync(
      opts.emitIssOnly,
      renderAikvmBridgeIss({
        version: opts.version,
        exeSourcePath: join(opts.outDir, AIKVM_BRIDGE_EXE),
        outputDir: opts.outDir,
      }),
    );
    return;
  }

  mkdirSync(opts.outDir, { recursive: true });
  const signingConfig = resolveWindowsSigningConfig(process.env, {
    requireSigning: !opts.smoke,
    missingSigningErrorMessage:
      'Release imcodes-aikvm-bridge build requires Azure Artifact Signing or paired PFX signing env vars (pass --smoke only for local unsigned smoke artifacts).',
  });

  const installedExe = join(opts.outDir, AIKVM_BRIDGE_EXE);
  const portableExe = join(opts.outDir, AIKVM_BRIDGE_PORTABLE_EXE);

  if (!opts.skipBuild) {
    execFileSync(
      'cargo',
      [
        'build',
        '--release',
        '-p',
        'imcodes-aikvm-bridge',
        '--features',
        'uiaccess',
        '--target',
        opts.triple,
      ],
      { cwd: REPO_ROOT, stdio: 'inherit', env: { ...process.env, IMCODES_AIKVM_BRIDGE_UIACCESS: '1' } },
    );
    copyFileSync(
      join(REPO_ROOT, 'target', opts.triple, 'release', AIKVM_BRIDGE_EXE),
      installedExe,
    );

    if (opts.withPortable) {
      execFileSync(
        'cargo',
        ['build', '--release', '-p', 'imcodes-aikvm-bridge', '--target', opts.triple],
        { cwd: REPO_ROOT, stdio: 'inherit', env: { ...process.env, IMCODES_AIKVM_BRIDGE_UIACCESS: '0' } },
      );
      copyFileSync(
        join(REPO_ROOT, 'target', opts.triple, 'release', AIKVM_BRIDGE_EXE),
        portableExe,
      );
    }
  }

  let exeSignInfo = {};
  if (process.platform === 'win32') {
    verifyManifestAsInvoker(installedExe);
    if (signingConfig) {
      exeSignInfo = signAndVerifyArtifact(installedExe, signingConfig);
      // Verify manifest survived Authenticode signing intact.
      verifyManifestAsInvoker(installedExe);
    }
    if (opts.withPortable && existsSync(portableExe)) {
      verifyManifestAsInvoker(portableExe);
      if (signingConfig) {
        const portableSignInfo = signAndVerifyArtifact(portableExe, signingConfig);
        verifyManifestAsInvoker(portableExe);
        writeArtifactManifest(portableExe, opts.version, { uiAccess: false, ...portableSignInfo });
      }
    }
  }
  writeArtifactManifest(installedExe, opts.version, { uiAccess: true, ...exeSignInfo });

  const issPath = join(opts.outDir, `${AIKVM_BRIDGE_SETUP_BASENAME}.iss`);
  writeFileSync(
    issPath,
    renderAikvmBridgeIss({
      version: opts.version,
      exeSourcePath: installedExe,
      outputDir: opts.outDir,
    }),
  );

  const iscc = findIsccExecutable(opts.isccPath);
  let setupExePath = null;
  if (iscc) {
    execFileSync(iscc, [issPath], { stdio: 'inherit' });
    setupExePath = join(opts.outDir, `${AIKVM_BRIDGE_SETUP_BASENAME}.exe`);
    let setupSignInfo = {};
    if (process.platform === 'win32' && signingConfig) {
      setupSignInfo = signAndVerifyArtifact(setupExePath, signingConfig);
    }
    writeArtifactManifest(setupExePath, opts.version, { installer: true, ...setupSignInfo });
  } else if (opts.requireIscc) {
    throw new Error('ISCC.exe not found while --require-iscc was specified');
  }

  if (opts.packageMsd) {
    const inputs = [setupExePath, existsSync(portableExe) ? portableExe : null, installedExe].filter(
      Boolean,
    );
    packageMsdIso(opts.packageMsd, inputs);
  }
}

const isEntrypoint = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main();
}
