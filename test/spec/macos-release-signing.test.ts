import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, it, expect, vi } from 'vitest';
import {
  appendCodesignKeychainArgs,
  assertSigningMaterialRemoved,
  buildNotarizationRecord,
  buildSecurityFindIdentityArgs,
  buildUnstapledNotarizationRecord,
  findMacosMetadataFiles,
  formatNotarizationLogSummary,
  importSigningIdentity,
  isMacosAppleDoubleEntryName,
  isMacosMetadataEntryName,
  isTransientCodesignTimestampFailure,
  MACOS_CODESIGN_TIMESTAMP_RETRY_DELAYS_SECONDS,
  MACOS_NOTARY_SUBMIT_RETRY_DELAYS_SECONDS,
  MACOS_RELEASE_SIGNING_TOOLS,
  macosArtifactCanBeSubmittedDirectly,
  macosArtifactSupportsStapling,
  notarizeAndStaple,
  notarizeExecutable,
  notarizeExecutableAsync,
  parseKeychainSearchList,
  parseNotarizationSubmission,
  removeSigningMaterial,
  resolveCleanupExtraPaths,
  resolveKeychainSearchListLockDir,
  resolveMacosReleaseKeychainPath,
  runCodesignWithTimestampRetry,
  selectDeveloperIdSigningIdentity,
  signInstallerPackage,
  stripMacosMetadataFiles,
  withKeychainSearchListLock,
} from '../../scripts/macos-release-signing.mjs';
import { readSource } from '../helpers/read-source.js';

const TEAM = 'M675E26Q67';
const DEV_ID_LINE = `  1) ${'A'.repeat(40)} "Developer ID Application: Lei Sun (${TEAM})"`;

describe('macOS release signing identity selection', () => {
  it('returns the fingerprint, because a common name can match more than one certificate', () => {
    const identity = selectDeveloperIdSigningIdentity(
      `${DEV_ID_LINE}\n     1 valid identities found\n`,
      { teamId: TEAM },
    );
    expect(identity.sha1).toBe('A'.repeat(40));
    expect(identity.commonName).toBe(`Developer ID Application: Lei Sun (${TEAM})`);
  });

  it('names the Apple Development mistake instead of failing later at notarization', () => {
    // This is the exact certificate a machine has when nobody has created a
    // Developer ID yet. It signs without complaint, so the failure would
    // otherwise surface as an opaque notarization rejection minutes later.
    expect(() => selectDeveloperIdSigningIdentity(
      `  1) ${'B'.repeat(40)} "Apple Development: Lei Sun (9N4BU2QZ39)"\n     1 valid identities found\n`,
      { teamId: TEAM },
    )).toThrow(/Apple Development.*not "Developer ID Application"/su);
  });

  it('refuses to guess between two Developer ID certificates for the same team', () => {
    // Keychain order is not a release decision. Two valid certificates means a
    // person has to say which one signed the build.
    const output = [
      DEV_ID_LINE,
      `  2) ${'C'.repeat(40)} "Developer ID Application: Lei Sun (${TEAM})"`,
      '     2 valid identities found',
    ].join('\n');
    expect(() => selectDeveloperIdSigningIdentity(output, { teamId: TEAM }))
      .toThrow(/refusing to guess/u);
  });

  it('rejects a Developer ID belonging to a different team', () => {
    expect(() => selectDeveloperIdSigningIdentity(
      `  1) ${'D'.repeat(40)} "Developer ID Application: Someone Else (ZZZZZZZZZZ)"\n`,
      { teamId: TEAM },
    )).toThrow(/no Developer ID Application certificate belongs to team M675E26Q67/u);
  });

  it('rejects an empty keychain and a malformed team id before touching any tool', () => {
    expect(() => selectDeveloperIdSigningIdentity('', { teamId: TEAM }))
      .toThrow(/no code-signing identities/u);
    expect(() => selectDeveloperIdSigningIdentity(DEV_ID_LINE, { teamId: 'nope' }))
      .toThrow(/10-character Apple Team ID/u);
  });
});

describe('notarization result handling', () => {
  const submissionId = '2efe2717-52ef-43a5-96dc-0797e4ca1041';

  it('accepts only an Accepted submission', () => {
    const parsed = parseNotarizationSubmission(JSON.stringify({ id: submissionId, status: 'Accepted' }));
    expect(parsed).toEqual({ submissionId, status: 'Accepted' });
  });

  it('treats Invalid as a failure even though notarytool exits 0', () => {
    // `notarytool submit --wait` reports rejection through its payload, not its
    // exit code. Trusting the exit code would ship an unnotarized binary that
    // every later check still describes as "signed".
    expect(() => parseNotarizationSubmission(JSON.stringify({ id: submissionId, status: 'Invalid' })))
      .toThrow(/notarization was not accepted: status=Invalid/u);
  });

  it('rejects a payload that is not JSON or has no submission id', () => {
    expect(() => parseNotarizationSubmission('not json')).toThrow(/did not return JSON/u);
    expect(() => parseNotarizationSubmission(JSON.stringify({ status: 'Accepted' })))
      .toThrow(/missing an id/u);
  });

  it('builds exactly the record shape the artifact schema accepts', () => {
    const record = buildNotarizationRecord({
      submission: { submissionId, status: 'Accepted' },
      ticketSha256: 'a'.repeat(64),
      stapled: true,
      stapleValidated: true,
    });
    expect(record).toEqual({
      status: 'accepted',
      submissionId,
      ticketSha256: 'a'.repeat(64),
      stapled: true,
      stapleValidated: true,
    });
    expect(Object.keys(record).sort())
      .toEqual(['stapleValidated', 'stapled', 'status', 'submissionId', 'ticketSha256']);
  });

  it('refuses to claim a ticket it did not verify', () => {
    const submission = { submissionId, status: 'Accepted' };
    expect(() => buildNotarizationRecord({
      submission, ticketSha256: 'a'.repeat(64), stapled: true, stapleValidated: false,
    })).toThrow(/unstapled or unvalidated/u);
    expect(() => buildNotarizationRecord({
      submission, ticketSha256: 'NOTAHASH', stapled: true, stapleValidated: true,
    })).toThrow(/lowercase sha256/u);
  });
});

describe('signing material cleanup', () => {
  const keychainPath = '/tmp/imcodes-macos-release-signing.keychain-db';

  it('passes only when the keychain is unlisted and no files remain', () => {
    expect(() => assertSigningMaterialRemoved({
      keychainPath,
      keychainListOutput: '    "/Users/runner/Library/Keychains/login.keychain-db"\n',
      remainingPaths: [],
    })).not.toThrow();
  });

  it('fails while the keychain is still on the search list', () => {
    // A deleted file whose keychain entry survives still means the runner is
    // carrying release-signing state into whatever runs next.
    expect(() => assertSigningMaterialRemoved({
      keychainPath,
      keychainListOutput: `    "${keychainPath}"\n`,
      remainingPaths: [],
    })).toThrow(/cleanup was incomplete/u);
  });

  it('fails while any private-key file remains on disk', () => {
    expect(() => assertSigningMaterialRemoved({
      keychainPath,
      keychainListOutput: '',
      remainingPaths: [`${keychainPath}.p12`],
    })).toThrow(/cleanup was incomplete.*\.p12/su);
  });
});

describe('artifacts that cannot carry a notarization ticket', () => {
  // Confirmed against a real notarized binary, not inferred: stapling a bare
  // Mach-O fails with error 73, and stapling a zip is refused outright. The
  // distinction decides whether a release verifies offline, so it is encoded
  // rather than left as folklore.
  it('knows which formats a ticket can be attached to', () => {
    expect(macosArtifactSupportsStapling('/build/aiDesk.app')).toBe(true);
    expect(macosArtifactSupportsStapling('/build/aiDesk.app/')).toBe(true);
    expect(macosArtifactSupportsStapling('/build/imcodes.dmg')).toBe(true);
    expect(macosArtifactSupportsStapling('/build/imcodes.pkg')).toBe(true);
    expect(macosArtifactSupportsStapling('/build/imcodes-node-macos')).toBe(false);
    expect(macosArtifactSupportsStapling('/build/imcodes-node-macos.zip')).toBe(false);
  });

  it('records the weaker fact plainly instead of claiming a stapled ticket', () => {
    const record = buildUnstapledNotarizationRecord({
      submission: { submissionId: 'sub-1', status: 'Accepted' },
      ticketSha256: 'b'.repeat(64),
      artifactPath: '/build/imcodes-node-macos',
    });
    expect(record.status).toBe('accepted');
    expect(record.stapled).toBe(false);
    expect(record.stapleValidated).toBe(false);
    // The reason travels with the record, so a reader does not have to guess
    // whether stapling was skipped or forgotten.
    expect(record.unstapledReason).toBe('artifact_format_cannot_carry_a_ticket');
  });

  it('refuses to be used as a way around stapling something staplable', () => {
    // Without this, "notarized but unstapled" becomes the easy path for every
    // artifact, and releases quietly stop verifying offline.
    expect(() => buildUnstapledNotarizationRecord({
      submission: { submissionId: 'sub-1', status: 'Accepted' },
      ticketSha256: 'b'.repeat(64),
      artifactPath: '/build/aiDesk.app',
    })).toThrow(/can be stapled/u);
  });

  it('holds the same evidence bar as the stapled record', () => {
    expect(() => buildUnstapledNotarizationRecord({
      submission: null,
      ticketSha256: 'b'.repeat(64),
      artifactPath: '/build/imcodes-node-macos',
    })).toThrow(/parsed submission/u);
    expect(() => buildUnstapledNotarizationRecord({
      submission: { submissionId: 'sub-1', status: 'Accepted' },
      ticketSha256: 'NOTAHASH',
      artifactPath: '/build/imcodes-node-macos',
    })).toThrow(/sha256/u);
  });
});

describe('what may be submitted versus what may be stapled', () => {
  // These are two different questions with two different answers, and
  // conflating them is not theoretical: submitting a .app directly is how CI
  // failed, with "must be a zip archive (.zip), flat installer package (.pkg),
  // or UDIF disk image (.dmg)". A local test that zipped the bundle by hand
  // before submitting never exercised the code that does not.
  it('accepts only containers for submission', () => {
    expect(macosArtifactCanBeSubmittedDirectly('/build/aiDesk.dmg')).toBe(true);
    expect(macosArtifactCanBeSubmittedDirectly('/build/aiDesk.pkg')).toBe(true);
    expect(macosArtifactCanBeSubmittedDirectly('/build/aiDesk.zip')).toBe(true);
    // The two that must be packed first.
    expect(macosArtifactCanBeSubmittedDirectly('/build/aiDesk.app')).toBe(false);
    expect(macosArtifactCanBeSubmittedDirectly('/build/imcodes-node-macos')).toBe(false);
  });

  it('disagrees with the stapling rule exactly where it should', () => {
    // A .app can hold a ticket but cannot be sent; a .zip can be sent but
    // cannot hold one. Any implementation that uses one rule for both is
    // wrong for both of these.
    expect(macosArtifactSupportsStapling('/build/aiDesk.app')).toBe(true);
    expect(macosArtifactCanBeSubmittedDirectly('/build/aiDesk.app')).toBe(false);

    expect(macosArtifactSupportsStapling('/build/aiDesk.zip')).toBe(false);
    expect(macosArtifactCanBeSubmittedDirectly('/build/aiDesk.zip')).toBe(true);
  });

  it('packs a bundle for submission and staples the bundle, never the archive', () => {
    // The archive is a transport detail that gets deleted; a ticket stapled to
    // it would be thrown away with it.
    const source = readSource('scripts/macos-release-signing.mjs');
    expect(source).toContain("'-c', '-k', '--keepParent'");
    expect(source).toContain("run(MACOS_RELEASE_SIGNING_TOOLS.xcrun, ['stapler', 'staple', artifactPath])");
    expect(source).toContain('rmSync(uploadPath, { force: true })');
  });

  it('queries keychain without -p codesigning for Developer ID Installer certificates (F7)', () => {
    expect(buildSecurityFindIdentityArgs('/tmp/release.keychain', 'installer')).toEqual([
      'find-identity',
      '-v',
      '/tmp/release.keychain',
    ]);
    expect(buildSecurityFindIdentityArgs('/tmp/release.keychain', 'application')).toEqual([
      'find-identity',
      '-v',
      '-p',
      'codesigning',
      '/tmp/release.keychain',
    ]);
    const source = readSource('scripts/macos-release-signing.mjs');
    expect(source).toContain('buildSecurityFindIdentityArgs(keychainPath, certificateType)');
  });
});

describe('macOS codesign --timestamp transient TSA retry', () => {
  it('classifies transient TSA failures while leaving certificate and entitlement errors non-retryable', () => {
    expect(
      isTransientCodesignTimestampFailure({
        stderr: '/tmp/worker: A timestamp was expected but was not found.\n',
      }),
    ).toBe(true);
    expect(
      isTransientCodesignTimestampFailure(new Error('The timestamp service is not available')),
    ).toBe(true);
    expect(
      isTransientCodesignTimestampFailure({
        stderr: 'Could not resolve host timestamp.apple.com',
      }),
    ).toBe(true);

    expect(
      isTransientCodesignTimestampFailure({
        stderr: 'errSecInternalComponent',
      }),
    ).toBe(false);
    expect(
      isTransientCodesignTimestampFailure({
        stderr: 'Developer ID Application: missing: no identity found',
      }),
    ).toBe(false);
    expect(
      isTransientCodesignTimestampFailure({
        stderr: 'invalid entitlements plist',
      }),
    ).toBe(false);
    expect(
      isTransientCodesignTimestampFailure({
        stderr: 'timestamp service',
      }),
    ).toBe(false);
    expect(
      isTransientCodesignTimestampFailure({
        stderr: 'connection timed out',
      }),
    ).toBe(false);
    expect(
      isTransientCodesignTimestampFailure({
        stderr: '/tmp/timestamp service/worker: no identity found\n',
      }),
    ).toBe(false);
    expect(
      isTransientCodesignTimestampFailure({
        stderr: '/tmp/timestamp service/entitlements.plist: cannot read entitlement data\n',
      }),
    ).toBe(false);
    expect(
      isTransientCodesignTimestampFailure({
        stderr: '/tmp/A timestamp was expected but was not found/missing: No such file or directory\n',
      }),
    ).toBe(false);
    expect(
      isTransientCodesignTimestampFailure(
        Object.assign(
          new Error('codesign --force --timestamp /tmp/timestamp service/worker failed (1): no identity found'),
          { stderr: 'BAD_ID: no identity found\n', stdout: '' },
        ),
      ),
    ).toBe(false);
    expect(
      isTransientCodesignTimestampFailure(
        Object.assign(
          new Error('codesign --force --timestamp /tmp/timestamp service/worker failed (1): error: The specified item could not be found in the keychain.'),
          { stderr: 'error: The specified item could not be found in the keychain.\n', stdout: '' },
        ),
      ),
    ).toBe(false);
    expect(
      isTransientCodesignTimestampFailure({
        stderr: 'error: The specified item could not be found in the keychain.\nA timestamp was expected but was not found.\n',
      }),
    ).toBe(false);
    expect(
      isTransientCodesignTimestampFailure({
        stderr: '/tmp/timestamp service/worker: A timestamp was expected but was not found.\n',
      }),
    ).toBe(true);
    expect(
      isTransientCodesignTimestampFailure({
        stderr: 'timestamp.apple.com: connection timed out\n',
      }),
    ).toBe(true);
  });

  it('retries transient TSA errors for --timestamp invocations and succeeds when a retry passes', () => {
    let calls = 0;
    const sleep = vi.fn();
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const result = runCodesignWithTimestampRetry(
        'codesign',
        ['--force', '--timestamp', '--sign', 'ABC', '/tmp/bin'],
        {},
        {
          retryDelaysSeconds: MACOS_CODESIGN_TIMESTAMP_RETRY_DELAYS_SECONDS,
          sleep,
          run: () => {
            calls += 1;
            if (calls < 3) {
              const err = new Error('codesign failed') as Error & { stderr?: string };
              err.stderr = '/tmp/bin: A timestamp was expected but was not found.\n';
              throw err;
            }
            return 'signed';
          },
        },
      );

      expect(result).toBe('signed');
      expect(calls).toBe(3);
      expect(sleep).toHaveBeenCalledTimes(2);
      expect(sleep).toHaveBeenNthCalledWith(1, MACOS_CODESIGN_TIMESTAMP_RETRY_DELAYS_SECONDS[0]);
      expect(sleep).toHaveBeenNthCalledWith(2, MACOS_CODESIGN_TIMESTAMP_RETRY_DELAYS_SECONDS[1]);
      expect(MACOS_CODESIGN_TIMESTAMP_RETRY_DELAYS_SECONDS).toEqual([2, 5, 10, 20]);
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it('retries explicit --timestamp=<url> invocations while skipping --timestamp=none and -s -', () => {
    let retriedCalls = 0;
    const sleep = vi.fn();
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const ok = runCodesignWithTimestampRetry(
        'codesign',
        ['--force', '--timestamp=http://timestamp.apple.com/ts01', '--sign', 'ABC', '/tmp/bin'],
        {},
        {
          retryDelaysSeconds: [1, 2],
          sleep,
          run: () => {
            retriedCalls += 1;
            if (retriedCalls === 1) {
              const err = new Error('codesign failed') as Error & { stderr?: string };
              err.stderr = 'The timestamp service is not available.';
              throw err;
            }
            return 'signed';
          },
        },
      );
      expect(ok).toBe('signed');
      expect(retriedCalls).toBe(2);
      expect(sleep).toHaveBeenCalledTimes(1);
      expect(sleep).toHaveBeenCalledWith(1);

      for (const args of [
        ['--force', '--timestamp=none', '--sign', 'ABC', '/tmp/bin'],
        ['--force', '--timestamp', '-s', '-', '/tmp/bin'],
        ['--force', '--timestamp', '-s-', '/tmp/bin'],
        ['-V', '--timestamp', '/tmp/bin'],
      ]) {
        let skippedCalls = 0;
        expect(() =>
          runCodesignWithTimestampRetry(
            'codesign',
            args,
            {},
            {
              retryDelaysSeconds: [0, 0],
              sleep,
              run: () => {
                skippedCalls += 1;
                const err = new Error('codesign failed') as Error & { stderr?: string };
                err.stderr = 'A timestamp was expected but was not found.';
                throw err;
              },
            },
          ),
        ).toThrow(/codesign failed/);
        expect(skippedCalls).toBe(1);
      }
    } finally {
      stderrSpy.mockRestore();
    }

    // Default backoff must not silently skip waits even when PATH is empty
    const hadOrigPath = Object.prototype.hasOwnProperty.call(process.env, 'PATH');
    const origPath = process.env.PATH;
    const waitSpy = vi.spyOn(Atomics, 'wait').mockImplementation(() => 'timed-out');
    const quietStderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    process.env.PATH = '';
    try {
      let attempts = 0;
      const out = runCodesignWithTimestampRetry(
        'codesign',
        ['--force', '--timestamp', '--sign', 'ABC', '/tmp/bin'],
        {},
        {
          retryDelaysSeconds: [2],
          run: () => {
            attempts += 1;
            if (attempts === 1) {
              const err = new Error('codesign failed') as Error & { stderr?: string };
              err.stderr = 'The timestamp service is not available.';
              throw err;
            }
            return 'ok';
          },
        },
      );
      expect(out).toBe('ok');
      expect(attempts).toBe(2);
      expect(waitSpy).toHaveBeenCalledWith(expect.any(Int32Array), 0, 0, 2000);
    } finally {
      if (hadOrigPath) process.env.PATH = origPath;
      else delete process.env.PATH;
      waitSpy.mockRestore();
      quietStderr.mockRestore();
    }
  });

  it('fails immediately without retrying on non-TSA codesign errors', () => {
    let calls = 0;
    const sleep = vi.fn();
    expect(() =>
      runCodesignWithTimestampRetry(
        'codesign',
        ['--force', '--timestamp', '--sign', 'BAD_ID', '/tmp/bin'],
        {},
        {
          retryDelaysSeconds: [0, 0],
          sleep,
          run: () => {
            calls += 1;
            const err = new Error('BAD_ID: no identity found') as Error & { stderr?: string };
            err.stderr = 'BAD_ID: no identity found';
            throw err;
          },
        },
      ),
    ).toThrow(/no identity found/);
    expect(calls).toBe(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('never retries when --timestamp is absent or invocation is ad-hoc / verify', () => {
    for (const args of [
      ['--force', '--sign', '-', '/tmp/bin'],
      ['--verify', '--deep', '--strict', '/tmp/bin'],
      ['--force', '--timestamp', '--sign', '-', '/tmp/bin'],
      ['--force', '--timestamp', '--sign=-', '/tmp/bin'],
      ['--verify', '--deep', '--strict', '--timestamp', '/tmp/bin'],
    ]) {
      let calls = 0;
      const sleep = vi.fn();
      expect(() =>
        runCodesignWithTimestampRetry(
          'codesign',
          args,
          {},
          {
            retryDelaysSeconds: [0, 0],
            sleep,
            run: () => {
              calls += 1;
              const err = new Error('codesign failed') as Error & { stderr?: string };
              err.stderr = 'A timestamp was expected but was not found.';
              throw err;
            },
          },
        ),
      ).toThrow(/codesign failed/);
      expect(calls).toBe(1);
      expect(sleep).not.toHaveBeenCalled();
    }
  });

  it('throws the preserved failure when retries are exhausted', () => {
    let calls = 0;
    const sleep = vi.fn();
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      expect(() =>
        runCodesignWithTimestampRetry(
          'codesign',
          ['--force', '--timestamp', '--sign', 'ABC', '/tmp/bin'],
          {},
          {
            retryDelaysSeconds: [0, 0],
            sleep,
            run: () => {
              calls += 1;
              const err = new Error(`attempt ${calls}: codesign failed`) as Error & { stderr?: string };
              err.stderr = '/tmp/bin: A timestamp was expected but was not found.\n';
              throw err;
            },
          },
        ),
      ).toThrow(/attempt 3: codesign failed/);
      expect(calls).toBe(3);
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it('captures and forwards stderr in defaultRunCodesign so transient TSA retries work end-to-end', () => {
    const dir = mkdtempSync(join(tmpdir(), 'codesign-retry-test-'));
    const counterFile = join(dir, 'count.txt');
    const scriptFile = join(dir, 'fake-codesign.cjs');
    writeFileSync(counterFile, '0', 'utf8');
    writeFileSync(
      scriptFile,
      [
        'const fs = require("node:fs");',
        `const p = ${JSON.stringify(counterFile)};`,
        'const n = Number(fs.readFileSync(p).toString("utf8")) + 1;',
        'fs.writeFileSync(p, String(n), "utf8");',
        'if (n === 1) { process.stderr.write("/tmp/bin: A timestamp was expected but was not found.\\n"); process.exit(1); }',
        'process.stdout.write("signed-ok\\n");',
      ].join('\n'),
      'utf8',
    );
    const capturedStdout: string[] = [];
    const capturedStderr: string[] = [];
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      capturedStdout.push(String(chunk));
      return true;
    });
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      capturedStderr.push(String(chunk));
      return true;
    });
    try {
      const output = runCodesignWithTimestampRetry(
        process.execPath,
        [scriptFile, '--timestamp'],
        {},
        { retryDelaysSeconds: [0, 0] },
      );
      expect(output).toBe('signed-ok\n');
      expect(readFileSync(counterFile).toString('utf8')).toBe('2');
      expect(capturedStderr.join('')).toContain('A timestamp was expected but was not found.');
      expect(capturedStderr.join('')).toContain('retry 2/3 in 0s');
      expect(capturedStdout.join('')).toContain('signed-ok');
    } finally {
      stdoutSpy.mockRestore();
      stderrSpy.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not retry defaultRunCodesign when argv or stderr path contains timestamp wording alongside permanent errors', () => {
    const dir = mkdtempSync(join(tmpdir(), 'codesign-perm-counterexample-'));
    const tsaNamedDir = join(dir, 'timestamp service');
    mkdirSync(tsaNamedDir, { recursive: true });
    const targetPath = join(tsaNamedDir, 'worker');
    writeFileSync(targetPath, '', 'utf8');

    try {
      for (const diagnostic of [
        `${targetPath}: no identity found`,
        `${targetPath}: error: The specified item could not be found in the keychain.`,
        'error: The specified item could not be found in the keychain.',
        'error: The specified item could not be found in the keychain.\nA timestamp was expected but was not found.',
        `${join(tsaNamedDir, 'entitlements.plist')}: cannot read entitlement data`,
      ]) {
        const counterFile = join(dir, 'count.txt');
        const scriptFile = join(dir, 'fake-codesign-perm.cjs');
        writeFileSync(counterFile, '0', 'utf8');
        writeFileSync(
          scriptFile,
          [
            'const fs = require("node:fs");',
            `const p = ${JSON.stringify(counterFile)};`,
            'const n = Number(fs.readFileSync(p).toString("utf8")) + 1;',
            'fs.writeFileSync(p, String(n), "utf8");',
            `process.stderr.write(${JSON.stringify(`${diagnostic}\n`)});`,
            'process.exit(1);',
          ].join('\n'),
          'utf8',
        );
        const sleep = vi.fn();
        const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
        try {
          expect(() =>
            runCodesignWithTimestampRetry(
              process.execPath,
              [scriptFile, '--force', '--timestamp', '--sign', '0'.repeat(40), targetPath],
              {},
              { retryDelaysSeconds: [2, 5], sleep },
            ),
          ).toThrow();
          expect(readFileSync(counterFile).toString('utf8')).toBe('1');
          expect(sleep).not.toHaveBeenCalled();
        } finally {
          stderrSpy.mockRestore();
        }
      }

      if (existsSync('/usr/bin/codesign')) {
        const sleep = vi.fn();
        const capturedStderr: string[] = [];
        const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
          capturedStderr.push(String(chunk));
          return true;
        });
        try {
          expect(() =>
            runCodesignWithTimestampRetry(
              '/usr/bin/codesign',
              ['--force', '--timestamp', '--options', 'runtime', '--sign', '0'.repeat(40), targetPath],
              {},
              { retryDelaysSeconds: [2, 5], sleep },
            ),
          ).toThrow(/no identity found|The specified item could not be found in the keychain/i);
          expect(sleep).not.toHaveBeenCalled();
          expect(capturedStderr.join('')).not.toContain('transient TSA failure; retry');
        } finally {
          stderrSpy.mockRestore();
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('routes every explicit --timestamp codesign site through runCodesignWithTimestampRetry', () => {
    for (const file of [
      'scripts/build-macos-remote-desktop-release.mjs',
      'scripts/build-node-exe.mjs',
      'scripts/build-daemon-runtime.mjs',
      'scripts/build-aidesk-app.mjs',
    ]) {
      const source = readSource(file);
      expect(source).toContain('runCodesignWithTimestampRetry');
    }
  });
});

describe('notarizeExecutableAsync', () => {
  it('zips, submits asynchronously, records ticketSha256, and deletes the temporary zip', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'imcodes-notarize-async-'));
    try {
      const binaryPath = join(dir, 'imcodes-remote-desktop-worker');
      writeFileSync(binaryPath, 'binary-bytes');
      const calls: Array<{ tool: string; args: string[] }> = [];
      const removed: string[] = [];
      const record = await notarizeExecutableAsync(
        {
          artifactPath: binaryPath,
          apiKeyPath: '/tmp/key.p8',
          apiKeyId: 'KEY1234567',
          apiIssuer: '00000000-0000-0000-0000-000000000000',
        },
        {
          runAsync: async (tool: string, args: string[]) => {
            calls.push({ tool, args });
            if (tool.endsWith('ditto')) return '';
            return JSON.stringify({ id: 'sub-async-1', status: 'Accepted' });
          },
          rm: async (path: string) => {
            removed.push(path);
          },
        },
      );

      expect(calls).toHaveLength(2);
      expect(calls[0].args).toContain(`${binaryPath}.notarize.zip`);
      expect(calls[1].args).toContain('submit');
      expect(removed).toEqual([`${binaryPath}.notarize.zip`]);
      expect(record).toMatchObject({
        status: 'accepted',
        submissionId: 'sub-async-1',
        stapled: false,
        stapleValidated: false,
        unstapledReason: 'artifact_format_cannot_carry_a_ticket',
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('retries transient transport failures and cleans up the zip on permanent rejection', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'imcodes-notarize-retry-'));
    try {
      const binaryPath = join(dir, 'imcodes-remote-desktop-worker');
      writeFileSync(binaryPath, 'binary-bytes');
      let submitCalls = 0;
      const removedRetry: string[] = [];
      const sleepDelays: number[] = [];
      const accepted = await notarizeExecutableAsync(
        {
          artifactPath: binaryPath,
          apiKeyPath: '/tmp/key.p8',
          apiKeyId: 'KEY1234567',
          apiIssuer: '00000000-0000-0000-0000-000000000000',
          submissionAttempts: 3,
        },
        {
          runAsync: async (tool: string) => {
            if (tool.endsWith('ditto')) return '';
            submitCalls += 1;
            if (submitCalls === 1) {
              const err = new Error('connect timeout') as Error & { stderr?: string };
              err.stderr = 'HTTPClientError.connectTimeout';
              throw err;
            }
            return JSON.stringify({ id: 'sub-async-2', status: 'Accepted' });
          },
          sleepAsync: async (seconds: number) => {
            sleepDelays.push(seconds);
          },
          rm: async (path: string) => {
            removedRetry.push(path);
          },
        },
      );
      expect(submitCalls).toBe(2);
      expect(sleepDelays).toEqual([MACOS_NOTARY_SUBMIT_RETRY_DELAYS_SECONDS[0]]);
      expect(accepted.submissionId).toBe('sub-async-2');
      expect(removedRetry).toEqual([`${binaryPath}.notarize.zip`]);

      let failSubmitCalls = 0;
      let failLogCalls = 0;
      const removedFail: string[] = [];
      const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      try {
        await expect(
          notarizeExecutableAsync(
            {
              artifactPath: binaryPath,
              apiKeyPath: '/tmp/key.p8',
              apiKeyId: 'KEY1234567',
              apiIssuer: '00000000-0000-0000-0000-000000000000',
              submissionAttempts: 3,
            },
            {
              runAsync: async (tool: string, args: string[]) => {
                if (tool.endsWith('ditto')) return '';
                if (args[0] === 'notarytool' && args[1] === 'log') {
                  failLogCalls += 1;
                  expect(args[2]).toBe('sub-bad');
                  return JSON.stringify({
                    status: 'Invalid',
                    statusSummary: 'Archive contains critical validation errors',
                    issues: [
                      {
                        severity: 'error',
                        architecture: 'arm64',
                        path: 'IM.codes.app/Contents/MacOS/IM.codes',
                        message: 'The signature of the binary is invalid. The request timed out',
                      },
                    ],
                  });
                }
                failSubmitCalls += 1;
                return JSON.stringify({ id: 'sub-bad', status: 'Invalid' });
              },
              rm: async (path: string) => {
                removedFail.push(path);
              },
            },
          ),
        ).rejects.toThrow(/notarization was not accepted: status=Invalid submissionId=sub-bad[\s\S]*The signature of the binary is invalid/u);
        expect(failSubmitCalls).toBe(1);
        expect(failLogCalls).toBe(1);
        expect(removedFail).toEqual([`${binaryPath}.notarize.zip`]);
        expect(stderrSpy.mock.calls.map(([c]) => String(c)).join('')).toContain('The signature of the binary is invalid');
      } finally {
        stderrSpy.mockRestore();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('shares the same retry and cleanup policy between sync notarizeExecutable and async notarizeExecutableAsync', async () => {
    const source = readSource('scripts/macos-release-signing.mjs');
    expect(source).toContain('notarizationSubmissionSteps');

    await expect(
      notarizeExecutableAsync({
        artifactPath: '/build/aiDesk.app',
        apiKeyPath: '/tmp/key.p8',
        apiKeyId: 'KEY1234567',
        apiIssuer: '00000000-0000-0000-0000-000000000000',
      }),
    ).rejects.toThrow(/use notarizeAndStaple/u);

    const dir = mkdtempSync(join(tmpdir(), 'imcodes-notarize-parity-'));
    try {
      const binaryPath = join(dir, 'imcodes-remote-desktop-worker');
      writeFileSync(binaryPath, 'binary-bytes');
      const { execFileSync: syncSpy } = await vi.importActual<typeof import('node:child_process')>('node:child_process');
      expect(typeof syncSpy).toBe('function');
      await expect(
        notarizeExecutableAsync(
          {
            artifactPath: binaryPath,
            apiKeyPath: '/tmp/key.p8',
            apiKeyId: 'KEY1234567',
            apiIssuer: '00000000-0000-0000-0000-000000000000',
            submissionAttempts: 0,
          },
          { runAsync: async () => '' },
        ),
      ).rejects.toThrow(/submissionAttempts must be a positive integer/u);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('removes partial $RUNNER_TEMP/imcodes-macos-notary.p8 during cleanup even when IMCODES_MACOS_NOTARY_KEY_PATH was never exported', () => {
    const dir = mkdtempSync(join(tmpdir(), 'imcodes-notary-cleanup-'));
    try {
      const partialKeyPath = join(dir, 'imcodes-macos-notary.p8');
      writeFileSync(partialKeyPath, 'partial-notary-key');
      const extraPaths = resolveCleanupExtraPaths({ runnerTemp: dir, env: {} });
      expect(extraPaths).toContain(partialKeyPath);

      removeSigningMaterial({
        keychainPath: join(dir, 'imcodes-macos-release-signing.keychain-db'),
        extraPaths,
        runCommand: (_tool: string, args: string[]) =>
          args[0] === 'list-keychains' ? '    "/Users/runner/Library/Keychains/login.keychain-db"\n' : '',
      });
      expect(existsSync(partialKeyPath)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('deduplicates keychain search list across sequential import + import-installer and removes lingering duplicate entries on cleanup', () => {
    const dir = mkdtempSync(join(tmpdir(), 'imcodes-keychain-dedup-'));
    try {
      const keychainPath = join(dir, 'imcodes-macos-release-signing.keychain-db');
      const loginKeychain = '/Users/runner/Library/Keychains/login.keychain-db';
      const systemKeychain = '/Library/Keychains/System.keychain';
      // Include a pre-existing duplicate unrelated entry [A, B, A] to prove neither import nor cleanup alters unrelated entries
      let searchList = [loginKeychain, systemKeychain, loginKeychain];
      const setListCalls: string[][] = [];

      const runCommand = (_tool: string, args: string[]) => {
        if (args[0] === 'create-keychain') {
          writeFileSync(keychainPath, 'keychain-db');
          return '';
        }
        if (args[0] === 'list-keychains' && args[2] === 'user' && args[3] === '-s') {
          const next = args.slice(4);
          setListCalls.push(next);
          searchList = next;
          return '';
        }
        if (args[0] === 'list-keychains' && args[2] === 'user') {
          return searchList.map((entry) => `    "${entry}"`).join('\n') + '\n';
        }
        if (args[0] === 'find-identity') {
          if (args.includes('codesigning')) {
            return `${DEV_ID_LINE}\n     1 valid identities found\n`;
          }
          return `  1) ${'C'.repeat(40)} "Developer ID Installer: Lei Sun (${TEAM})"\n     1 valid identities found\n`;
        }
        if (args[0] === 'delete-keychain') {
          // Simulate security delete-keychain failing to remove a duplicate or lingering search-list entry
          throw new Error('delete-keychain failed');
        }
        return '';
      };

      const appIdentity = importSigningIdentity({
        pkcs12Base64: Buffer.from('app-p12').toString('base64'),
        pkcs12Password: 'p12-pass',
        keychainPath,
        keychainPassword: 'kc-pass',
        teamId: TEAM,
        certificateType: 'application',
        runCommand,
      });
      expect(appIdentity.sha1).toBe('A'.repeat(40));

      const installerIdentity = importSigningIdentity({
        pkcs12Base64: Buffer.from('inst-p12').toString('base64'),
        pkcs12Password: 'p12-pass',
        keychainPath,
        keychainPassword: 'kc-pass',
        teamId: TEAM,
        certificateType: 'installer',
        runCommand,
      });
      expect(installerIdentity.sha1).toBe('C'.repeat(40));

      // Both imports must register keychainPath at most once while preserving order & multiplicity of unrelated keychains [A, B, A]
      expect(setListCalls).toEqual([
        [keychainPath, loginKeychain, systemKeychain, loginKeychain],
        [keychainPath, loginKeychain, systemKeychain, loginKeychain],
      ]);

      // Simulate duplicate lingering entries in user search list before cleanup while preserving unrelated [A, B, A]
      searchList = [keychainPath, keychainPath, loginKeychain, systemKeychain, loginKeychain];
      removeSigningMaterial({
        keychainPath,
        extraPaths: [],
        runCommand,
      });
      expect(searchList).toEqual([loginKeychain, systemKeychain, loginKeychain]);
      expect(existsSync(keychainPath)).toBe(false);

      // Repeated cleanup when keychain is already gone is idempotent and preserves [A, B, A]
      removeSigningMaterial({
        keychainPath,
        extraPaths: [],
        runCommand,
      });
      expect(parseKeychainSearchList(runCommand('security', ['list-keychains', '-d', 'user']))).toEqual([
        loginKeychain,
        systemKeychain,
        loginKeychain,
      ]);

      // Single import + normal delete-keychain cleanup also preserves unrelated [A, B, A]
      searchList = [loginKeychain, systemKeychain, loginKeychain];
      importSigningIdentity({
        pkcs12Base64: Buffer.from('app-p12').toString('base64'),
        pkcs12Password: 'p12-pass',
        keychainPath,
        keychainPassword: 'kc-pass',
        teamId: TEAM,
        certificateType: 'application',
        runCommand,
      });
      removeSigningMaterial({
        keychainPath,
        extraPaths: [],
        runCommand: (_tool: string, args: string[]) => {
          if (args[0] === 'delete-keychain') {
            rmSync(keychainPath, { force: true });
            searchList = searchList.filter((entry) => entry !== keychainPath);
            return '';
          }
          return runCommand(_tool, args);
        },
      });
      expect(searchList).toEqual([loginKeychain, systemKeychain, loginKeychain]);

      // Case A: security list-keychains -s updates the list (readback clean) but throws -> must still fail loudly
      searchList = [keychainPath, loginKeychain];
      expect(() =>
        removeSigningMaterial({
          keychainPath,
          extraPaths: [],
          runCommand: (_tool: string, args: string[]) => {
            if (args[0] === 'list-keychains' && args[3] === '-s') {
              searchList = [loginKeychain];
              throw new Error('security -s exited 1 after mutating');
            }
            return runCommand(_tool, args);
          },
        }),
      ).toThrow(/macOS release-signing material cleanup was incomplete.*keychain search-list update failed/u);

      // Case B: security list-keychains -s succeeds (exit 0) but readback still contains keychainPath -> must fail loudly
      searchList = [keychainPath, loginKeychain];
      expect(() =>
        removeSigningMaterial({
          keychainPath,
          extraPaths: [],
          runCommand: (_tool: string, args: string[]) => {
            if (args[0] === 'list-keychains' && args[3] === '-s') {
              return '';
            }
            return runCommand(_tool, args);
          },
        }),
      ).toThrow(/macOS release-signing material cleanup was incomplete/u);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('clears an empty user keychain search list via defaults write (avoiding macOS security -s no-op) without affecting non-empty lists', () => {
    const dir = mkdtempSync(join(tmpdir(), 'imcodes-mac-sign-empty-search-list-'));
    const lockDir = join(dir, 'search-list.lock');
    const keychainPath = join(dir, 'imcodes-macos-release-signing.keychain-db');
    const loginKeychain = '/Users/ci-runner/Library/Keychains/login.keychain-db';
    try {
      // Case 1: isolated CI user with only keychainPath; security -s with 0 paths is a real macOS no-op
      let searchList = [keychainPath];
      const calls: Array<{ tool: string; args: string[] }> = [];
      const mockCmd = (tool: string, args: string[]): string => {
        calls.push({ tool, args });
        if (tool === MACOS_RELEASE_SIGNING_TOOLS.security && args[0] === 'delete-keychain') {
          return '';
        }
        if (tool === MACOS_RELEASE_SIGNING_TOOLS.security && args[0] === 'list-keychains' && args[2] === 'user' && args[3] === '-s') {
          const next = args.slice(4);
          if (next.length > 0) {
            searchList = next;
          }
          // Real macOS behavior: 0 paths is a no-op
          return '';
        }
        if (tool === MACOS_RELEASE_SIGNING_TOOLS.security && args[0] === 'list-keychains' && args[2] === 'user') {
          return searchList.map((entry) => `    "${entry}"`).join('\n') + (searchList.length > 0 ? '\n' : '');
        }
        if (
          tool === MACOS_RELEASE_SIGNING_TOOLS.defaults
          && args[0] === 'write'
          && args[1] === 'com.apple.security'
          && args[2] === 'DLDBSearchList'
          && args[3] === '-array'
        ) {
          searchList = [];
          return '';
        }
        return '';
      };

      removeSigningMaterial({ keychainPath, extraPaths: [], runCommand: mockCmd, lockDir });
      expect(searchList).toEqual([]);
      expect(calls).toContainEqual({
        tool: MACOS_RELEASE_SIGNING_TOOLS.defaults,
        args: ['write', 'com.apple.security', 'DLDBSearchList', '-array'],
      });
      expect(
        calls.some(
          (c) =>
            c.tool === MACOS_RELEASE_SIGNING_TOOLS.security
            && c.args[0] === 'list-keychains'
            && c.args[3] === '-s'
            && c.args.length === 4,
        ),
      ).toBe(false);

      // Case 2: defaults write throws even though readback is clean -> must fail loudly
      searchList = [keychainPath];
      expect(() =>
        removeSigningMaterial({
          keychainPath,
          extraPaths: [],
          lockDir,
          runCommand: (tool: string, args: string[]) => {
            if (tool === MACOS_RELEASE_SIGNING_TOOLS.defaults) {
              searchList = [];
              throw new Error('defaults write exited 1');
            }
            return mockCmd(tool, args);
          },
        }),
      ).toThrow(/macOS release-signing material cleanup was incomplete.*keychain search-list update failed/u);

      // Case 3: defaults write exits 0 but readback still contains keychainPath -> must fail loudly
      searchList = [keychainPath];
      expect(() =>
        removeSigningMaterial({
          keychainPath,
          extraPaths: [],
          lockDir,
          runCommand: (tool: string, args: string[]) => {
            if (tool === MACOS_RELEASE_SIGNING_TOOLS.defaults) {
              return '';
            }
            return mockCmd(tool, args);
          },
        }),
      ).toThrow(/macOS release-signing material cleanup was incomplete/u);

      // Case 4: non-empty remaining list keeps security -s and must NOT invoke defaults write
      searchList = [keychainPath, loginKeychain];
      calls.length = 0;
      removeSigningMaterial({ keychainPath, extraPaths: [], runCommand: mockCmd, lockDir });
      expect(searchList).toEqual([loginKeychain]);
      expect(calls.some((c) => c.tool === MACOS_RELEASE_SIGNING_TOOLS.defaults)).toBe(false);
      expect(calls).toContainEqual({
        tool: MACOS_RELEASE_SIGNING_TOOLS.security,
        args: ['list-keychains', '-d', 'user', '-s', loginKeychain],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('concurrent macOS signing keychain isolation', () => {
  it('resolves a UID-scoped lock path independent of RUNNER_TEMP/TMPDIR and honors IMCODES_MACOS_KEYCHAIN_PATH', () => {
    const uid = typeof process.getuid === 'function' ? process.getuid() : 'unknown';
    const prevRunnerTemp = process.env.RUNNER_TEMP;
    const prevTmpDir = process.env.TMPDIR;
    try {
      process.env.RUNNER_TEMP = '/tmp/imcodes-runner-a';
      process.env.TMPDIR = '/tmp/imcodes-tmp-a';
      const lockA = resolveKeychainSearchListLockDir();

      process.env.RUNNER_TEMP = '/tmp/imcodes-runner-b';
      process.env.TMPDIR = '/tmp/imcodes-tmp-b';
      const lockB = resolveKeychainSearchListLockDir();

      expect(lockA).toBe(lockB);
      expect(lockA).toContain(`imcodes-macos-keychain-search-list-${uid}.lock`);
      expect(lockA).not.toContain('imcodes-runner-a');
      expect(lockA).not.toContain('imcodes-tmp-b');
    } finally {
      if (prevRunnerTemp === undefined) delete process.env.RUNNER_TEMP;
      else process.env.RUNNER_TEMP = prevRunnerTemp;
      if (prevTmpDir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = prevTmpDir;
    }

    expect(resolveMacosReleaseKeychainPath({
      IMCODES_MACOS_KEYCHAIN_PATH: '  /custom/runner-a/signing.keychain-db  ',
      RUNNER_TEMP: '/tmp/other',
    })).toBe('/custom/runner-a/signing.keychain-db');
    expect(resolveMacosReleaseKeychainPath({
      RUNNER_TEMP: '/tmp/runner-b',
    })).toBe('/tmp/runner-b/imcodes-macos-release-signing.keychain-db');
  });

  it('compares keychain search-list entries by full path, never substring prefix', () => {
    const keychainA = '/tmp/imcodes-job-1/imcodes-macos-release-signing.keychain-db';
    const keychainPrefixSibling = `${keychainA}.sibling`;
    const keychainOtherDir = '/tmp/imcodes-job-10/imcodes-macos-release-signing.keychain-db';
    const output = [
      `    "${keychainPrefixSibling}"`,
      `    "${keychainOtherDir}"`,
      '    "/Users/ci-runner/Library/Keychains/login.keychain-db"',
    ].join('\n');

    expect(() => assertSigningMaterialRemoved({
      keychainPath: keychainA,
      keychainListOutput: output,
      remainingPaths: [],
    })).not.toThrow();

    expect(() => assertSigningMaterialRemoved({
      keychainPath: keychainA,
      keychainListOutput: `${output}\n    "${keychainA}"`,
      remainingPaths: [],
    })).toThrow(/cleanup was incomplete/u);
  });

  it('preserves sibling keychain entries across interleaved import and cleanup (including implicit delete-keychain mutations)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'imcodes-kc-interleave-'));
    try {
      const lockDir = join(dir, 'shared.lock');
      const loginKeychain = '/Users/ci-runner/Library/Keychains/login.keychain-db';
      const jobAKeychain = join(dir, 'job-a', 'imcodes-macos-release-signing.keychain-db');
      const jobBKeychain = join(dir, 'job-b', 'imcodes-macos-release-signing.keychain-db');
      mkdirSync(join(dir, 'job-a'), { recursive: true });
      mkdirSync(join(dir, 'job-b'), { recursive: true });
      let searchList = [loginKeychain];

      const makeRun = (kcPath: string, sha1: string) => (_tool: string, args: string[]) => {
        if (args[0] === 'create-keychain') {
          writeFileSync(kcPath, 'kc-bytes');
          // Simulate macOS implicitly prepending created keychain to search list
          searchList = [kcPath, ...searchList];
          return '';
        }
        if (args[0] === 'list-keychains' && args[2] === 'user' && args[3] === '-s') {
          searchList = args.slice(4);
          return '';
        }
        if (args[0] === 'list-keychains' && args[2] === 'user') {
          return searchList.map((entry) => `    "${entry}"`).join('\n') + '\n';
        }
        if (args[0] === 'find-identity') {
          return `  1) ${sha1} "Developer ID Application: Lei Sun (${TEAM})"\n     1 valid identities found\n`;
        }
        if (args[0] === 'delete-keychain') {
          rmSync(kcPath, { force: true });
          searchList = searchList.filter((entry) => entry !== kcPath);
          return '';
        }
        return '';
      };

      const runA = makeRun(jobAKeychain, 'A'.repeat(40));
      const runB = makeRun(jobBKeychain, 'B'.repeat(40));

      importSigningIdentity({
        pkcs12Base64: Buffer.from('a').toString('base64'),
        pkcs12Password: 'fake-p12-a',
        keychainPassword: 'fake-kc-a',
        keychainPath: jobAKeychain,
        teamId: TEAM,
        runCommand: runA,
        lockDir,
      });
      importSigningIdentity({
        pkcs12Base64: Buffer.from('b').toString('base64'),
        pkcs12Password: 'fake-p12-b',
        keychainPassword: 'fake-kc-b',
        keychainPath: jobBKeychain,
        teamId: TEAM,
        runCommand: runB,
        lockDir,
      });
      expect(searchList).toEqual([jobBKeychain, jobAKeychain, loginKeychain]);

      // Cleaning up job A must remove ONLY job A's keychain and leave job B intact
      removeSigningMaterial({ keychainPath: jobAKeychain, runCommand: runA, lockDir });
      expect(existsSync(jobAKeychain)).toBe(false);
      expect(existsSync(jobBKeychain)).toBe(true);
      expect(searchList).toEqual([jobBKeychain, loginKeychain]);

      // Cleaning up job B fails closed when its own entry stays pinned in search list
      expect(() =>
        removeSigningMaterial({
          keychainPath: jobBKeychain,
          lockDir,
          runCommand: (_tool: string, args: string[]) => {
            if (args[0] === 'delete-keychain') return '';
            if (args[0] === 'list-keychains' && args[3] === '-s') return '';
            return runB(_tool, args);
          },
        }),
      ).toThrow(/cleanup was incomplete/u);
      expect(existsSync(lockDir)).toBe(false);

      // Normal cleanup of job B succeeds and restores login keychain only
      removeSigningMaterial({ keychainPath: jobBKeychain, runCommand: runB, lockDir });
      expect(existsSync(jobBKeychain)).toBe(false);
      expect(searchList).toEqual([loginKeychain]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('serializes concurrent child processes under the shared lock even with different RUNNER_TEMP/TMPDIR', async () => {
    const { spawn } = await vi.importActual<typeof import('node:child_process')>('node:child_process');
    const dir = mkdtempSync(join(tmpdir(), 'imcodes-kc-multiproc-'));
    try {
      const lockDir = join(dir, 'shared.lock');
      const eventsPath = join(dir, 'events.jsonl');
      const moduleUrl = pathToFileURL(join(process.cwd(), 'scripts', 'macos-release-signing.mjs')).href;
      const workerCode = `
        import { appendFileSync } from 'node:fs';
        import { withKeychainSearchListLock } from ${JSON.stringify(moduleUrl)};
        const id = process.argv[1];
        const lockDir = process.argv[2];
        const eventsPath = process.argv[3];
        const wait = new Int32Array(new SharedArrayBuffer(4));
        withKeychainSearchListLock(() => {
          appendFileSync(eventsPath, JSON.stringify({ id, kind: 'enter', ts: Date.now() }) + '\\n');
          Atomics.wait(wait, 0, 0, 120);
          appendFileSync(eventsPath, JSON.stringify({ id, kind: 'exit', ts: Date.now() }) + '\\n');
        }, { lockDir, timeoutMs: 5000, pollIntervalMs: 10 });
      `;

      const runWorker = (id: string) => {
        const workerTmp = join(dir, `tmp-${id}`);
        mkdirSync(workerTmp, { recursive: true });
        return new Promise<void>((resolvePromise, rejectPromise) => {
          const child = spawn(process.execPath, ['--input-type=module', '-e', workerCode, id, lockDir, eventsPath], {
            env: { ...process.env, RUNNER_TEMP: workerTmp, TMPDIR: workerTmp },
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          let stderr = '';
          child.stderr.on('data', (chunk) => { stderr += String(chunk); });
          child.on('error', rejectPromise);
          child.on('close', (code) => {
            if (code === 0) resolvePromise();
            else rejectPromise(new Error(`worker ${id} exited ${code}: ${stderr}`));
          });
        });
      };

      await Promise.all([runWorker('A'), runWorker('B')]);
      const events = readFileSync(eventsPath).toString('utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { id: string; kind: string; ts: number });
      expect(events).toHaveLength(4);
      // Strict mutual exclusion: first worker must exit before second enters
      expect(events[0].kind).toBe('enter');
      expect(events[1].kind).toBe('exit');
      expect(events[1].id).toBe(events[0].id);
      expect(events[2].kind).toBe('enter');
      expect(events[2].id).not.toBe(events[0].id);
      expect(events[3].kind).toBe('exit');
      expect(events[3].id).toBe(events[2].id);
      expect(existsSync(lockDir)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('recovers stale dead-PID and aged malformed locks, times out on live PID, rejects symlinks, and releases on error', async () => {
    const { spawnSync } = await vi.importActual<typeof import('node:child_process')>('node:child_process');
    const dir = mkdtempSync(join(tmpdir(), 'imcodes-kc-lock-edges-'));
    try {
      const lockDir = join(dir, 'edge.lock');

      // Dead PID recovery
      const deadChild = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
      expect(deadChild.pid).toBeGreaterThan(0);
      mkdirSync(lockDir, { mode: 0o700 });
      writeFileSync(join(lockDir, 'owner.json'), JSON.stringify({ pid: deadChild.pid, token: 'dead-token', createdAt: 0 }));
      const recovered = withKeychainSearchListLock(() => 'recovered-dead-pid', {
        lockDir,
        timeoutMs: 1000,
        pollIntervalMs: 10,
      });
      expect(recovered).toBe('recovered-dead-pid');
      expect(existsSync(lockDir)).toBe(false);

      // Aged malformed owner.json recovery
      mkdirSync(lockDir, { mode: 0o700 });
      const malformedOwner = join(lockDir, 'owner.json');
      writeFileSync(malformedOwner, '{not-json');
      const oldTime = new Date(Date.now() - 10_000);
      utimesSync(malformedOwner, oldTime, oldTime);
      utimesSync(lockDir, oldTime, oldTime);
      const recoveredMalformed = withKeychainSearchListLock(() => 'recovered-malformed', {
        lockDir,
        timeoutMs: 1000,
        pollIntervalMs: 10,
        staleOwnerGraceMs: 50,
      });
      expect(recoveredMalformed).toBe('recovered-malformed');
      expect(existsSync(lockDir)).toBe(false);

      // Fresh malformed owner.json must NOT be reclaimed before grace window
      mkdirSync(lockDir, { mode: 0o700 });
      writeFileSync(join(lockDir, 'owner.json'), '{not-json');
      expect(() =>
        withKeychainSearchListLock(() => 'should-not-run', {
          lockDir,
          timeoutMs: 80,
          pollIntervalMs: 15,
          staleOwnerGraceMs: 10_000,
        }),
      ).toThrow(/Timed out waiting/u);
      rmSync(lockDir, { recursive: true, force: true });

      // Live PID times out without deleting the live holder's lock
      mkdirSync(lockDir, { mode: 0o700 });
      writeFileSync(join(lockDir, 'owner.json'), JSON.stringify({ pid: process.pid, token: 'live-token', createdAt: Date.now() }));
      expect(() =>
        withKeychainSearchListLock(() => 'should-not-run', {
          lockDir,
          timeoutMs: 80,
          pollIntervalMs: 15,
        }),
      ).toThrow(new RegExp(`Timed out waiting 80ms.*holder pid=${process.pid}`, 'u'));
      expect(JSON.parse(readFileSync(join(lockDir, 'owner.json')).toString('utf8')).token).toBe('live-token');
      rmSync(lockDir, { recursive: true, force: true });

      // Symlink lock path must fail loudly without removing target
      const realTarget = join(dir, 'real-target');
      mkdirSync(realTarget, { mode: 0o700 });
      symlinkSync(realTarget, lockDir);
      expect(() => withKeychainSearchListLock(() => 'nope', { lockDir, timeoutMs: 200 })).toThrow(/not a directory/u);
      expect(existsSync(realTarget)).toBe(true);
      rmSync(lockDir, { force: true });

      // Error inside critical section releases lock cleanly
      expect(() =>
        withKeychainSearchListLock(() => {
          throw new Error('boom inside lock');
        }, { lockDir, timeoutMs: 500 }),
      ).toThrow(/boom inside lock/u);
      expect(existsSync(lockDir)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps dead-PID stale lock recovery strictly mutually exclusive when two processes race on the same dead lock', async () => {
    const { spawn, spawnSync } = await vi.importActual<typeof import('node:child_process')>('node:child_process');
    const dir = mkdtempSync(join(tmpdir(), 'imcodes-kc-stale-race-'));
    try {
      const deadChild = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
      expect(deadChild.pid).toBeGreaterThan(0);

      const lockDir = join(dir, 'shared.lock');
      const deadHolderName = `holder.${deadChild.pid}.dead-gen-1.json`;
      const deadHolderPath = join(lockDir, deadHolderName);
      mkdirSync(lockDir, { mode: 0o700 });
      writeFileSync(
        deadHolderPath,
        JSON.stringify({ pid: deadChild.pid, token: 'dead-gen-1', createdAt: 0 }),
        { mode: 0o600 },
      );

      const loginKeychain = '/Users/ci-runner/Library/Keychains/login.keychain-db';
      const searchListPath = join(dir, 'search-list.json');
      writeFileSync(searchListPath, JSON.stringify([loginKeychain]), 'utf8');
      const kcA = join(dir, 'job-a.keychain-db');
      const kcB = join(dir, 'job-b.keychain-db');
      writeFileSync(kcA, 'fake-a', 'utf8');
      writeFileSync(searchListPath, JSON.stringify([kcA, loginKeychain]), 'utf8');

      const aPausedBeforeReclaim = join(dir, 'a-paused');
      const allowAResume = join(dir, 'a-resume');
      const bEnteredCs = join(dir, 'b-entered');
      const eventsPath = join(dir, 'events.jsonl');
      const moduleUrl = pathToFileURL(join(process.cwd(), 'scripts', 'macos-release-signing.mjs')).href;

      // Process A intercepts fs.unlinkSync on the observed dead holder file via
      // syncBuiltinESMExports and pauses right before unlinking it. While A is
      // paused, Process B runs unmodified importSigningIdentity to reclaim the
      // same dead lock, enter its critical section, and verify mutual exclusion.
      const scriptA = `
        import fs from 'node:fs';
        import { syncBuiltinESMExports } from 'node:module';
        const deadHolderPath = process.argv[1];
        const aPaused = process.argv[2];
        const allowResume = process.argv[3];
        const lockDir = process.argv[4];
        const kcA = process.argv[5];
        const searchListPath = process.argv[6];
        const eventsPath = process.argv[7];
        const bEntered = process.argv[8];
        const origUnlink = fs.unlinkSync;
        const origRmdir = fs.rmdirSync;
        const wait = new Int32Array(new SharedArrayBuffer(4));
        let pausedOnce = false;
        fs.unlinkSync = function (p) {
          if (!pausedOnce && String(p) === deadHolderPath) {
            pausedOnce = true;
            fs.writeFileSync(aPaused, '1');
            const deadline = Date.now() + 5000;
            while (!fs.existsSync(allowResume) && Date.now() < deadline) {
              Atomics.wait(wait, 0, 0, 10);
            }
          }
          return origUnlink.call(this, p);
        };
        let pausedRmdirOnce = false;
        fs.rmdirSync = function (p) {
          if (!pausedRmdirOnce && String(p) === lockDir) {
            pausedRmdirOnce = true;
            fs.writeFileSync(aPaused + '.rmdir', '1');
          }
          return origRmdir.call(this, p);
        };
        syncBuiltinESMExports();
        const { removeSigningMaterial } = await import(${JSON.stringify(moduleUrl)});
        removeSigningMaterial({
          keychainPath: kcA,
          lockDir,
          lockTimeoutMs: 5000,
          lockPollIntervalMs: 10,
          runCommand: (_tool, args) => {
            const list = JSON.parse(fs.readFileSync(searchListPath).toString('utf8'));
            if (args[0] === 'delete-keychain') {
              fs.appendFileSync(eventsPath, JSON.stringify({
                actor: 'A',
                kind: 'enter',
                sawBActive: fs.existsSync(bEntered),
              }) + '\\n');
              return '';
            }
            if (args[0] === 'list-keychains' && args[3] === '-s') {
              fs.writeFileSync(searchListPath, JSON.stringify(args.slice(4)));
              return '';
            }
            if (args[0] === 'list-keychains') {
              return list.map((e) => '    "' + e + '"').join('\\n') + '\\n';
            }
            return '';
          },
        });
        fs.appendFileSync(eventsPath, JSON.stringify({ actor: 'A', kind: 'exit' }) + '\\n');
      `;

      const scriptB = `
        import fs from 'node:fs';
        import { importSigningIdentity } from ${JSON.stringify(moduleUrl)};
        const lockDir = process.argv[1];
        const kcB = process.argv[2];
        const searchListPath = process.argv[3];
        const eventsPath = process.argv[4];
        const bEntered = process.argv[5];
        const allowAResume = process.argv[6];
        const wait = new Int32Array(new SharedArrayBuffer(4));
        importSigningIdentity({
          pkcs12Base64: Buffer.from('b').toString('base64'),
          pkcs12Password: 'fake-p12',
          keychainPassword: 'fake-kc',
          keychainPath: kcB,
          teamId: ${JSON.stringify(TEAM)},
          lockDir,
          lockTimeoutMs: 5000,
          lockPollIntervalMs: 10,
          runCommand: (_tool, args) => {
            const list = JSON.parse(fs.readFileSync(searchListPath).toString('utf8'));
            if (args[0] === 'create-keychain') {
              fs.writeFileSync(bEntered, '1');
              fs.appendFileSync(eventsPath, JSON.stringify({ actor: 'B', kind: 'enter' }) + '\\n');
              fs.writeFileSync(kcB, 'fake-b');
              fs.writeFileSync(searchListPath, JSON.stringify([kcB, ...list]));
              // Let A resume while B is actively inside its critical section.
              fs.writeFileSync(allowAResume, '1');
              Atomics.wait(wait, 0, 0, 220);
              return '';
            }
            if (args[0] === 'list-keychains' && args[3] === '-s') {
              fs.writeFileSync(searchListPath, JSON.stringify(args.slice(4)));
              return '';
            }
            if (args[0] === 'list-keychains') {
              return list.map((e) => '    "' + e + '"').join('\\n') + '\\n';
            }
            if (args[0] === 'find-identity') {
              fs.rmSync(bEntered, { force: true });
              fs.appendFileSync(eventsPath, JSON.stringify({ actor: 'B', kind: 'exit' }) + '\\n');
              return '  1) ' + 'B'.repeat(40) + ' "Developer ID Application: Lei Sun (${TEAM})"\\n     1 valid identities found\\n';
            }
            return '';
          },
        });
      `;

      const waitForExit = (child: ReturnType<typeof spawn>, label: string) =>
        new Promise<void>((res, rej) => {
          let stderr = '';
          child.stderr?.on('data', (chunk) => { stderr += String(chunk); });
          child.on('error', rej);
          child.on('close', (code) => {
            if (code === 0) res();
            else rej(new Error(`child ${label} exited ${code}: ${stderr}`));
          });
        });

      const procA = spawn(
        process.execPath,
        ['--input-type=module', '-e', scriptA, deadHolderPath, aPausedBeforeReclaim, allowAResume, lockDir, kcA, searchListPath, eventsPath, bEnteredCs],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );
      const waitBuf = new Int32Array(new SharedArrayBuffer(4));
      const pauseDeadline = Date.now() + 5000;
      while (!existsSync(aPausedBeforeReclaim) && Date.now() < pauseDeadline) {
        Atomics.wait(waitBuf, 0, 0, 10);
      }
      expect(existsSync(aPausedBeforeReclaim)).toBe(true);

      const procB = spawn(
        process.execPath,
        ['--input-type=module', '-e', scriptB, lockDir, kcB, searchListPath, eventsPath, bEnteredCs, allowAResume],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );

      await Promise.all([waitForExit(procA, 'A'), waitForExit(procB, 'B')]);

      const events = readFileSync(eventsPath).toString('utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { actor: string; kind: string; sawBActive?: boolean });
      expect(events).toEqual([
        { actor: 'B', kind: 'enter' },
        { actor: 'B', kind: 'exit' },
        { actor: 'A', kind: 'enter', sawBActive: false },
        { actor: 'A', kind: 'exit' },
      ]);
      // Sibling keychain B and login keychain remain intact; A is gone.
      expect(JSON.parse(readFileSync(searchListPath).toString('utf8'))).toEqual([kcB, loginKeychain]);
      expect(existsSync(kcA)).toBe(false);
      expect(existsSync(kcB)).toBe(true);
      expect(existsSync(lockDir)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('unlinks unreadable signing files and fails closed when deletion or verification fails even with an empty search list', () => {
    const dir = mkdtempSync(join(tmpdir(), 'imcodes-kc-unreadable-'));
    const lockedParent = join(dir, 'locked-parent');
    try {
      const lockDir = join(dir, 'cleanup.lock');
      const unreadableRemovable = join(dir, 'unreadable.keychain-db');
      writeFileSync(unreadableRemovable, 'non-sensitive-placeholder', 'utf8');
      chmodSync(unreadableRemovable, 0o000);

      // Mode 000 in writable parent dir: MUST be unlinked and removed cleanly.
      removeSigningMaterial({
        keychainPath: unreadableRemovable,
        lockDir,
        runCommand: (_tool: string, args: string[]) => {
          if (args[0] === 'delete-keychain') throw new Error('security delete-keychain failed');
          if (args[0] === 'list-keychains') return '';
          return '';
        },
      });
      expect(existsSync(unreadableRemovable)).toBe(false);
      expect(existsSync(lockDir)).toBe(false);

      // Mode 000 in unwritable parent dir (when non-root): delete fails & list is empty -> MUST fail loudly and release lock.
      if (typeof process.getuid === 'function' && process.getuid() !== 0) {
        mkdirSync(lockedParent, { mode: 0o700 });
        const unremovableKeychain = join(lockedParent, 'imcodes-macos-release-signing.keychain-db');
        writeFileSync(unremovableKeychain, 'non-sensitive-placeholder', 'utf8');
        chmodSync(unremovableKeychain, 0o000);
        chmodSync(lockedParent, 0o500);

        let searchList = [unremovableKeychain];
        expect(() =>
          removeSigningMaterial({
            keychainPath: unremovableKeychain,
            lockDir,
            runCommand: (tool: string, args: string[]) => {
              if (args[0] === 'delete-keychain') throw new Error('security delete-keychain failed');
              if (tool === MACOS_RELEASE_SIGNING_TOOLS.security && args[0] === 'list-keychains' && args[3] === '-s') {
                const next = args.slice(4);
                if (next.length > 0) searchList = next;
                return '';
              }
              if (
                tool === MACOS_RELEASE_SIGNING_TOOLS.defaults
                && args[0] === 'write'
                && args[1] === 'com.apple.security'
                && args[2] === 'DLDBSearchList'
                && args[3] === '-array'
              ) {
                searchList = [];
                return '';
              }
              if (args[0] === 'list-keychains') {
                return searchList.map((e) => `    "${e}"`).join('\n');
              }
              return '';
            },
          }),
        ).toThrow(/macOS release-signing material cleanup was incomplete.*unlink failed/u);
        expect(searchList).toEqual([]);
        expect(existsSync(lockDir)).toBe(false);
        chmodSync(lockedParent, 0o700);
        expect(existsSync(unremovableKeychain)).toBe(true);
      }

      // Unexpected directory at candidate path: MUST NOT be recursively deleted and MUST fail loudly.
      const dirKeychain = join(dir, 'unexpected-dir.keychain-db');
      mkdirSync(dirKeychain, { mode: 0o700 });
      writeFileSync(join(dirKeychain, 'keep.txt'), 'preserve', 'utf8');
      expect(() =>
        removeSigningMaterial({
          keychainPath: dirKeychain,
          lockDir,
          runCommand: (_tool: string, args: string[]) => {
            if (args[0] === 'delete-keychain') throw new Error('security delete-keychain failed');
            if (args[0] === 'list-keychains') return '';
            return '';
          },
        }),
      ).toThrow(/macOS release-signing material cleanup was incomplete.*unexpected-dir\.keychain-db/u);
      expect(existsSync(join(dirKeychain, 'keep.txt'))).toBe(true);
      expect(existsSync(lockDir)).toBe(false);
    } finally {
      try { chmodSync(lockedParent, 0o700); } catch { /* ignore */ }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('appends --keychain only to real signing codesign invocations and respects explicit keychain overrides', () => {
    const kc = '/tmp/job-a/signing.keychain-db';
    const sha1 = 'A'.repeat(40);

    expect(appendCodesignKeychainArgs(['--force', '--timestamp', '--sign', sha1, '/tmp/app'], kc)).toEqual([
      '--force', '--timestamp', '--sign', sha1, '--keychain', kc, '/tmp/app',
    ]);
    expect(appendCodesignKeychainArgs(['--force', '-s', sha1, '/tmp/app'], kc)).toEqual([
      '--force', '-s', sha1, '--keychain', kc, '/tmp/app',
    ]);
    expect(appendCodesignKeychainArgs(['--force', `--sign=${sha1}`, '/tmp/app'], kc)).toEqual([
      '--force', `--sign=${sha1}`, '--keychain', kc, '/tmp/app',
    ]);
    expect(appendCodesignKeychainArgs(['--force', '--sign', sha1, '--', '/tmp/--verify'], kc)).toEqual([
      '--force', '--sign', sha1, '--keychain', kc, '--', '/tmp/--verify',
    ]);
    // Unset / ad-hoc / verify / non-signing / already-pinned must remain unchanged
    for (const args of [
      ['--force', '--sign', '-', '/tmp/app'],
      ['--force', '-s', '-', '/tmp/app'],
      ['--force', '--sign=-', '/tmp/app'],
      ['--force', '-s-', '/tmp/app'],
      ['--verify', '--deep', '--strict', '/tmp/app'],
      ['-V', '/tmp/app'],
      ['--remove-signature', '/tmp/app'],
      ['--force', '--sign', sha1, '--keychain', '/other/kc', '/tmp/app'],
      ['--force', '--sign', sha1, '--keychain=/other/kc', '/tmp/app'],
    ]) {
      expect(appendCodesignKeychainArgs(args, kc)).toEqual(args);
    }
    expect(appendCodesignKeychainArgs(['--force', '--sign', sha1, '/tmp/app'], '')).toEqual([
      '--force', '--sign', sha1, '/tmp/app',
    ]);

    const seen: string[][] = [];
    const prevKc = process.env.IMCODES_MACOS_KEYCHAIN_PATH;
    try {
      process.env.IMCODES_MACOS_KEYCHAIN_PATH = kc;
      runCodesignWithTimestampRetry('codesign', ['--force', '--sign', sha1, '/tmp/app'], {}, {
        run: (_tool: string, args: string[]) => {
          seen.push(args);
          return '';
        },
      });
      runCodesignWithTimestampRetry('codesign', ['--force', '--sign', sha1, '/tmp/app'], {}, {
        keychainPath: '',
        run: (_tool: string, args: string[]) => {
          seen.push(args);
          return '';
        },
      });
      expect(seen[0]).toEqual(['--force', '--sign', sha1, '--keychain', kc, '/tmp/app']);
      expect(seen[1]).toEqual(['--force', '--sign', sha1, '/tmp/app']);
    } finally {
      if (prevKc === undefined) delete process.env.IMCODES_MACOS_KEYCHAIN_PATH;
      else process.env.IMCODES_MACOS_KEYCHAIN_PATH = prevKc;
    }
  });

  it('redacts passwords when security commands fail during importSigningIdentity', () => {
    const dir = mkdtempSync(join(tmpdir(), 'imcodes-kc-redact-'));
    try {
      const lockDir = join(dir, 'redact.lock');
      const keychainPath = join(dir, 'signing.keychain-db');
      const fakeP12Password = 'FAKE-P12-SECRET-98765!';
      const fakeKeychainPassword = 'FAKE-KC-SECRET-12345!';

      let thrown: (Error & { stderr?: string; stdout?: string }) | undefined;
      try {
        importSigningIdentity({
          pkcs12Base64: Buffer.from('fake-p12').toString('base64'),
          pkcs12Password: fakeP12Password,
          keychainPassword: fakeKeychainPassword,
          keychainPath,
          teamId: TEAM,
          lockDir,
          runCommand: (_tool: string, args: string[]) => {
            if (args[0] === 'import') {
              const err = new Error(
                `Command failed: /usr/bin/security import ${keychainPath}.p12 -k ${keychainPath} -P ${fakeP12Password}`,
              ) as Error & { status?: number; stderr?: string; stdout?: string };
              err.status = 1;
              err.stderr = `security: SecKeychainItemImport failed for ${fakeP12Password} / ${fakeKeychainPassword}`;
              err.stdout = `echo ${fakeKeychainPassword}`;
              throw err;
            }
            return '';
          },
        });
      } catch (error) {
        thrown = error as Error & { stderr?: string; stdout?: string };
      }
      expect(thrown).toBeDefined();
      expect(thrown!.message).not.toContain(fakeP12Password);
      expect(thrown!.message).not.toContain(fakeKeychainPassword);
      expect(thrown!.message).toContain('[REDACTED]');
      expect(thrown!.stderr ?? '').not.toContain(fakeP12Password);
      expect(thrown!.stderr ?? '').not.toContain(fakeKeychainPassword);
      expect(thrown!.stdout ?? '').not.toContain(fakeKeychainPassword);
      expect(existsSync(`${keychainPath}.p12`)).toBe(false);
      expect(existsSync(lockDir)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('macOS AppleDouble/metadata defense and automatic notarytool log summary', () => {
  it('classifies AppleDouble/metadata names accurately without matching legitimate dotfiles', () => {
    for (const bad of ['._foo', '._ncurses-MIT.txt', '._73', '.DS_Store', '__MACOSX']) {
      expect(isMacosMetadataEntryName(bad), bad).toBe(true);
    }
    for (const bad of ['._foo', '._ncurses-MIT.txt', '__MACOSX']) {
      expect(isMacosAppleDoubleEntryName(bad), bad).toBe(true);
    }
    expect(isMacosAppleDoubleEntryName('.DS_Store')).toBe(false);

    for (const good of ['.bin', '.npmignore', '.npmrc', '.gitignore', '.eslintrc', '.keep', '.env', '.package-lock.json', '.github']) {
      expect(isMacosMetadataEntryName(good), good).toBe(false);
      expect(isMacosAppleDoubleEntryName(good), good).toBe(false);
    }
  });

  it('finds and strips metadata iteratively without following symlinks or deleting legitimate dotfiles', () => {
    const dir = mkdtempSync(join(tmpdir(), 'imcodes-macos-meta-'));
    const externalDir = mkdtempSync(join(tmpdir(), 'imcodes-macos-meta-ext-'));
    try {
      const appDir = join(dir, 'IM.codes.app');
      mkdirSync(join(appDir, 'Contents', 'Resources', 'licenses'), { recursive: true });
      mkdirSync(join(appDir, 'Contents', 'Resources', 'terminfo', '73'), { recursive: true });
      mkdirSync(join(appDir, 'Contents', 'Resources', 'node_modules', '.bin'), { recursive: true });
      mkdirSync(join(appDir, 'Contents', 'Resources', '__MACOSX', 'sub'), { recursive: true });

      writeFileSync(join(appDir, 'Contents', 'Resources', 'licenses', '._ncurses-MIT.txt'), 'appledouble');
      writeFileSync(join(appDir, 'Contents', 'Resources', 'licenses', 'ncurses-MIT.txt'), 'license');
      writeFileSync(join(appDir, 'Contents', 'Resources', 'terminfo', '73', '._screen'), 'appledouble');
      writeFileSync(join(appDir, 'Contents', 'Resources', 'terminfo', '73', 'screen'), 'terminfo');
      writeFileSync(join(appDir, 'Contents', 'Resources', '.DS_Store'), 'dsstore');
      writeFileSync(join(appDir, 'Contents', 'Resources', '__MACOSX', 'sub', '._inside'), 'inside');
      writeFileSync(join(appDir, 'Contents', 'Resources', 'node_modules', '.bin', 'cli'), 'cli');
      writeFileSync(join(appDir, 'Contents', 'Resources', '.npmignore'), '');
      writeFileSync(join(appDir, 'Contents', 'Resources', '.env'), 'K=V');

      // External symlink target containing ._external must NOT be traversed or deleted.
      writeFileSync(join(externalDir, '._external'), 'keep');
      writeFileSync(join(externalDir, 'real.txt'), 'keep');
      symlinkSync(externalDir, join(appDir, 'Contents', 'Resources', 'ext-link'));
      // Dangling symlink with normal name stays intact.
      symlinkSync(join(dir, 'missing-target'), join(appDir, 'Contents', 'Resources', 'dangling-link'));
      // Symlink whose own name is ._link is removed without touching externalDir.
      symlinkSync(externalDir, join(appDir, 'Contents', 'Resources', '._link'));

      // Non-directory and missing paths are safe no-ops.
      const singleFile = join(dir, 'worker-bin');
      writeFileSync(singleFile, 'bin');
      expect(findMacosMetadataFiles(singleFile)).toEqual([]);
      expect(stripMacosMetadataFiles(singleFile)).toEqual([]);
      expect(findMacosMetadataFiles(join(dir, 'nonexistent'))).toEqual([]);

      // Bounded maxResults stops early.
      expect(findMacosMetadataFiles(appDir, { maxResults: 2 })).toHaveLength(2);

      // AppleDouble-only omits .DS_Store.
      const appleDoubleFound = findMacosMetadataFiles(appDir, { appleDoubleOnly: true });
      expect(appleDoubleFound).toEqual([
        'Contents/Resources/._link',
        'Contents/Resources/__MACOSX',
        'Contents/Resources/licenses/._ncurses-MIT.txt',
        'Contents/Resources/terminfo/73/._screen',
      ]);

      // Full strip removes all metadata and preserves dotfiles & symlink targets.
      const removed = stripMacosMetadataFiles(appDir);
      expect(removed).toEqual([
        'Contents/Resources/.DS_Store',
        'Contents/Resources/._link',
        'Contents/Resources/__MACOSX',
        'Contents/Resources/licenses/._ncurses-MIT.txt',
        'Contents/Resources/terminfo/73/._screen',
      ]);
      expect(findMacosMetadataFiles(appDir)).toEqual([]);
      expect(existsSync(join(appDir, 'Contents', 'Resources', 'licenses', 'ncurses-MIT.txt'))).toBe(true);
      expect(existsSync(join(appDir, 'Contents', 'Resources', 'terminfo', '73', 'screen'))).toBe(true);
      expect(existsSync(join(appDir, 'Contents', 'Resources', 'node_modules', '.bin', 'cli'))).toBe(true);
      expect(existsSync(join(appDir, 'Contents', 'Resources', '.npmignore'))).toBe(true);
      expect(existsSync(join(appDir, 'Contents', 'Resources', '.env'))).toBe(true);
      expect(existsSync(join(externalDir, '._external'))).toBe(true);
      expect(existsSync(join(externalDir, 'real.txt'))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(externalDir, { recursive: true, force: true });
    }
  });

  it('formats notarytool log JSON and non-JSON summaries with bounded issues and length', () => {
    const jsonLog = JSON.stringify({
      status: 'Invalid',
      statusSummary: 'Archive contains critical validation errors',
      issues: Array.from({ length: 12 }, (_, idx) => ({
        severity: 'error',
        architecture: idx % 2 === 0 ? 'arm64' : 'x86_64',
        path: `IM.codes.app/Contents/MacOS/IM.codes#${idx}`,
        message: 'The signature of the binary is invalid.',
      })),
    });
    const summary = formatNotarizationLogSummary(jsonLog, { maxIssues: 3 });
    expect(summary).toContain('status=Invalid');
    expect(summary).toContain('Archive contains critical validation errors');
    expect(summary).toContain('IM.codes#0');
    expect(summary).toContain('IM.codes#2');
    expect(summary).not.toContain('IM.codes#3');
    expect(summary).toContain('... and 9 more issue(s)');

    const hugeText = `plain error ${'x'.repeat(500)}`;
    const truncated = formatNotarizationLogSummary(hugeText, { maxChars: 120 });
    expect(truncated.length).toBeLessThanOrEqual(120);
    expect(truncated).toContain('[truncated]');
    expect(formatNotarizationLogSummary('')).toBe('');
  });

  it('refuses to notarize a .app containing ._* / __MACOSX before ditto/upload and swallows log failures without hiding the rejection', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'imcodes-prenotarize-'));
    try {
      const appDir = join(dir, 'IM.codes.app');
      mkdirSync(join(appDir, 'Contents', 'Resources', 'licenses'), { recursive: true });
      writeFileSync(join(appDir, 'Contents', 'Resources', 'licenses', '._ncurses-MIT.txt'), 'appledouble');
      const runAsync = vi.fn(async () => '');
      const rm = vi.fn(async () => {});

      expect(() => notarizeAndStaple({
        artifactPath: appDir,
        apiKeyPath: '/tmp/key.p8',
        apiKeyId: 'KEY1234567',
        apiIssuer: '00000000-0000-0000-0000-000000000000',
      })).toThrow(/Refusing to notarize[\s\S]*\._ncurses-MIT\.txt/u);

      // Sync notarizeExecutable rejects non-staplable path with log fetch error swallowed & credentials redacted.
      const binaryPath = join(dir, 'worker-bin');
      writeFileSync(binaryPath, 'binary');
      const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      try {
        await expect(notarizeExecutableAsync(
          {
            artifactPath: binaryPath,
            apiKeyPath: '/tmp/key.p8',
            apiKeyId: 'SECRET_KEY_ID',
            apiIssuer: 'SECRET_ISSUER_ID',
            submissionAttempts: 3,
          },
          {
            runAsync: async (tool: string, args: string[]) => {
              runAsync(tool, args);
              if (tool.endsWith('ditto')) return '';
              if (args[0] === 'notarytool' && args[1] === 'log') {
                throw new Error('log failed with SECRET_KEY_ID and SECRET_ISSUER_ID');
              }
              return JSON.stringify({ id: 'sub-log-fail', status: 'Invalid' });
            },
            rm,
          },
        )).rejects.toThrow('notarization was not accepted: status=Invalid submissionId=sub-log-fail');

        const stderrText = stderrSpy.mock.calls.map(([c]) => String(c)).join('');
        expect(stderrText).toContain('failed to fetch notarytool log for sub-log-fail');
        expect(stderrText).not.toContain('SECRET_KEY_ID');
        expect(stderrText).not.toContain('SECRET_ISSUER_ID');
        expect(rm).toHaveBeenCalledWith(`${binaryPath}.notarize.zip`);
        expect(typeof notarizeExecutable).toBe('function');
      } finally {
        stderrSpy.mockRestore();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('automatically fetches notarytool log once on sync notarizeExecutable / notarizeAndStaple rejection without retrying submit', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'imcodes-sync-notary-log-'));
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const seenCalls: Array<{ tool: string; args: string[] }> = [];
    try {
      const actualChildProcess = await vi.importActual<typeof import('node:child_process')>('node:child_process');
      vi.resetModules();
      vi.doMock('node:child_process', () => ({
        ...actualChildProcess,
        execFileSync: (tool: string, args: string[]) => {
          seenCalls.push({ tool, args });
          if (tool.endsWith('ditto')) return '';
          if (args[0] === 'notarytool' && args[1] === 'log') {
            return JSON.stringify({
              status: 'Invalid',
              statusSummary: 'Archive contains critical validation errors',
              issues: [{
                severity: 'error',
                architecture: 'x86_64',
                path: 'IM.codes.app/Contents/MacOS/IM.codes',
                message: 'The signature of the binary is invalid.',
              }],
            });
          }
          if (args[0] === 'notarytool' && args[1] === 'submit') {
            return JSON.stringify({ id: 'sub-sync-bad', status: 'Invalid' });
          }
          return '';
        },
      }));
      const fresh = await import('../../scripts/macos-release-signing.mjs');
      const binaryPath = join(dir, 'worker-sync');
      writeFileSync(binaryPath, 'binary-bytes');
      writeFileSync(`${binaryPath}.notarize.zip`, 'zip-bytes');

      expect(() => fresh.notarizeExecutable({
        artifactPath: binaryPath,
        apiKeyPath: '/tmp/key.p8',
        apiKeyId: 'KEY1234567',
        apiIssuer: '00000000-0000-0000-0000-000000000000',
        submissionAttempts: 3,
      })).toThrow(/notarization was not accepted: status=Invalid submissionId=sub-sync-bad[\s\S]*The signature of the binary is invalid/u);

      const submitCalls = seenCalls.filter((c) => c.args[0] === 'notarytool' && c.args[1] === 'submit');
      const logCalls = seenCalls.filter((c) => c.args[0] === 'notarytool' && c.args[1] === 'log');
      expect(submitCalls).toHaveLength(1);
      expect(logCalls).toHaveLength(1);
      expect(logCalls[0]!.args[2]).toBe('sub-sync-bad');
      expect(existsSync(`${binaryPath}.notarize.zip`)).toBe(false);
      expect(stderrSpy.mock.calls.map(([c]) => String(c)).join('')).toContain('The signature of the binary is invalid');
    } finally {
      vi.doUnmock('node:child_process');
      vi.resetModules();
      stderrSpy.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('redacts synthetic apiKeyPath, apiKeyId, apiIssuer, flag values, and PEM blocks across JSON, non-JSON, and log-failure diagnostics (sync + async)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'imcodes-notary-redact-'));
    const synthKeyPath = '/tmp/synth-secrets/imcodes-synth-notary.p8';
    const synthKeyId = 'SYNTHKEY99';
    const synthIssuer = '11111111-2222-3333-4444-555555555555';
    const synthPem = '-----BEGIN PRIVATE KEY-----\nMIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEH\n-----END PRIVATE KEY-----';
    const binaryPath = join(dir, 'worker-redact');
    writeFileSync(binaryPath, 'binary-bytes');

    const assertNoSecrets = (text: string, label: string) => {
      expect(text, label).not.toContain(synthKeyPath);
      expect(text, label).not.toContain(synthKeyId);
      expect(text, label).not.toContain(synthIssuer);
      expect(text, label).not.toContain('MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEH');
      expect(text, label).not.toContain('/other/secret.p8');
    };

    const scenarios: Array<{
      label: string;
      logImpl: () => string;
      expectMessageContains: string;
    }> = [
      {
        label: 'JSON issue containing credentials and PEM',
        logImpl: () => JSON.stringify({
          status: 'Invalid',
          statusSummary: `failed for ${synthKeyId} issuer=${synthIssuer} key=${synthKeyPath}`,
          issues: [{
            severity: 'error',
            architecture: 'arm64',
            path: `IM.codes.app/Contents/MacOS/IM.codes`,
            message: `Invalid sig; key=${synthKeyPath} id=${synthKeyId} issuer=${synthIssuer} ${synthPem}`,
          }],
        }),
        expectMessageContains: 'Invalid sig;',
      },
      {
        label: 'non-JSON stdout containing credentials, CLI flags, and PEM',
        logImpl: () => `error from --key /other/secret.p8 --key-id ${synthKeyId} --issuer ${synthIssuer} path=${synthKeyPath}\n${synthPem}`,
        expectMessageContains: 'error from --key [REDACTED]',
      },
      {
        label: 'log runner throws execFile Command failed error with argv and key path',
        logImpl: () => {
          const err = new Error(
            `Command failed: /usr/bin/xcrun notarytool log sub-redact --key ${synthKeyPath} --key-id ${synthKeyId} --issuer ${synthIssuer}\nauth failed for ${synthKeyPath}`,
          ) as Error & { status?: number; stderr?: string };
          err.status = 1;
          err.stderr = `unauthorized --key ${synthKeyPath} ${synthKeyId} ${synthIssuer}`;
          throw err;
        },
        expectMessageContains: 'notarization was not accepted: status=Invalid submissionId=sub-redact',
      },
    ];

    for (const scenario of scenarios) {
      // Async path
      const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      let thrown: Error | undefined;
      try {
        await notarizeExecutableAsync(
          {
            artifactPath: binaryPath,
            apiKeyPath: synthKeyPath,
            apiKeyId: synthKeyId,
            apiIssuer: synthIssuer,
            submissionAttempts: 3,
          },
          {
            runAsync: async (tool: string, args: string[]) => {
              if (tool.endsWith('ditto')) return '';
              if (args[0] === 'notarytool' && args[1] === 'log') return scenario.logImpl();
              return JSON.stringify({ id: 'sub-redact', status: 'Invalid' });
            },
            rm: async () => {},
          },
        );
      } catch (err) {
        thrown = err as Error;
      } finally {
        const stderrText = stderrSpy.mock.calls.map(([c]) => String(c)).join('');
        stderrSpy.mockRestore();
        expect(thrown, scenario.label).toBeDefined();
        expect(thrown!.message, scenario.label).toContain('notarization was not accepted: status=Invalid submissionId=sub-redact');
        expect(thrown!.message, scenario.label).toContain(scenario.expectMessageContains.startsWith('notarization') ? 'sub-redact' : scenario.expectMessageContains);
        assertNoSecrets(thrown!.message, `${scenario.label} (async error)`);
        assertNoSecrets(stderrText, `${scenario.label} (async stderr)`);
        if (scenario.label.includes('Command failed')) {
          expect(stderrText).toContain('failed to fetch notarytool log for sub-redact');
          expect(stderrText).not.toContain('Command failed:');
        }
      }

      // Sync path
      const syncStderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      let syncThrown: Error | undefined;
      try {
        const actualChildProcess = await vi.importActual<typeof import('node:child_process')>('node:child_process');
        vi.resetModules();
        vi.doMock('node:child_process', () => ({
          ...actualChildProcess,
          execFileSync: (tool: string, args: string[]) => {
            if (tool.endsWith('ditto')) return '';
            if (args[0] === 'notarytool' && args[1] === 'log') return scenario.logImpl();
            if (args[0] === 'notarytool' && args[1] === 'submit') {
              return JSON.stringify({ id: 'sub-redact', status: 'Invalid' });
            }
            return '';
          },
        }));
        const fresh = await import('../../scripts/macos-release-signing.mjs');
        fresh.notarizeExecutable({
          artifactPath: binaryPath,
          apiKeyPath: synthKeyPath,
          apiKeyId: synthKeyId,
          apiIssuer: synthIssuer,
          submissionAttempts: 3,
        });
      } catch (err) {
        syncThrown = err as Error;
      } finally {
        const syncStderrText = syncStderrSpy.mock.calls.map(([c]) => String(c)).join('');
        syncStderrSpy.mockRestore();
        vi.doUnmock('node:child_process');
        vi.resetModules();
        expect(syncThrown, `${scenario.label} (sync)`).toBeDefined();
        expect(syncThrown!.message, `${scenario.label} (sync)`).toContain('notarization was not accepted: status=Invalid submissionId=sub-redact');
        assertNoSecrets(syncThrown!.message, `${scenario.label} (sync error)`);
        assertNoSecrets(syncStderrText, `${scenario.label} (sync stderr)`);
      }
    }

    rmSync(dir, { recursive: true, force: true });
  });
});

describe('macOS notarytool submit bounded backoff retry', () => {
  const TLS_ERROR_STDERR =
    'Error: HTTPClientError.connectionLost — Error Domain=NSURLErrorDomain Code=-1200 '
    + '"An SSL error has occurred and a secure connection to the server cannot be made." '
    + 'UserInfo={_kCFStreamErrorCodeKey=-9816, _kCFStreamErrorDomainKey=3}';

  it('exports bounded default backoff delays', () => {
    expect(MACOS_NOTARY_SUBMIT_RETRY_DELAYS_SECONDS).toEqual([5, 15, 30]);
    expect(Object.isFrozen(MACOS_NOTARY_SUBMIT_RETRY_DELAYS_SECONDS)).toBe(true);
  });

  it('retries NSURLErrorDomain Code=-1200/-9816 with bounded backoff in async path and succeeds', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'imcodes-notary-backoff-async-'));
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const binaryPath = join(dir, 'worker');
      writeFileSync(binaryPath, 'binary-bytes');
      const sleeps: number[] = [];
      let submitCalls = 0;

      const record = await notarizeExecutableAsync(
        {
          artifactPath: binaryPath,
          apiKeyPath: '/tmp/key.p8',
          apiKeyId: 'KEY1234567',
          apiIssuer: '00000000-0000-0000-0000-000000000000',
          submissionAttempts: 3,
        },
        {
          runAsync: async (tool: string) => {
            if (tool.endsWith('ditto')) return '';
            submitCalls += 1;
            if (submitCalls < 3) {
              const err = new Error('notarytool submit failed') as Error & { stderr?: string };
              err.stderr = TLS_ERROR_STDERR;
              throw err;
            }
            return JSON.stringify({ id: 'sub-tls-recovered', status: 'Accepted' });
          },
          sleepAsync: async (seconds: number) => {
            sleeps.push(seconds);
          },
          rm: async () => {},
        },
      );

      expect(submitCalls).toBe(3);
      expect(sleeps).toEqual([5, 15]);
      expect(record.submissionId).toBe('sub-tls-recovered');
    } finally {
      stderrSpy.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exhausts default bounded retries on persistent TLS failure and cleans up upload zip (async)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'imcodes-notary-exhaust-async-'));
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const binaryPath = join(dir, 'worker');
      writeFileSync(binaryPath, 'binary-bytes');
      const sleeps: number[] = [];
      const removed: string[] = [];
      let submitCalls = 0;

      await expect(
        notarizeExecutableAsync(
          {
            artifactPath: binaryPath,
            apiKeyPath: '/tmp/key.p8',
            apiKeyId: 'KEY1234567',
            apiIssuer: '00000000-0000-0000-0000-000000000000',
          },
          {
            runAsync: async (tool: string) => {
              if (tool.endsWith('ditto')) return '';
              submitCalls += 1;
              const err = new Error('notarytool submit failed') as Error & { stderr?: string };
              err.stderr = TLS_ERROR_STDERR;
              throw err;
            },
            sleepAsync: async (seconds: number) => {
              sleeps.push(seconds);
            },
            rm: async (path: string) => {
              removed.push(path);
            },
          },
        ),
      ).rejects.toThrow(/notarytool submit failed/u);

      expect(submitCalls).toBe(4);
      expect(sleeps).toEqual([5, 15, 30]);
      expect(removed).toEqual([`${binaryPath}.notarize.zip`]);
    } finally {
      stderrSpy.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('honors input.attempts when submissionAttempts is omitted and rejects attempts=0', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'imcodes-notary-attempts-'));
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const binaryPath = join(dir, 'worker');
      writeFileSync(binaryPath, 'binary-bytes');
      const sleeps: number[] = [];
      let submitCalls = 0;

      await expect(
        notarizeExecutableAsync(
          {
            artifactPath: binaryPath,
            apiKeyPath: '/tmp/key.p8',
            apiKeyId: 'KEY1234567',
            apiIssuer: '00000000-0000-0000-0000-000000000000',
            attempts: 2,
            notarySubmitRetryDelaysSeconds: [3, 9],
          },
          {
            runAsync: async (tool: string) => {
              if (tool.endsWith('ditto')) return '';
              submitCalls += 1;
              const err = new Error('tls blip') as Error & { stderr?: string };
              err.stderr = 'NSURLErrorDomain Code=-1200';
              throw err;
            },
            sleepAsync: async (seconds: number) => {
              sleeps.push(seconds);
            },
            rm: async () => {},
          },
        ),
      ).rejects.toThrow(/tls blip/u);

      expect(submitCalls).toBe(2);
      expect(sleeps).toEqual([3]);

      await expect(
        notarizeExecutableAsync(
          {
            artifactPath: binaryPath,
            apiKeyPath: '/tmp/key.p8',
            apiKeyId: 'KEY1234567',
            apiIssuer: '00000000-0000-0000-0000-000000000000',
            attempts: 0,
          },
          { runAsync: async () => '' },
        ),
      ).rejects.toThrow(/submissionAttempts must be a positive integer/u);
    } finally {
      stderrSpy.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never sleeps or retries on Apple Invalid rejection or auth error (async + sync)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'imcodes-notary-no-retry-'));
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const binaryPath = join(dir, 'worker');
      writeFileSync(binaryPath, 'binary-bytes');

      for (const mode of ['invalid', 'auth'] as const) {
        const asyncSleeps: number[] = [];
        let asyncSubmits = 0;
        await expect(
          notarizeExecutableAsync(
            {
              artifactPath: binaryPath,
              apiKeyPath: '/tmp/key.p8',
              apiKeyId: 'KEY1234567',
              apiIssuer: '00000000-0000-0000-0000-000000000000',
            },
            {
              runAsync: async (tool: string, args: string[]) => {
                if (tool.endsWith('ditto')) return '';
                if (args[0] === 'notarytool' && args[1] === 'log') return JSON.stringify({ status: 'Invalid', issues: [] });
                asyncSubmits += 1;
                if (mode === 'invalid') return JSON.stringify({ id: 'sub-inv', status: 'Invalid' });
                const err = new Error('HTTP status code: 401. Invalid credentials.') as Error & { stderr?: string };
                err.stderr = 'Error: HTTP status code: 401. Invalid credentials.';
                throw err;
              },
              sleepAsync: async (seconds: number) => {
                asyncSleeps.push(seconds);
              },
              rm: async () => {},
            },
          ),
        ).rejects.toThrow(mode === 'invalid' ? /submissionId=sub-inv/u : /401\. Invalid credentials/u);
        expect(asyncSubmits, `async ${mode}`).toBe(1);
        expect(asyncSleeps, `async ${mode} sleeps`).toEqual([]);

        const syncSleeps: number[] = [];
        let syncSubmits = 0;
        expect(() => notarizeExecutable(
          {
            artifactPath: binaryPath,
            apiKeyPath: '/tmp/key.p8',
            apiKeyId: 'KEY1234567',
            apiIssuer: '00000000-0000-0000-0000-000000000000',
          },
          {
            run: (tool: string, args: string[]) => {
              if (tool.endsWith('ditto')) return '';
              if (args[0] === 'notarytool' && args[1] === 'log') return JSON.stringify({ status: 'Invalid', issues: [] });
              syncSubmits += 1;
              if (mode === 'invalid') return JSON.stringify({ id: 'sub-inv-sync', status: 'Invalid' });
              const err = new Error('HTTP status code: 401. Invalid credentials.') as Error & { stderr?: string };
              err.stderr = 'Error: HTTP status code: 401. Invalid credentials.';
              throw err;
            },
            sleepSeconds: (seconds: number) => {
              syncSleeps.push(seconds);
            },
            rm: () => {},
          },
        )).toThrow(mode === 'invalid' ? /submissionId=sub-inv-sync/u : /401\. Invalid credentials/u);
        expect(syncSubmits, `sync ${mode}`).toBe(1);
        expect(syncSleeps, `sync ${mode} sleeps`).toEqual([]);
      }
    } finally {
      stderrSpy.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('retries NSURLErrorDomain Code=-1200/-9816 with bounded backoff in sync path and supports custom empty delays', () => {
    const dir = mkdtempSync(join(tmpdir(), 'imcodes-notary-backoff-sync-'));
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const binaryPath = join(dir, 'worker');
      writeFileSync(binaryPath, 'binary-bytes');
      const sleeps: number[] = [];
      let submitCalls = 0;

      const record = notarizeExecutable(
        {
          artifactPath: binaryPath,
          apiKeyPath: '/tmp/key.p8',
          apiKeyId: 'KEY1234567',
          apiIssuer: '00000000-0000-0000-0000-000000000000',
        },
        {
          run: (tool: string) => {
            if (tool.endsWith('ditto')) return '';
            submitCalls += 1;
            if (submitCalls <= 2) {
              const err = new Error('notarytool submit failed') as Error & { stderr?: string };
              err.stderr = TLS_ERROR_STDERR;
              throw err;
            }
            return JSON.stringify({ id: 'sub-sync-tls-ok', status: 'Accepted' });
          },
          sleepSeconds: (seconds: number) => {
            sleeps.push(seconds);
          },
          rm: () => {},
        },
      );

      expect(submitCalls).toBe(3);
      expect(sleeps).toEqual([5, 15]);
      expect(record.submissionId).toBe('sub-sync-tls-ok');

      const noDelaySleeps: number[] = [];
      let noDelayCalls = 0;
      expect(() => notarizeExecutable(
        {
          artifactPath: binaryPath,
          apiKeyPath: '/tmp/key.p8',
          apiKeyId: 'KEY1234567',
          apiIssuer: '00000000-0000-0000-0000-000000000000',
          notarySubmitRetryDelaysSeconds: [],
        },
        {
          run: (tool: string) => {
            if (tool.endsWith('ditto')) return '';
            noDelayCalls += 1;
            const err = new Error('notarytool submit failed') as Error & { stderr?: string };
            err.stderr = TLS_ERROR_STDERR;
            throw err;
          },
          sleepSeconds: (seconds: number) => {
            noDelaySleeps.push(seconds);
          },
          rm: () => {},
        },
      )).toThrow(/notarytool submit failed/u);
      expect(noDelayCalls).toBe(1);
      expect(noDelaySleeps).toEqual([]);
    } finally {
      stderrSpy.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never retries or sleeps on NSURLErrorDomain auth codes or HTTP 401/403 wrapped with transport wording (async + sync)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'imcodes-notary-nsurl-auth-'));
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const binaryPath = join(dir, 'worker');
      writeFileSync(binaryPath, 'binary-bytes');
      const authCases = [
        {
          label: 'NSURLErrorDomain -1013',
          stderr: 'Error Domain=NSURLErrorDomain Code=-1013 "User authentication required."',
          match: /Code=-1013/u,
        },
        {
          label: 'NSURLErrorDomain -1012',
          stderr: 'Error Domain=NSURLErrorDomain Code=-1012 "User cancelled authentication."',
          match: /Code=-1012/u,
        },
        {
          label: 'multiline NSURLErrorDomain -1013',
          stderr: 'domain: NSURLErrorDomain\ncode: -1013\nlocalizedDescription: Authentication failed',
          match: /code: -1013/u,
        },
        {
          label: 'NSURLErrorDomain wrapping HTTP 401',
          stderr: 'Error: HTTPClientError.connectionLost — Error Domain=NSURLErrorDomain Code=-1005 "HTTP status code: 401. Invalid credentials."',
          match: /401\. Invalid credentials/u,
        },
        {
          label: 'connectTimeout wrapping HTTP 403',
          stderr: 'Error: HTTPClientError.connectTimeout — HTTP status code: 403. Forbidden.',
          match: /403\. Forbidden/u,
        },
        {
          label: 'NSURLErrorDomain -1200 mixed with -1013',
          stderr: 'Error Domain=NSURLErrorDomain Code=-1200; nested Error Domain=NSURLErrorDomain Code=-1013',
          match: /Code=-1013/u,
        },
      ];

      for (const tc of authCases) {
        const asyncSleeps: number[] = [];
        const asyncRemoved: string[] = [];
        let asyncSubmits = 0;
        await expect(
          notarizeExecutableAsync(
            {
              artifactPath: binaryPath,
              apiKeyPath: '/tmp/key.p8',
              apiKeyId: 'KEY1234567',
              apiIssuer: '00000000-0000-0000-0000-000000000000',
            },
            {
              runAsync: async (tool: string) => {
                if (tool.endsWith('ditto')) return '';
                asyncSubmits += 1;
                const err = new Error(tc.stderr) as Error & { stderr?: string };
                err.stderr = tc.stderr;
                throw err;
              },
              sleepAsync: async (seconds: number) => {
                asyncSleeps.push(seconds);
              },
              rm: async (path: string) => {
                asyncRemoved.push(path);
              },
            },
          ),
        ).rejects.toThrow(tc.match);
        expect(asyncSubmits, `async ${tc.label}`).toBe(1);
        expect(asyncSleeps, `async ${tc.label} sleeps`).toEqual([]);
        expect(asyncRemoved, `async ${tc.label} cleanup`).toEqual([`${binaryPath}.notarize.zip`]);

        const syncSleeps: number[] = [];
        const syncRemoved: string[] = [];
        let syncSubmits = 0;
        expect(() => notarizeExecutable(
          {
            artifactPath: binaryPath,
            apiKeyPath: '/tmp/key.p8',
            apiKeyId: 'KEY1234567',
            apiIssuer: '00000000-0000-0000-0000-000000000000',
          },
          {
            run: (tool: string) => {
              if (tool.endsWith('ditto')) return '';
              syncSubmits += 1;
              const err = new Error(tc.stderr) as Error & { stderr?: string };
              err.stderr = tc.stderr;
              throw err;
            },
            sleepSeconds: (seconds: number) => {
              syncSleeps.push(seconds);
            },
            rm: (path: string) => {
              syncRemoved.push(path);
            },
          },
        )).toThrow(tc.match);
        expect(syncSubmits, `sync ${tc.label}`).toBe(1);
        expect(syncSleeps, `sync ${tc.label} sleeps`).toEqual([]);
        expect(syncRemoved, `sync ${tc.label} cleanup`).toEqual([`${binaryPath}.notarize.zip`]);
      }

      // Positive control: TLS key-exchange wording under NSURLErrorDomain -1200 must still retry
      const tlsKeySleeps: number[] = [];
      let tlsKeySubmits = 0;
      const tlsKeyRecord = await notarizeExecutableAsync(
        {
          artifactPath: binaryPath,
          apiKeyPath: '/tmp/key.p8',
          apiKeyId: 'KEY1234567',
          apiIssuer: '00000000-0000-0000-0000-000000000000',
        },
        {
          runAsync: async (tool: string) => {
            if (tool.endsWith('ditto')) return '';
            tlsKeySubmits += 1;
            if (tlsKeySubmits <= 2) {
              const err = new Error('notarytool submit failed') as Error & { stderr?: string };
              err.stderr = 'Error: HTTPClientError.connectionLost — Error Domain=NSURLErrorDomain Code=-1200 "TLS key exchange failed"';
              throw err;
            }
            return JSON.stringify({ id: 'sub-tls-key-ok', status: 'Accepted' });
          },
          sleepAsync: async (seconds: number) => {
            tlsKeySleeps.push(seconds);
          },
          rm: async () => {},
        },
      );
      expect(tlsKeySubmits).toBe(3);
      expect(tlsKeySleeps).toEqual([5, 15]);
      expect(tlsKeyRecord.submissionId).toBe('sub-tls-key-ok');
    } finally {
      stderrSpy.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('signInstallerPackage transient TSA retry', () => {
  const CI_8560_STDERR = [
    '2026-12-28 12:00:22.344 productsign[87580:3441881] CMS signature encoding failed: The timestamp service is not available. (-67885)',
    'Error signing data.',
    'productsign: error: Failed to sign the product.',
  ].join('\n');

  const VALID_PKGUTIL_OUTPUT = 'Package "installer.pkg":\n   Status: signed by a developer certificate issued by Apple\n';

  it('classifies the exact CI #8560 productsign -67885 output across string stderr, Buffer stderr, and message-only errors', () => {
    const strErr = Object.assign(new Error('productsign failed'), { stderr: CI_8560_STDERR });
    const bufErr = Object.assign(new Error('productsign failed'), { stderr: Buffer.from(CI_8560_STDERR, 'utf8') });
    const msgErr = new Error(CI_8560_STDERR);
    expect(isTransientCodesignTimestampFailure(strErr)).toBe(true);
    expect(isTransientCodesignTimestampFailure(bufErr)).toBe(true);
    expect(isTransientCodesignTimestampFailure(msgErr)).toBe(true);
  });

  it('retries the exact CI #8560 transient TSA error, cleans partial staged output, verifies pkgutil, and renames in place', () => {
    const dir = mkdtempSync(join(tmpdir(), 'imcodes-productsign-retry-'));
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const pkgPath = join(dir, 'imcodes-desktop.pkg');
      const stagedOut = `${pkgPath}.signed.tmp.pkg`;
      writeFileSync(pkgPath, 'unsigned-pkg');
      const calls: string[] = [];
      const sleeps: number[] = [];
      const removed: string[] = [];
      const renamed: Array<[string, string]> = [];
      let signCalls = 0;

      const result = signInstallerPackage(
        { pkgPath, identitySha1: 'A'.repeat(40), keychainPath: '/tmp/ci.keychain-db' },
        {
          run: (tool: string, args: string[]) => {
            calls.push(tool);
            if (tool === MACOS_RELEASE_SIGNING_TOOLS.productsign) {
              expect(args).toEqual(['--sign', 'A'.repeat(40), '--keychain', '/tmp/ci.keychain-db', pkgPath, stagedOut]);
              signCalls += 1;
              if (signCalls === 1) {
                writeFileSync(stagedOut, 'partial-pkg');
                throw Object.assign(new Error('productsign failed'), { stderr: Buffer.from(CI_8560_STDERR, 'utf8') });
              }
              expect(existsSync(stagedOut)).toBe(false);
              writeFileSync(stagedOut, 'signed-pkg');
              return '';
            }
            expect(tool).toBe(MACOS_RELEASE_SIGNING_TOOLS.pkgutil);
            expect(args).toEqual(['--check-signature', stagedOut]);
            return VALID_PKGUTIL_OUTPUT;
          },
          sleep: (seconds: number) => {
            sleeps.push(seconds);
          },
          rename: (from: string, to: string) => {
            renamed.push([from, to]);
          },
          rm: (target: string) => {
            removed.push(target);
            rmSync(target, { force: true });
          },
        },
      );

      expect(signCalls).toBe(2);
      expect(calls).toEqual([
        MACOS_RELEASE_SIGNING_TOOLS.productsign,
        MACOS_RELEASE_SIGNING_TOOLS.productsign,
        MACOS_RELEASE_SIGNING_TOOLS.pkgutil,
      ]);
      expect(sleeps).toEqual([MACOS_CODESIGN_TIMESTAMP_RETRY_DELAYS_SECONDS[0]]);
      expect(removed).toEqual([stagedOut, stagedOut]);
      expect(renamed).toEqual([[stagedOut, pkgPath]]);
      expect(result).toEqual({ pkgPath, signatureReport: VALID_PKGUTIL_OUTPUT.trim() });
      expect(stderrSpy).toHaveBeenCalledWith(
        `[macOS productsign] transient TSA failure; retry 2/${MACOS_CODESIGN_TIMESTAMP_RETRY_DELAYS_SECONDS.length + 1} in ${MACOS_CODESIGN_TIMESTAMP_RETRY_DELAYS_SECONDS[0]}s\n`,
      );
    } finally {
      stderrSpy.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('supports explicit outPath, exhausts configured retries, cleans stagedOut, and rethrows last error', () => {
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const pkgPath = '/tmp/in.pkg';
      const outPath = '/tmp/out.pkg';
      const stagedOut = `${outPath}.signed.tmp.pkg`;
      const sleeps: number[] = [];
      const removed: string[] = [];
      let signCalls = 0;

      expect(() => signInstallerPackage(
        { pkgPath, outPath, identitySha1: 'B'.repeat(40) },
        {
          retryDelaysSeconds: [1, 3],
          run: () => {
            signCalls += 1;
            throw new Error(`attempt-${signCalls}: ${CI_8560_STDERR}`);
          },
          sleep: (seconds: number) => sleeps.push(seconds),
          rm: (target: string) => removed.push(target),
        },
      )).toThrow(/attempt-3:/u);

      expect(signCalls).toBe(3);
      expect(sleeps).toEqual([1, 3]);
      expect(removed).toEqual([stagedOut, stagedOut, stagedOut, stagedOut]);
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it('fails immediately without retrying on permanent productsign errors, mixed permanent+TSA diagnostics, empty delays, or invalid attempts', () => {
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const permanentCases = [
        'productsign: error: Could not find appropriate signing identity for "A".',
        'productsign: error: User interaction is not allowed.',
        'productsign: error: errSecInternalComponent',
        'productsign: error: No such file or directory',
        `productsign: error: Could not find appropriate signing identity.\n${CI_8560_STDERR}`,
      ];

      for (const stderr of permanentCases) {
        const pkgPath = '/tmp/perm.pkg';
        const stagedOut = `${pkgPath}.signed.tmp.pkg`;
        let signCalls = 0;
        const sleeps: number[] = [];
        const removed: string[] = [];
        expect(() => signInstallerPackage(
          { pkgPath, identitySha1: 'C'.repeat(40) },
          {
            run: () => {
              signCalls += 1;
              throw Object.assign(new Error('productsign failed'), { stderr });
            },
            sleep: (seconds: number) => sleeps.push(seconds),
            rm: (target: string) => removed.push(target),
          },
        )).toThrow(/productsign failed/u);
        expect(signCalls, stderr).toBe(1);
        expect(sleeps, stderr).toEqual([]);
        expect(removed, stderr).toEqual([stagedOut, stagedOut]);
      }

      // Empty retryDelaysSeconds and attempts: 1 fail without sleeping
      for (const deps of [{ retryDelaysSeconds: [] as number[] }, { attempts: 1 }]) {
        let signCalls = 0;
        const sleeps: number[] = [];
        expect(() => signInstallerPackage(
          { pkgPath: '/tmp/once.pkg', identitySha1: 'D'.repeat(40) },
          {
            ...deps,
            run: () => {
              signCalls += 1;
              throw Object.assign(new Error('tsa'), { stderr: CI_8560_STDERR });
            },
            sleep: (seconds: number) => sleeps.push(seconds),
            rm: () => {},
          },
        )).toThrow(/tsa/u);
        expect(signCalls).toBe(1);
        expect(sleeps).toEqual([]);
      }

      // Invalid attempts fail fast instead of skipping signing or looping forever
      for (const badAttempts of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        const runSpy = vi.fn();
        expect(() => signInstallerPackage(
          { pkgPath: '/tmp/bad.pkg', identitySha1: 'E'.repeat(40) },
          { attempts: badAttempts, run: runSpy, rm: () => {} },
        )).toThrow(RangeError);
        expect(runSpy).not.toHaveBeenCalled();
      }
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it('never retries pkgutil verification failures (exit non-zero or missing developer signature) and cleans stagedOut', () => {
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const pkgPath = '/tmp/verify.pkg';
      const stagedOut = `${pkgPath}.signed.tmp.pkg`;

      // Case A: pkgutil throws even with TSA-like wording
      const callsA: string[] = [];
      const sleepsA: number[] = [];
      const removedA: string[] = [];
      expect(() => signInstallerPackage(
        { pkgPath, identitySha1: 'F'.repeat(40) },
        {
          run: (tool: string) => {
            callsA.push(tool);
            if (tool === MACOS_RELEASE_SIGNING_TOOLS.productsign) return '';
            throw Object.assign(new Error('pkgutil failed'), { stderr: CI_8560_STDERR });
          },
          sleep: (seconds: number) => sleepsA.push(seconds),
          rm: (target: string) => removedA.push(target),
        },
      )).toThrow(/pkgutil failed/u);
      expect(callsA).toEqual([MACOS_RELEASE_SIGNING_TOOLS.productsign, MACOS_RELEASE_SIGNING_TOOLS.pkgutil]);
      expect(sleepsA).toEqual([]);
      expect(removedA).toEqual([stagedOut, stagedOut]);

      // Case B: pkgutil succeeds without developer signature line
      const callsB: string[] = [];
      const removedB: string[] = [];
      expect(() => signInstallerPackage(
        { pkgPath, identitySha1: 'F'.repeat(40) },
        {
          run: (tool: string) => {
            callsB.push(tool);
            if (tool === MACOS_RELEASE_SIGNING_TOOLS.productsign) return '';
            return 'Status: unsigned package';
          },
          rm: (target: string) => removedB.push(target),
        },
      )).toThrow(/did not verify developer signature/u);
      expect(callsB).toEqual([MACOS_RELEASE_SIGNING_TOOLS.productsign, MACOS_RELEASE_SIGNING_TOOLS.pkgutil]);
      expect(removedB).toEqual([stagedOut, stagedOut]);
    } finally {
      stderrSpy.mockRestore();
    }
  });
});
