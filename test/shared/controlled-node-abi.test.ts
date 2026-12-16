import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import edgeTargets from '../../shared/controlled-node-edge-targets.json' with { type: 'json' };
import { collectControlledNodeInputFiles } from '../../scripts/controlled-node-inputs-hash.mjs';
import { EDGE_TARGETS } from '../../scripts/build-edge-node.mjs';
import { TARGETS as COPY_HELPER_TARGETS } from '../../scripts/copy-edge-helper.mjs';
import { resolveBindControlledNodeTarget } from '../../src/bind/bind-controlled-node.js';
import { getEdgeHelperPlatformKey } from '../../src/daemon/rust-pty-host.js';
import {
  CONTROLLED_NODE_ABI_EDGE,
  CONTROLLED_NODE_ABI_GLIBC217,
  CONTROLLED_NODE_ABI_MODERN,
  CONTROLLED_NODE_ABI_PROFILES,
  enrollmentAbiDigest,
  isControlledNodeAbiTarget,
  normalizeControlledNodeAbiProfile,
} from '../../shared/controlled-node-abi.js';
import {
  CONTROLLED_NODE_ARCH_ARM64,
  CONTROLLED_NODE_ARCH_ARMV7,
  CONTROLLED_NODE_ARCH_X64,
  CONTROLLED_NODE_ARTIFACT_ARCH_UNIVERSAL,
  CONTROLLED_NODE_ARTIFACT_VARIANTS,
  CONTROLLED_NODE_CANONICAL_ARTIFACTS,
  CONTROLLED_NODE_OS_LINUX,
  CONTROLLED_NODE_OS_MAC,
  CONTROLLED_NODE_OS_WIN,
  compareControlledNodeArtifactPairs,
  controlledNodeArtifactFilename,
  controlledNodeArtifactKey,
  controlledNodeReleaseArtifactEntryKey,
  isCanonicalControlledNodePair,
  isControlledNodeArtifactCompatibleWithRuntime,
  isControlledNodeRuntimePair,
  normalizeControlledNodeArtifactPair,
} from '../../shared/controlled-node-artifacts.js';

describe('controlled-node edge ABI profile and artifact helpers', () => {
  it('exports edge profile metadata and normalizes all supported profiles fail-closed', () => {
    expect(CONTROLLED_NODE_ABI_EDGE).toBe('edge');
    expect(CONTROLLED_NODE_ABI_PROFILES.EDGE).toEqual({ id: 'edge' });

    expect(normalizeControlledNodeAbiProfile(undefined)).toBe(CONTROLLED_NODE_ABI_MODERN);
    expect(normalizeControlledNodeAbiProfile('modern')).toBe(CONTROLLED_NODE_ABI_MODERN);
    expect(normalizeControlledNodeAbiProfile('linux-glibc217')).toBe(CONTROLLED_NODE_ABI_GLIBC217);
    expect(normalizeControlledNodeAbiProfile('edge')).toBe(CONTROLLED_NODE_ABI_EDGE);

    for (const bad of [null, '', 'unknown', 'EDGE', 42, {}, []]) {
      expect(normalizeControlledNodeAbiProfile(bad)).toBeNull();
    }
  });

  it('validates ABI target matrices for edge without breaking modern or linux-glibc217 rules', () => {
    for (const [os, arch] of [
      ['linux', 'x64'],
      ['linux', 'arm64'],
      ['linux', 'armv7'],
      ['mac', 'universal'],
      ['mac', 'x64'],
      ['mac', 'arm64'],
      ['win', 'x64'],
    ] as const) {
      expect(isControlledNodeAbiTarget(os, arch, CONTROLLED_NODE_ABI_EDGE)).toBe(true);
    }

    for (const [os, arch] of [
      ['win', 'arm64'],
      ['win', 'universal'],
      ['linux', 'universal'],
      ['freebsd', 'x64'],
    ] as const) {
      expect(isControlledNodeAbiTarget(os, arch, CONTROLLED_NODE_ABI_EDGE)).toBe(false);
    }

    expect(isControlledNodeAbiTarget('linux', 'x64', CONTROLLED_NODE_ABI_GLIBC217)).toBe(true);
    expect(isControlledNodeAbiTarget('linux', 'arm64', CONTROLLED_NODE_ABI_GLIBC217)).toBe(false);
    expect(isControlledNodeAbiTarget('linux', 'armv7', CONTROLLED_NODE_ABI_GLIBC217)).toBe(false);
    expect(isControlledNodeAbiTarget('mac', 'universal', CONTROLLED_NODE_ABI_GLIBC217)).toBe(false);
    expect(isControlledNodeAbiTarget('win', 'x64', CONTROLLED_NODE_ABI_GLIBC217)).toBe(false);
    expect(isControlledNodeAbiTarget('linux', 'x64', 'unknown')).toBe(false);
  });

  it('resolves canonical artifact pairs, filenames, variants, and release entry keys for edge', () => {
    expect(CONTROLLED_NODE_CANONICAL_ARTIFACTS).toEqual([
      { os: 'win', arch: 'x64' },
      { os: 'mac', arch: 'universal' },
      { os: 'linux', arch: 'x64' },
    ]);

    expect(CONTROLLED_NODE_ARTIFACT_VARIANTS).toContainEqual({
      os: CONTROLLED_NODE_OS_LINUX, arch: CONTROLLED_NODE_ARCH_ARM64, abiProfile: CONTROLLED_NODE_ABI_EDGE,
    });
    expect(CONTROLLED_NODE_ARTIFACT_VARIANTS).toContainEqual({
      os: CONTROLLED_NODE_OS_LINUX, arch: CONTROLLED_NODE_ARCH_ARMV7, abiProfile: CONTROLLED_NODE_ABI_EDGE,
    });
    expect(CONTROLLED_NODE_ARTIFACT_VARIANTS).toContainEqual({
      os: CONTROLLED_NODE_OS_WIN, arch: CONTROLLED_NODE_ARCH_X64, abiProfile: CONTROLLED_NODE_ABI_EDGE,
    });
    expect(CONTROLLED_NODE_ARTIFACT_VARIANTS).toContainEqual({
      os: CONTROLLED_NODE_OS_MAC, arch: CONTROLLED_NODE_ARTIFACT_ARCH_UNIVERSAL, abiProfile: CONTROLLED_NODE_ABI_EDGE,
    });
    expect(CONTROLLED_NODE_ARTIFACT_VARIANTS).toContainEqual({
      os: CONTROLLED_NODE_OS_LINUX, arch: CONTROLLED_NODE_ARCH_X64, abiProfile: CONTROLLED_NODE_ABI_EDGE,
    });

    expect(controlledNodeArtifactFilename('win', 'x64', 'edge')).toBe('imcodes-edge.exe');
    expect(controlledNodeArtifactFilename('mac', 'universal', 'edge')).toBe('imcodes-edge-macos');
    expect(controlledNodeArtifactFilename('linux', 'x64', 'edge')).toBe('imcodes-edge-linux');
    expect(controlledNodeArtifactFilename('linux', 'arm64', 'edge')).toBe('imcodes-edge-linux-arm64');
    expect(controlledNodeArtifactFilename('linux', 'armv7', 'edge')).toBe('imcodes-edge-linux-armv7');
    expect(controlledNodeArtifactFilename('mac', 'arm64', 'edge')).toBeNull();
    expect(controlledNodeArtifactFilename('linux', 'arm64', 'modern')).toBeNull();
    expect(controlledNodeArtifactFilename('linux', 'arm64', 'linux-glibc217')).toBeNull();
    expect(controlledNodeArtifactFilename('linux', 'armv7', 'modern')).toBeNull();
    expect(controlledNodeArtifactFilename('linux', 'armv7', 'linux-glibc217')).toBeNull();
    expect(controlledNodeArtifactFilename('linux', 'x64', 'modern')).toBe('imcodes-node-linux');
    expect(controlledNodeArtifactFilename('linux', 'x64', 'linux-glibc217')).toBe('imcodes-node-linux-glibc217');

    expect(isCanonicalControlledNodePair('linux', 'arm64', 'edge')).toBe(true);
    expect(isCanonicalControlledNodePair('linux', 'armv7', 'edge')).toBe(true);
    expect(isCanonicalControlledNodePair('win', 'x64', 'edge')).toBe(true);
    expect(isCanonicalControlledNodePair('mac', 'universal', 'edge')).toBe(true);
    expect(isCanonicalControlledNodePair('linux', 'x64', 'edge')).toBe(true);
    expect(isCanonicalControlledNodePair('mac', 'arm64', 'edge')).toBe(false);
    expect(isCanonicalControlledNodePair('win', 'arm64', 'edge')).toBe(false);
    expect(isCanonicalControlledNodePair('linux', 'arm64')).toBe(false);
    expect(isCanonicalControlledNodePair('linux', 'arm64', 'modern')).toBe(false);
    expect(isCanonicalControlledNodePair('linux', 'arm64', 'linux-glibc217')).toBe(false);
    expect(isCanonicalControlledNodePair('linux', 'armv7')).toBe(false);
    expect(isCanonicalControlledNodePair('linux', 'armv7', 'modern')).toBe(false);
    expect(isCanonicalControlledNodePair('linux', 'armv7', 'linux-glibc217')).toBe(false);

    expect(controlledNodeArtifactKey('linux', 'arm64', 'edge')).toBe('linux:arm64:edge');
    expect(controlledNodeArtifactKey('linux', 'armv7', 'edge')).toBe('linux:armv7:edge');
    expect(controlledNodeReleaseArtifactEntryKey({ asset: 'node', os: 'linux', arch: 'arm64', abiProfile: 'edge' }))
      .toBe('node:linux:arm64:edge');
    expect(controlledNodeReleaseArtifactEntryKey({ asset: 'node', os: 'linux', arch: 'armv7', abiProfile: 'edge' }))
      .toBe('node:linux:armv7:edge');
  });

  it('normalizes edge macOS/Linux runtime targets while keeping modern/glibc217 linux arm64/armv7 rejected', () => {
    expect(normalizeControlledNodeArtifactPair('mac', 'arm64', 'edge')).toEqual({
      os: 'mac', arch: 'universal', abiProfile: 'edge',
    });
    expect(normalizeControlledNodeArtifactPair('mac', 'x64', 'edge')).toEqual({
      os: 'mac', arch: 'universal', abiProfile: 'edge',
    });
    expect(normalizeControlledNodeArtifactPair('linux', 'arm64', 'edge')).toEqual({
      os: 'linux', arch: 'arm64', abiProfile: 'edge',
    });
    expect(normalizeControlledNodeArtifactPair('linux', 'armv7', 'edge')).toEqual({
      os: 'linux', arch: 'armv7', abiProfile: 'edge',
    });
    expect(normalizeControlledNodeArtifactPair('win', 'x64', 'edge')).toEqual({
      os: 'win', arch: 'x64', abiProfile: 'edge',
    });
    expect(normalizeControlledNodeArtifactPair('linux', 'arm64', 'modern')).toBeNull();
    expect(normalizeControlledNodeArtifactPair('linux', 'arm64', 'linux-glibc217')).toBeNull();
    expect(normalizeControlledNodeArtifactPair('linux', 'armv7', 'modern')).toBeNull();
    expect(normalizeControlledNodeArtifactPair('linux', 'armv7', 'linux-glibc217')).toBeNull();

    expect(isControlledNodeRuntimePair('linux', 'arm64')).toBe(false);
    expect(isControlledNodeRuntimePair('linux', 'arm64', 'modern')).toBe(false);
    expect(isControlledNodeRuntimePair('linux', 'arm64', 'linux-glibc217')).toBe(false);
    expect(isControlledNodeRuntimePair('linux', 'arm64', 'edge')).toBe(true);
    expect(isControlledNodeRuntimePair('linux', 'armv7')).toBe(false);
    expect(isControlledNodeRuntimePair('linux', 'armv7', 'modern')).toBe(false);
    expect(isControlledNodeRuntimePair('linux', 'armv7', 'linux-glibc217')).toBe(false);
    expect(isControlledNodeRuntimePair('linux', 'armv7', 'edge')).toBe(true);

    expect(isControlledNodeArtifactCompatibleWithRuntime('linux', 'arm64', 'linux', 'arm64')).toBe(false);
    expect(isControlledNodeArtifactCompatibleWithRuntime('linux', 'arm64', 'linux', 'arm64', 'edge')).toBe(true);
    expect(isControlledNodeArtifactCompatibleWithRuntime('linux', 'armv7', 'linux', 'armv7')).toBe(false);
    expect(isControlledNodeArtifactCompatibleWithRuntime('linux', 'armv7', 'linux', 'armv7', 'edge')).toBe(true);
    expect(isControlledNodeArtifactCompatibleWithRuntime('mac', 'universal', 'mac', 'arm64', 'edge')).toBe(true);
    expect(isControlledNodeArtifactCompatibleWithRuntime('mac', 'universal', 'mac', 'x64', 'edge')).toBe(true);
  });

  it('orders modern < linux-glibc217 < edge deterministically and binds edge ticket digests safely', () => {
    const sorted = [...CONTROLLED_NODE_ARTIFACT_VARIANTS].reverse().sort(compareControlledNodeArtifactPairs);
    expect(sorted).toEqual([
      { os: 'win', arch: 'x64' },
      { os: 'win', arch: 'x64', abiProfile: 'edge' },
      { os: 'mac', arch: 'universal' },
      { os: 'mac', arch: 'universal', abiProfile: 'edge' },
      { os: 'linux', arch: 'x64' },
      { os: 'linux', arch: 'x64', abiProfile: 'linux-glibc217' },
      { os: 'linux', arch: 'x64', abiProfile: 'edge' },
      { os: 'linux', arch: 'arm64', abiProfile: 'edge' },
      { os: 'linux', arch: 'armv7', abiProfile: 'edge' },
    ]);

    const sha = 'd'.repeat(64);
    expect(enrollmentAbiDigest({ os: 'linux', arch: 'arm64', abiProfile: 'edge', sha256: sha, allowVariants: false }, 'edge')).toBe(sha);
    expect(enrollmentAbiDigest({ os: 'linux', arch: 'armv7', abiProfile: 'edge', sha256: sha, allowVariants: false }, 'edge')).toBe(sha);
    expect(enrollmentAbiDigest({ os: 'linux', arch: 'arm64', abiProfile: 'edge', sha256: sha, allowVariants: true }, 'modern')).toBeNull();
    expect(enrollmentAbiDigest({ os: 'linux', arch: 'armv7', abiProfile: 'edge', sha256: sha, allowVariants: true }, 'modern')).toBeNull();
    expect(enrollmentAbiDigest({ os: 'linux', arch: 'x64', abiProfile: 'modern', sha256: sha, variants: { edge: 'e'.repeat(64) }, allowVariants: true }, 'edge')).toBe('e'.repeat(64));
  });

  it('keeps shared/controlled-node-edge-targets.json as single source across TS, scripts, inputs hash, Rust, and workflows', () => {
    const repoRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));
    const armv7 = edgeTargets.LINUX_ARMV7;
    expect(CONTROLLED_NODE_ARCH_ARMV7).toBe(armv7.arch);
    expect(controlledNodeArtifactFilename(armv7.os, armv7.arch, CONTROLLED_NODE_ABI_EDGE)).toBe(armv7.fileName);

    // Input hash coverage
    const inputFiles = collectControlledNodeInputFiles(repoRoot);
    expect(inputFiles).toContain('shared/controlled-node-edge-targets.json');
    expect(inputFiles).toContain('scripts/controlled-node-edge-targets.mjs');

    // Shared host resolvers + scripts stay aligned with JSON source of truth
    expect(resolveBindControlledNodeTarget('linux', 'arm')).toEqual({ os: armv7.os, arch: armv7.arch });
    expect(resolveBindControlledNodeTarget('linux', armv7.arch)).toEqual({ os: armv7.os, arch: armv7.arch });
    expect(resolveBindControlledNodeTarget('win32', 'arm64')).toBeNull();
    expect(getEdgeHelperPlatformKey('linux', 'arm')).toBe(armv7.platformKey);
    expect(getEdgeHelperPlatformKey('linux', armv7.arch)).toBe(armv7.platformKey);
    expect(getEdgeHelperPlatformKey('win32', 'arm64')).toBeNull();
    expect(EDGE_TARGETS[armv7.buildTargetKey]).toEqual({
      fileName: armv7.fileName,
      os: armv7.os,
      arch: armv7.arch,
      rustTriples: armv7.rustTriples,
      binName: armv7.binName,
    });
    expect(COPY_HELPER_TARGETS).toContainEqual({
      platformKey: armv7.platformKey,
      artifactName: armv7.fileName,
      binName: armv7.binName,
    });

    // Cross-language Rust + Cargo + workflow alignment
    const configRs = readFileSync(join(repoRoot, 'crates', 'imcodes-edge', 'src', 'config.rs'), 'utf8');
    const upgradeRs = readFileSync(join(repoRoot, 'crates', 'imcodes-edge', 'src', 'upgrade.rs'), 'utf8');
    const cargoConfig = readFileSync(join(repoRoot, '.cargo', 'config.toml'), 'utf8');
    const buildEdgeWorkflow = readFileSync(join(repoRoot, '.github', 'workflows', 'build-edge-node.yml'), 'utf8');
    const ciWorkflow = readFileSync(join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf8');

    expect(configRs).toContain('#[cfg(target_arch = "arm")]');
    expect(configRs).toContain(`"${armv7.arch}"`);
    expect(upgradeRs).toContain(`("${armv7.fileName}", "${armv7.arch}")`);
    expect(cargoConfig).toContain(`[target.${armv7.rustTriples[0]}]`);
    for (const wf of [buildEdgeWorkflow, ciWorkflow]) {
      expect(wf).toContain(`target: ${armv7.buildTargetKey}`);
      expect(wf).toContain(`rust_target: ${armv7.rustTriples[0]}`);
      expect(wf).toContain(`artifact: ${armv7.fileName}`);
    }
  });
});
