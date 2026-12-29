import {
  MACHINE_DIRECT_FILE_TRANSFER_ERROR,
  MACHINE_DIRECT_FILE_TRANSFER_LIMITS,
  MACHINE_DIRECT_FILE_TRANSFER_MSG,
  refreshMachineDirectUploadAuthority,
  validateMachineDirectUploadRequest,
} from '../../shared/machine-direct-file-transfer.js';
import logger from '../util/logger.js';
import type { FileTransferSender } from './file-transfer-handler.js';
import { receiveMachineDirectUpload as defaultReceiveMachineDirectUpload } from './machine-direct-transfer.js';

const activeMachineDirectTransfers = new Set<string>();

export interface HandleMachineDirectUploadCommandDeps {
  receiveMachineDirectUpload?: typeof defaultReceiveMachineDirectUpload;
}

/**
 * Receive a server-authorized Tier 1 LAN direct upload on a FULL daemon,
 * matching the controlled-node concurrency guard and hop-local authority refresh.
 */
export async function handleMachineDirectUploadCommand(
  cmd: Record<string, unknown>,
  serverLink: FileTransferSender,
  deps: HandleMachineDirectUploadCommandDeps = {},
): Promise<void> {
  const parsed = validateMachineDirectUploadRequest(cmd);
  if (!parsed.ok) {
    const requestId = typeof cmd.requestId === 'string' ? cmd.requestId : undefined;
    if (requestId) {
      serverLink.send({
        type: MACHINE_DIRECT_FILE_TRANSFER_MSG.ERROR,
        requestId,
        error: MACHINE_DIRECT_FILE_TRANSFER_ERROR.SOURCE_INVALID,
      });
    }
    return;
  }

  const { requestId } = parsed.value;
  if (
    activeMachineDirectTransfers.size >= MACHINE_DIRECT_FILE_TRANSFER_LIMITS.MAX_CONCURRENT_RECEIVERS
    || activeMachineDirectTransfers.has(requestId)
  ) {
    serverLink.send({
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.ERROR,
      requestId,
      error: MACHINE_DIRECT_FILE_TRANSFER_ERROR.TRANSFER_FAILED,
    });
    return;
  }

  activeMachineDirectTransfers.add(requestId);
  try {
    const receiveFn = deps.receiveMachineDirectUpload ?? defaultReceiveMachineDirectUpload;
    // Re-mint the short deadline from this daemon's local clock so clock skew
    // between source/server/target never turns a fresh transfer into EXPIRED.
    const response = await receiveFn(refreshMachineDirectUploadAuthority(parsed.value));
    serverLink.send(response);
  } catch (err) {
    logger.warn({ err, requestId }, 'Machine direct upload handler failed on FULL daemon');
    serverLink.send({
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.ERROR,
      requestId,
      error: MACHINE_DIRECT_FILE_TRANSFER_ERROR.TRANSFER_FAILED,
    });
  } finally {
    activeMachineDirectTransfers.delete(requestId);
  }
}

export function __resetActiveMachineDirectTransfersForTests(): void {
  activeMachineDirectTransfers.clear();
}
