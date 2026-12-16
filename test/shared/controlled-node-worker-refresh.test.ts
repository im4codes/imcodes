import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DAEMON_MSG } from '../../shared/daemon-events.js';
import {
  CONTROLLED_NODE_WORKER_REFRESH_CAPABILITY,
  CONTROLLED_NODE_WORKER_REFRESH_PHASE,
  CONTROLLED_NODE_WORKER_TELEMETRY_FIELDS,
  parseControlledNodeWorkerSha256,
  parseControlledNodeWorkerVersion,
  supportsControlledNodeWorkerRefresh,
  validateControlledNodeWorkerRefreshStatusMessage,
} from '../../shared/controlled-node-worker-refresh.js';
import { REMOTE_DESKTOP_CAPABILITY, REMOTE_DESKTOP_SESSION_CAPABILITY } from '../../shared/remote-desktop.js';

describe('controlled worker refresh status wire contract', () => {
  it('accepts bounded success metadata for UI projection', () => {
    const result = validateControlledNodeWorkerRefreshStatusMessage({
      type: DAEMON_MSG.CONTROLLED_NODE_WORKER_REFRESH_STATUS,
      attemptId: 'attempt-1234',
      phase: CONTROLLED_NODE_WORKER_REFRESH_PHASE.SUCCEEDED,
      installedVersion: '2026.10.1-dev.2',
      targetVersion: '2026.10.1-dev.2',
      artifactSha256: 'a'.repeat(64),
      recordedAt: 123,
    });
    expect(result.ok).toBe(true);
  });

  it('rejects unknown fields and invalid hashes instead of exposing untrusted state', () => {
    expect(validateControlledNodeWorkerRefreshStatusMessage({
      type: DAEMON_MSG.CONTROLLED_NODE_WORKER_REFRESH_STATUS,
      attemptId: 'attempt-1234',
      phase: CONTROLLED_NODE_WORKER_REFRESH_PHASE.FAILED,
      artifactSha256: 'not-a-hash',
      recordedAt: 123,
      secret: 'must-not-pass',
    }).ok).toBe(false);
  });

  it('validates worker telemetry fields and stays in parity with imcodes-edge constants', () => {
    expect(parseControlledNodeWorkerVersion(' 2026.12.1-dev.2 ')).toBe('2026.12.1-dev.2');
    expect(parseControlledNodeWorkerVersion('latest')).toBeNull();
    expect(parseControlledNodeWorkerVersion(123)).toBeNull();

    expect(parseControlledNodeWorkerSha256(` ${'A'.repeat(64)} `)).toBe('a'.repeat(64));
    expect(parseControlledNodeWorkerSha256('xyz')).toBeNull();
    expect(parseControlledNodeWorkerSha256(null)).toBeNull();

    const rustMod = readFileSync(
      join(process.cwd(), 'crates/imcodes-edge/src/remote_desktop/mod.rs'),
      'utf8',
    );
    expect(rustMod).toContain(`"${CONTROLLED_NODE_WORKER_TELEMETRY_FIELDS.VERSION}"`);
    expect(rustMod).toContain(`"${CONTROLLED_NODE_WORKER_TELEMETRY_FIELDS.SHA256}"`);
  });

  it('supportsControlledNodeWorkerRefresh accepts both Windows and cross-platform session capabilities', () => {
    expect(supportsControlledNodeWorkerRefresh([REMOTE_DESKTOP_CAPABILITY, CONTROLLED_NODE_WORKER_REFRESH_CAPABILITY])).toBe(true);
    expect(supportsControlledNodeWorkerRefresh([REMOTE_DESKTOP_SESSION_CAPABILITY, CONTROLLED_NODE_WORKER_REFRESH_CAPABILITY])).toBe(true);
    expect(supportsControlledNodeWorkerRefresh([REMOTE_DESKTOP_CAPABILITY])).toBe(false);
    expect(supportsControlledNodeWorkerRefresh([REMOTE_DESKTOP_SESSION_CAPABILITY])).toBe(false);
    expect(supportsControlledNodeWorkerRefresh([CONTROLLED_NODE_WORKER_REFRESH_CAPABILITY])).toBe(false);
    expect(supportsControlledNodeWorkerRefresh([])).toBe(false);
    expect(supportsControlledNodeWorkerRefresh(undefined)).toBe(false);
  });
});
