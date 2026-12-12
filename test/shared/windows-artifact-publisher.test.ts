import { describe, expect, it } from 'vitest';
import {
  AZURE_ARTIFACT_SIGNING_EKU_OID,
  AZURE_ARTIFACT_SIGNING_PUBLISHER_ID,
  AZURE_ARTIFACT_SIGNING_ROOT_SHA256,
  AZURE_ARTIFACT_SIGNING_SUBJECT,
  WINDOWS_CODE_SIGNING_EKU_OID,
  areConsistentWindowsSignerManifestEntries,
  buildWindowsArtifactPublisherPowerShellHelpers,
  isTrustedWindowsSignerManifestEntry,
  isValidWindowsSignerIdentity,
  isValidWindowsSignerSha256,
} from '../../shared/windows-artifact-publisher.js';
import { replaceLiteralPlaceholders } from '../../shared/template-replace.js';
// @ts-expect-error plain .mjs build script
import { AZURE_ARTIFACT_SIGNING_PUBLISHER_ID as NODE_EXE_AZURE_PUBLISHER_ID } from '../../scripts/node-exe-artifacts.mjs';

const LEGACY_ANCHOR = 'a'.repeat(64);
const ROTATED_AZURE_LEAF_1 = 'b'.repeat(64);
const ROTATED_AZURE_LEAF_2 = 'c'.repeat(64);

describe('windows-artifact-publisher dual-trust helpers', () => {
  it('pins the exact Azure Artifact Signing root SHA-256, publisher ID, subject, and EKU OIDs', () => {
    expect(AZURE_ARTIFACT_SIGNING_ROOT_SHA256).toBe(
      '5367f20c7ade0e2bca790915056d086b720c33c1fa2a2661acf787e3292e1270',
    );
    expect(AZURE_ARTIFACT_SIGNING_PUBLISHER_ID).toBe('azure:e4fb3774-a811-4ea7-a5ff-e64fa131fd69');
    expect(NODE_EXE_AZURE_PUBLISHER_ID).toBe(AZURE_ARTIFACT_SIGNING_PUBLISHER_ID);
    expect(AZURE_ARTIFACT_SIGNING_SUBJECT).toEqual({
      CN: 'Lei Sun',
      O: 'Lei Sun',
      L: 'Kent',
      S: 'WA',
      C: 'US',
    });
    expect(WINDOWS_CODE_SIGNING_EKU_OID).toBe('1.3.6.1.5.5.7.3.3');
    expect(AZURE_ARTIFACT_SIGNING_EKU_OID).toBe('1.3.6.1.4.1.311.97.980526429.163243829.192580799.10579957');
  });

  it('validates leaf SHA-256 hashes and publisher identities strictly', () => {
    expect(isValidWindowsSignerSha256(LEGACY_ANCHOR)).toBe(true);
    expect(isValidWindowsSignerSha256(LEGACY_ANCHOR.toUpperCase())).toBe(false);
    expect(isValidWindowsSignerSha256('')).toBe(false);

    expect(isValidWindowsSignerIdentity(AZURE_ARTIFACT_SIGNING_PUBLISHER_ID)).toBe(true);
    expect(isValidWindowsSignerIdentity('azure:other')).toBe(false);
    expect(isValidWindowsSignerIdentity('self-signed')).toBe(false);
    expect(isValidWindowsSignerIdentity('')).toBe(false);
  });

  it('accepts legacy exact leaf or rotated Azure leaf with pinned publisher ID, and fails closed without a compiled anchor', () => {
    expect(isTrustedWindowsSignerManifestEntry({ signerSha256: LEGACY_ANCHOR }, LEGACY_ANCHOR)).toBe(true);
    expect(
      isTrustedWindowsSignerManifestEntry(
        { signerSha256: ROTATED_AZURE_LEAF_1, signerIdentity: AZURE_ARTIFACT_SIGNING_PUBLISHER_ID },
        LEGACY_ANCHOR,
      ),
    ).toBe(true);

    // Mismatched non-Azure leaf or spoofed identity is rejected.
    expect(isTrustedWindowsSignerManifestEntry({ signerSha256: ROTATED_AZURE_LEAF_1 }, LEGACY_ANCHOR)).toBe(false);
    expect(
      isTrustedWindowsSignerManifestEntry(
        { signerSha256: ROTATED_AZURE_LEAF_1, signerIdentity: 'azure:00000000-0000-0000-0000-000000000000' },
        LEGACY_ANCHOR,
      ),
    ).toBe(false);

    // Empty / non-hex compiled trust anchor (dev build) always fails closed even with Azure identity.
    expect(
      isTrustedWindowsSignerManifestEntry(
        { signerSha256: ROTATED_AZURE_LEAF_1, signerIdentity: AZURE_ARTIFACT_SIGNING_PUBLISHER_ID },
        '',
      ),
    ).toBe(false);
    expect(
      isTrustedWindowsSignerManifestEntry(
        { signerSha256: ROTATED_AZURE_LEAF_1, signerIdentity: AZURE_ARTIFACT_SIGNING_PUBLISHER_ID },
        'bad-anchor',
      ),
    ).toBe(false);
  });

  it('checks cross-component consistency across shared legacy leaves and Azure rotated leaves', () => {
    expect(areConsistentWindowsSignerManifestEntries([
      { signerSha256: LEGACY_ANCHOR },
      { signerSha256: LEGACY_ANCHOR },
    ])).toBe(true);
    expect(areConsistentWindowsSignerManifestEntries([
      { signerSha256: ROTATED_AZURE_LEAF_1, signerIdentity: AZURE_ARTIFACT_SIGNING_PUBLISHER_ID },
      { signerSha256: ROTATED_AZURE_LEAF_2, signerIdentity: AZURE_ARTIFACT_SIGNING_PUBLISHER_ID },
    ])).toBe(true);

    // Differing leaves without Azure identity on ALL entries are rejected.
    expect(areConsistentWindowsSignerManifestEntries([
      { signerSha256: ROTATED_AZURE_LEAF_1, signerIdentity: AZURE_ARTIFACT_SIGNING_PUBLISHER_ID },
      { signerSha256: ROTATED_AZURE_LEAF_2 },
    ])).toBe(false);
    expect(areConsistentWindowsSignerManifestEntries([
      { signerSha256: LEGACY_ANCHOR },
      { signerSha256: ROTATED_AZURE_LEAF_1 },
    ])).toBe(false);
  });

  it('emits strict PowerShell Subject RDN, dual-EKU, timestamp-safe X509Chain, and Root CA pin checks without touching LocalMachine\\Root', () => {
    const ps = buildWindowsArtifactPublisherPowerShellHelpers();
    expect(ps).toContain('function Get-ImcodesCertificateSha256');
    expect(ps).toContain('function Test-ImcodesAzureArtifactSigningCert');
    expect(ps).toContain('function Test-ImcodesTrustedReleaseSigner');
    expect(ps).toContain('$rdnLines.Count -ne 5');
    expect(ps).toContain("if ($key -eq 'ST') { $key = 'S' }");
    expect(ps).toContain('if ($seen.ContainsKey($key)) { return $false }');
    expect(ps).toContain("if ($seen['CN'] -cne 'Lei Sun')");
    expect(ps).toContain("if ($seen['O'] -cne 'Lei Sun')");
    expect(ps).toContain("if ($seen['L'] -cne 'Kent')");
    expect(ps).toContain("if ($seen['S'] -ine 'WA')");
    expect(ps).toContain("if ($seen['C'] -cne 'US')");
    expect(ps).toContain(WINDOWS_CODE_SIGNING_EKU_OID);
    expect(ps).toContain(AZURE_ARTIFACT_SIGNING_EKU_OID);
    expect(ps).toContain(AZURE_ARTIFACT_SIGNING_ROOT_SHA256);
    expect(ps).toContain('$chain.ChainPolicy.VerificationTime = $certificate.NotBefore.AddSeconds(1)');
    expect(ps).toContain('[string]$expectedManifestIdentity = \'\'');
    expect(ps).toContain(`if ($expectedManifestIdentity -cne '${AZURE_ARTIFACT_SIGNING_PUBLISHER_ID}') { return $false }`);
    // Exact manifest leaf check and explicit identity check must precede the legacy SHA-256 early-return.
    const manifestIdx = ps.indexOf('if ($actualSha256 -cne $expectedManifestSha256)');
    const identityIdx = ps.indexOf('if (-not [string]::IsNullOrEmpty($expectedManifestIdentity))');
    const legacyIdx = ps.indexOf('if ($actualSha256 -ceq $expectedLegacySha256)');
    expect(manifestIdx).toBeGreaterThan(-1);
    expect(identityIdx).toBeGreaterThan(manifestIdx);
    expect(legacyIdx).toBeGreaterThan(identityIdx);
    expect(ps).not.toContain('LocalMachine\\Root');
    expect(ps).toContain("if ($expectedLegacySha256 -notmatch '^[a-f0-9]{64}$') { return $false }");
  });

  it('replaces multiple placeholders and $ metacharacters literally without RegExp replacement expansion', () => {
    const rendered = replaceLiteralPlaceholders('HEAD:__T__:MID:__T__:TAIL', [
      ['__T__', "$' $& $` $0 $1 $_"],
    ]);
    expect(rendered).toBe("HEAD:$' $& $` $0 $1 $_:MID:$' $& $` $0 $1 $_:TAIL");

    const regexRendered = replaceLiteralPlaceholders('A:__X__:B:__X__:C', [
      [/__X__/g, "$' $& $` $1"],
    ]);
    expect(regexRendered).toBe("A:$' $& $` $1:B:$' $& $` $1:C");

    // Empty string pattern must be a no-op (never split characters) and
    // overlapping/self-containing replacements must not re-scan inserted text.
    expect(replaceLiteralPlaceholders('abc', [['', 'X']])).toBe('abc');
    expect(replaceLiteralPlaceholders('aaa', [['aa', 'b']])).toBe('ba');
    expect(
      replaceLiteralPlaceholders('__T__:__T__', [['__T__', '__T__$1']]),
    ).toBe('__T__$1:__T__$1');
  });
});
