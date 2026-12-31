import { randomUUID } from 'node:crypto';
import { DAEMON_MSG } from '../../shared/daemon-events.js';
import {
  DAEMON_UPGRADE_BLOCK_REASON,
  DAEMON_UPGRADE_TARGET_LATEST,
} from '../../shared/daemon-upgrade.js';
import logger from '../util/logger.js';
import {
  type UpgradeBlockedOutbox,
  type UpgradeInstallFailedMessage,
} from './upgrade-blocked-outbox.js';

export const BUNDLED_UPGRADE_EXCEPTION_DETAIL_MAX_CHARS = 1024;
export const BUNDLED_UPGRADE_EXCEPTION_RETRY_REASON = 'bundled-exception';

/** Format an arbitrary thrown value into a non-empty, single-line, bounded detail string. */
export function formatBundledUpgradeErrorDetail(err: unknown): string {
  const errObj = err && typeof err === 'object'
    ? (err as { code?: unknown; stderr?: unknown; message?: unknown; name?: unknown })
    : null;
  const stderr = typeof errObj?.stderr === 'string'
    ? errObj.stderr.replace(/[\r\n\t\0-\x1f\x7f]+/gu, ' ').trim()
    : '';
  const rawMessage = err instanceof Error
    ? (err.message || err.name || 'unknown_error')
    : String(err ?? 'unknown_error');
  const shouldPreferStderr = Boolean(
    stderr
    && (rawMessage.startsWith('Command failed:') || rawMessage.length > BUNDLED_UPGRADE_EXCEPTION_DETAIL_MAX_CHARS),
  );
  const exitPrefix = (typeof errObj?.code === 'number' || typeof errObj?.code === 'string')
    ? `exit ${String(errObj.code)}: `
    : '';
  const raw = shouldPreferStderr ? `${exitPrefix}${stderr}` : rawMessage;
  const collapsed = raw.replace(/[\r\n\t\0-\x1f\x7f]+/gu, ' ').trim();
  if (!collapsed) return 'unknown_error';
  return collapsed.length > BUNDLED_UPGRADE_EXCEPTION_DETAIL_MAX_CHARS
    ? collapsed.slice(0, BUNDLED_UPGRADE_EXCEPTION_DETAIL_MAX_CHARS)
    : collapsed;
}

export interface ReportBundledUpgradeExceptionInput {
  err: unknown;
  fromVersion: string;
  targetVersion?: string;
  upgradeId?: string;
  outbox: UpgradeBlockedOutbox;
  send: (message: UpgradeInstallFailedMessage) => boolean;
  context?: 'bundled_upgrade' | 'dispatch';
  ts?: number;
  failureId?: string;
}

/**
 * Report an unexpected exception thrown during a bundled daemon-runtime upgrade
 * as `DAEMON_MSG.UPGRADE_BLOCKED` (`reason: install_failed`) with bounded detail.
 *
 * Persists via `UpgradeBlockedOutbox` first so offline/disconnected daemons replay
 * it on reconnect. If outbox persistence itself fails (for example read-only or
 * full disk), falls back directly to `send(message)` so the live server is still
 * notified and the error is never swallowed as an unhandled promise rejection.
 */
export async function reportBundledUpgradeException(
  input: ReportBundledUpgradeExceptionInput,
): Promise<UpgradeInstallFailedMessage> {
  const detail = formatBundledUpgradeErrorDetail(input.err);
  const failureId = input.failureId ?? randomUUID();
  const blockedMessage: UpgradeInstallFailedMessage = {
    type: DAEMON_MSG.UPGRADE_BLOCKED,
    reason: DAEMON_UPGRADE_BLOCK_REASON.INSTALL_FAILED,
    failureId,
    ...(input.upgradeId ? { upgradeId: input.upgradeId } : {}),
    fromVersion: input.fromVersion,
    targetVersion: input.targetVersion ?? DAEMON_UPGRADE_TARGET_LATEST,
    retryReason: BUNDLED_UPGRADE_EXCEPTION_RETRY_REASON,
    exitCode: 1,
    log: detail,
    detail,
    ts: input.ts ?? Date.now(),
  };

  logger.warn(
    {
      err: input.err,
      context: input.context ?? 'bundled_upgrade',
      failureId,
      upgradeId: input.upgradeId,
      targetVersion: blockedMessage.targetVersion,
      detail,
    },
    'daemon.upgrade: unexpected bundled upgrade exception; reporting install_failed',
  );

  try {
    await input.outbox.report(blockedMessage, input.send);
  } catch (outboxErr) {
    logger.warn(
      { err: outboxErr, failureId },
      'daemon.upgrade: failed to persist install_failed outbox record; attempting direct send fallback',
    );
    try {
      input.send(blockedMessage);
    } catch (sendErr) {
      logger.warn(
        { err: sendErr, failureId },
        'daemon.upgrade: direct install_failed fallback send failed',
      );
    }
  }
  return blockedMessage;
}
