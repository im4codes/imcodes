import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AIKVM_BRIDGE_EXE,
  AIKVM_BRIDGE_INSTALL_DIR,
  AIKVM_BRIDGE_RUN_VALUE,
  renderAikvmBridgeIss,
} from '../../scripts/build-aikvm-bridge-installer.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');

describe('imcodes-aikvm-bridge signing, manifest, and installer contracts', () => {
  it('embeds asInvoker with uiAccess=true for installed build and uiAccess=false for portable build', () => {
    const installedManifest = readFileSync(
      join(REPO_ROOT, 'crates/imcodes-aikvm-bridge/manifests/imcodes-aikvm-bridge-uiaccess.manifest'),
      'utf8',
    );
    const portableManifest = readFileSync(
      join(REPO_ROOT, 'crates/imcodes-aikvm-bridge/manifests/imcodes-aikvm-bridge-portable.manifest'),
      'utf8',
    );

    expect(installedManifest).toContain('requestedExecutionLevel level="asInvoker" uiAccess="true"');
    expect(portableManifest).toContain('requestedExecutionLevel level="asInvoker" uiAccess="false"');
    expect(installedManifest).not.toContain('requireAdministrator');
    expect(portableManifest).not.toContain('requireAdministrator');
  });

  it('generates transparent Program Files Inno Setup script with visible logon autostart and clean uninstall', () => {
    const iss = renderAikvmBridgeIss({
      version: '0.1.2',
      exeSourcePath: 'C:\\stage\\imcodes-aikvm-bridge.exe',
      outputDir: 'C:\\out',
    });

    expect(iss).toContain(`DefaultDirName=${AIKVM_BRIDGE_INSTALL_DIR}`);
    expect(iss).toContain('PrivilegesRequired=admin');
    expect(iss).toContain('SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Run');
    expect(iss).toContain(`ValueName: "${AIKVM_BRIDGE_RUN_VALUE}"`);
    expect(iss).toContain('Flags: uninsdeletevalue');
    expect(iss).toContain(`DestName: "${AIKVM_BRIDGE_EXE}"`);
    expect(iss).toContain('runasoriginaluser');
    expect(iss).toContain('Parameters: "--stop"');
    expect(iss).toContain(`taskkill.exe"; Parameters: "/IM ${AIKVM_BRIDGE_EXE} /F /T`);
    expect(iss).toContain('Type: dirifempty; Name: "{app}"');
  });

  it('reuses existing Azure Artifact Signing helper scripts in build script and workflow', () => {
    const scriptSrc = readFileSync(
      join(REPO_ROOT, 'scripts/build-aikvm-bridge-installer.mjs'),
      'utf8',
    );
    expect(scriptSrc).toContain("from './windows-signing-config.mjs'");
    expect(scriptSrc).toContain("'windows-sign-release-artifact.ps1'");
    expect(scriptSrc).toContain('buildWindowsSigningPsArgs');
    expect(scriptSrc).not.toContain('signtool.exe');

    const workflowSrc = readFileSync(
      join(REPO_ROOT, '.github/workflows/build-edge-node.yml'),
      'utf8',
    );
    expect(workflowSrc).toContain('scripts/build-aikvm-bridge-installer.mjs');
    expect(workflowSrc).toContain('setup-azure-artifact-signing');
    expect(workflowSrc).toContain("scripts\\windows-sign-release-artifact.ps1 -Mode Verify -ArtifactPath 'dist-aikvm-bridge\\imcodes-aikvm-bridge.exe'");
    expect(workflowSrc).toContain("scripts\\windows-sign-release-artifact.ps1 -Mode Verify -ArtifactPath 'dist-aikvm-bridge\\imcodes-aikvm-bridge-setup.exe'");
    expect(workflowSrc).toContain('imcodes-aikvm-bridge-win-x64');
  });

  it('keeps helper source free of process-hiding or injection APIs', () => {
    const winSrc = readFileSync(
      join(REPO_ROOT, 'crates/imcodes-aikvm-bridge/src/win_bridge.rs'),
      'utf8',
    );
    for (const forbidden of [
      'WriteProcessMemory',
      'CreateRemoteThread',
      'SetWindowsHookEx',
      'NtSetInformationProcess',
      'VirtualAllocEx',
      'LoadLibrary',
      'ShellExecuteEx',
      'runas',
    ]) {
      expect(winSrc).not.toContain(forbidden);
    }
  });
});
