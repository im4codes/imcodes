import { describe, expect, it, vi } from 'vitest';
import type { execFile } from 'node:child_process';
import {
  decodePowerShellClixml,
  installWindowsReleasePublisherTrust,
  verifyWindowsAuthenticodeSigners,
} from '../../src/node/windows-artifact-trust.js';
import { AZURE_ARTIFACT_SIGNING_PUBLISHER_ID } from '../../shared/windows-artifact-publisher.js';

function successfulRunner(capture: string[]): typeof execFile {
  return vi.fn((file: string, args: readonly string[], options: unknown, callback: (error: Error | null) => void) => {
    capture.push(file, ...args, JSON.stringify(options));
    callback(null);
    return {} as never;
  }) as unknown as typeof execFile;
}

function decodedScript(capture: string[]): string {
  const encodedIndex = capture.indexOf('-EncodedCommand') + 1;
  return Buffer.from(capture[encodedIndex]!, 'base64').toString('utf16le');
}

/** execFile stub that fails the way PowerShell actually fails. */
function failingRunner(stderr: string, extra: Record<string, unknown> = {}): typeof execFile {
  return vi.fn((
    _file: string,
    _args: readonly string[],
    _options: unknown,
    callback: (error: Error | null, stdout: string, stderrOut: string) => void,
  ) => {
    callback(Object.assign(new Error('Command failed'), extra), '', stderr);
    return {} as never;
  }) as unknown as typeof execFile;
}

describe('Windows release publisher trust failure reporting', () => {
  it('carries the script\'s own reason instead of a bare boolean', async () => {
    // Each of these is a distinct throw in the trust script. Collapsing them
    // into one message is what left a real failed install undiagnosable.
    const reasons = [
      'release signer certificate is missing',
      'release signer does not match the compiled trust anchor',
      'release signer is not valid for code signing',
      'release publisher trust installation did not validate the executable',
      'trusted release signer changed during installation',
    ];
    for (const reason of reasons) {
      const outcome = await installWindowsReleasePublisherTrust(
        'C:\\Users\\test\\Downloads\\imcodes-node.exe',
        'a'.repeat(64),
        failingRunner(`${reason}\r\nAt line:22 char:35\r\n+     throw 'x'\r\n+     ~~~~~~~~~`),
      );
      expect(outcome).toEqual({ ok: false, detail: reason });
    }
  });

  it('unwraps the CLIXML envelope PowerShell emits when stderr is redirected', async () => {
    // Captured verbatim from Windows 10 19045. stderr is always redirected here
    // because the caller captures it, so powershell.exe serializes error records
    // instead of writing text — and reading the first line of that stream gave a
    // real operator the literal string "#< CLIXML" as their failure reason.
    // Note the position header is localized; an English-only filter would keep it.
    const realClixml = '#< CLIXML\r\n'
      + '<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04">'
      + '<S S="Error">release signer does not match the compiled trust anchor_x000D__x000A_</S>'
      + '<S S="Error">所在位置 行:1 字符: 1_x000D__x000A_</S>'
      + "<S S=\"Error\">+ throw 'release signer does not match the compiled trust anchor'_x000D__x000A_</S>"
      + '<S S="Error">+ ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~_x000D__x000A_</S>'
      + '<S S="Error">    + CategoryInfo          : OperationStopped: (release signer ...ed trust anchor:String) [], RuntimeException_x000D__x000A_</S>'
      + '<S S="Error">    + FullyQualifiedErrorId : release signer does not match the compiled trust anchor_x000D__x000A_</S>'
      + '<S S="Error"> _x000D__x000A_</S></Objs>';

    const outcome = await installWindowsReleasePublisherTrust(
      'C:\\Users\\test\\Downloads\\imcodes-node.exe',
      'a'.repeat(64),
      failingRunner(realClixml),
    );
    expect(outcome).toEqual({
      ok: false,
      detail: 'release signer does not match the compiled trust anchor',
    });
  });

  it('decodes escapes and entities without double-decoding an ampersand', () => {
    expect(decodePowerShellClixml('plain text, not CLIXML')).toBe('plain text, not CLIXML');
    const encoded = '#< CLIXML\r\n<Objs><S S="Error">a &amp;lt; b_x000D__x000A_</S></Objs>';
    // `&amp;lt;` is a literal "&lt;", not an encoded "<".
    expect(decodePowerShellClixml(encoded)).toBe('a &lt; b\r\n');
  });

  it('strips PowerShell position noise and the script-name prefix', async () => {
    const outcome = await installWindowsReleasePublisherTrust(
      'C:\\Users\\test\\Downloads\\imcodes-node.exe',
      'a'.repeat(64),
      failingRunner('C:\\Windows\\Temp\\t.ps1 : Access is denied.\r\nAt line:1 char:1\r\n+ ~~~~\r\n    + CategoryInfo : SecurityError'),
    );
    expect(outcome).toEqual({ ok: false, detail: 'Access is denied.' });
  });

  it('names a timeout as a timeout rather than an empty reason', async () => {
    const outcome = await installWindowsReleasePublisherTrust(
      'C:\\Users\\test\\Downloads\\imcodes-node.exe',
      'a'.repeat(64),
      failingRunner('', { killed: true }),
    );
    expect(outcome.ok).toBe(false);
    expect(outcome.detail).toMatch(/did not finish within \d+s/);
  });
});

describe('Windows release artifact trust', () => {
  it('verifies every launch against a valid chain and the exact raw-DER signer hash', async () => {
    const calls: string[] = [];
    const signer = 'a'.repeat(64);
    await expect(verifyWindowsAuthenticodeSigners(
      ['C:\\ProgramData\\imcodes-node\\open-computer-use.exe'],
      signer,
      successfulRunner(calls),
    )).resolves.toBe(true);
    const script = decodedScript(calls);
    expect(script).toContain("Join-Path $PSHOME 'Modules\\Microsoft.PowerShell.Security\\Microsoft.PowerShell.Security.psd1'");
    expect(script.indexOf('Import-Module -Name $securityModulePath -ErrorAction Stop'))
      .toBeLessThan(script.indexOf('Get-AuthenticodeSignature'));
    expect(script).toContain('Get-AuthenticodeSignature');
    expect(script).toContain('SignatureStatus]::Valid');
    expect(script).toContain('SignerCertificate.RawData');
    expect(script).toContain(signer);
  });

  it('installs only the anchored public code-signing leaf into machine publisher stores', async () => {
    const calls: string[] = [];
    const signer = 'b'.repeat(64);
    await expect(installWindowsReleasePublisherTrust(
      'C:\\Users\\test\\Downloads\\imcodes-node.exe',
      signer,
      successfulRunner(calls),
    )).resolves.toEqual({ ok: true, detail: '' });
    const script = decodedScript(calls);
    expect(script).toContain("$codeSigningOid = '1.3.6.1.5.5.7.3.3'");
    // Both anchor stores are covered, and the Cert: path is derived from the
    // store name so the presence probe and the write cannot target different stores.
    expect(script).toContain("$anchorStoreNames = @('TrustedPeople', 'TrustedPublisher')");
    expect(script).toContain("Get-ChildItem -LiteralPath ('Cert:\\LocalMachine\\' + $storeName)");
    // Trusted for our own artifacts only, never promoted to a machine-wide CA.
    expect(script).not.toContain('LocalMachine\\Root');
    // Only the public leaf ever leaves the signature; no private key material.
    expect(script).not.toContain('Export-PfxCertificate');
    expect(script).toContain('$certificate.RawData');
    expect(script).toContain('Microsoft.PowerShell.Security\\Microsoft.PowerShell.Security.psd1');
    // Import-Certificate cannot create a LocalMachine store that does not exist
    // yet, so it failed with E_ACCESSDENIED on every fresh Windows install.
    // X509Store.Open(ReadWrite) creates it. That also removed the only PKI
    // cmdlet, so the PKI module is no longer required (slimmed Windows images
    // ship without it), and the certificate is no longer written to disk.
    expect(script).not.toContain('Import-Certificate');
    expect(script).not.toContain('Modules\\PKI\\PKI.psd1');
    expect(script).not.toContain('[IO.File]::WriteAllBytes');
    expect(script).not.toContain('$temporaryCertificate');
    expect(script).toContain('X509Certificates.OpenFlags]::ReadWrite');
    expect(script).toContain('if ($actual -cne $expected)');
    expect(script).toContain('if (-not $hasCodeSigningEku)');
    // The anchor and EKU checks must both gate the store write.
    const storeWrite = script.indexOf('foreach ($storeName in $anchorStoreNames)');
    expect(storeWrite).toBeGreaterThan(-1);
    expect(script.indexOf("throw 'release signer does not match the compiled trust anchor'"))
      .toBeLessThan(storeWrite);
    expect(script.indexOf("throw 'release signer is not valid for code signing'"))
      .toBeLessThan(storeWrite);
    expect(script).toContain('Test-AnchoredCertificateInStore');
    expect(script.indexOf('Test-AnchoredCertificateInStore')).toBeLessThan(storeWrite);
    // A store that cannot be written is reported, not silently swallowed, and
    // the final revalidation still decides the outcome.
    expect(script).toContain("$storeFailures -join '; '");
    expect(script).toContain(signer);
    expect(calls.at(-1)).toContain('"timeout":60000');
    expect(calls.at(-1)).toContain('"maxBuffer":65536');
  });

  it('fails closed without a compiled-style signer anchor', async () => {
    const run = vi.fn();
    await expect(installWindowsReleasePublisherTrust('C:\\x.exe', '', run as never))
      .resolves.toEqual({ ok: false, detail: 'no compiled release trust anchor' });
    await expect(verifyWindowsAuthenticodeSigners(['C:\\x.exe'], 'bad', run as never)).resolves.toBe(false);
    await expect(
      verifyWindowsAuthenticodeSigners(['C:\\x.exe'], 'a'.repeat(64), run as never, {
        expectedManifestSignerSha256: 'not-a-sha256',
      }),
    ).resolves.toBe(false);
    await expect(
      verifyWindowsAuthenticodeSigners(['C:\\x.exe', 'C:\\y.dll'], 'a'.repeat(64), run as never, {
        expectedManifestSignerSha256: ['b'.repeat(64)],
      }),
    ).resolves.toBe(false);
    await expect(
      verifyWindowsAuthenticodeSigners(['C:\\x.exe'], 'a'.repeat(64), run as never, {
        expectedManifestSignerSha256: 'b'.repeat(64),
        expectedManifestSignerIdentity: 'azure:rogue',
      }),
    ).resolves.toBe(false);
    await expect(
      verifyWindowsAuthenticodeSigners(['C:\\x.exe', 'C:\\y.dll'], 'a'.repeat(64), run as never, {
        expectedManifestSignerSha256: ['b'.repeat(64), 'a'.repeat(64)],
        expectedManifestSignerIdentity: [AZURE_ARTIFACT_SIGNING_PUBLISHER_ID],
      }),
    ).resolves.toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  it('supports dual-trust PowerShell verification and per-path manifest leaf and identity binding', async () => {
    const anchor = 'a'.repeat(64);
    const rotated = 'b'.repeat(64);
    const scripts: string[] = [];
    const run = ((_file: string, args: readonly string[], _opts: unknown, cb: (err: null, out: string, errOut: string) => void) => {
      const encoded = args[args.indexOf('-EncodedCommand') + 1]!;
      scripts.push(Buffer.from(encoded, 'base64').toString('utf16le'));
      cb(null, '', '');
    }) as unknown as typeof import('node:child_process').execFile;

    await expect(
      verifyWindowsAuthenticodeSigners(['C:\\worker.exe', 'C:\\vd.dll'], anchor, run, {
        expectedManifestSignerSha256: [rotated, anchor],
        expectedManifestSignerIdentity: [AZURE_ARTIFACT_SIGNING_PUBLISHER_ID, undefined],
      }),
    ).resolves.toBe(true);
    expect(scripts).toHaveLength(1);
    expect(scripts[0]).toContain('Test-ImcodesTrustedReleaseSigner $signature $expected $expectedManifest $expectedIdentity');
    expect(scripts[0]).toContain(Buffer.from(JSON.stringify([rotated, anchor]), 'utf8').toString('base64'));
    expect(scripts[0]).toContain(Buffer.from(JSON.stringify([AZURE_ARTIFACT_SIGNING_PUBLISHER_ID, '']), 'utf8').toString('base64'));
    expect(scripts[0]).toContain('SignerCertificate.RawData');
  });
});
