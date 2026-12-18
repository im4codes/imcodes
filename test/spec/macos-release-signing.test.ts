import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import {
  assertSigningMaterialRemoved,
  buildNotarizationRecord,
  buildSecurityFindIdentityArgs,
  buildUnstapledNotarizationRecord,
  importSigningIdentity,
  isTransientCodesignTimestampFailure,
  MACOS_CODESIGN_TIMESTAMP_RETRY_DELAYS_SECONDS,
  macosArtifactCanBeSubmittedDirectly,
  macosArtifactSupportsStapling,
  notarizeExecutableAsync,
  parseKeychainSearchList,
  parseNotarizationSubmission,
  removeSigningMaterial,
  resolveCleanupExtraPaths,
  runCodesignWithTimestampRetry,
  selectDeveloperIdSigningIdentity,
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
          rm: async (path: string) => {
            removedRetry.push(path);
          },
        },
      );
      expect(submitCalls).toBe(2);
      expect(accepted.submissionId).toBe('sub-async-2');
      expect(removedRetry).toEqual([`${binaryPath}.notarize.zip`]);

      let failCalls = 0;
      const removedFail: string[] = [];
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
            runAsync: async (tool: string) => {
              if (tool.endsWith('ditto')) return '';
              failCalls += 1;
              return JSON.stringify({ id: 'sub-bad', status: 'Invalid' });
            },
            rm: async (path: string) => {
              removedFail.push(path);
            },
          },
        ),
      ).rejects.toThrow(/notarization was not accepted/u);
      expect(failCalls).toBe(1);
      expect(removedFail).toEqual([`${binaryPath}.notarize.zip`]);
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
});
