import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MACHINE_DIRECT_FILE_TRANSFER_CAPABILITY,
  MACHINE_DIRECT_FILE_TRANSFER_ERROR,
  MACHINE_DIRECT_FILE_TRANSFER_LIMITS,
  MACHINE_DIRECT_FILE_TRANSFER_MSG,
} from '../../shared/machine-direct-file-transfer.js';
import {
  __resetActiveMachineDirectTransfersForTests,
  handleMachineDirectUploadCommand,
} from '../../src/daemon/machine-direct-command-handler.js';
import { isDaemonCapabilityAdvertised } from '../../src/daemon/server-link.js';

function makeValidRequest(requestId: string, expiresAt = Date.now() - 60_000) {
  return {
    type: MACHINE_DIRECT_FILE_TRANSFER_MSG.REQUEST,
    requestId,
    clientUploadId: 'c'.repeat(32),
    capability: 'A'.repeat(43),
    candidates: [{ host: '192.168.2.145', port: 45123 }],
    originalName: 'report.pdf',
    size: 128,
    expiresAt,
  };
}

describe('machine-direct-command-handler (FULL daemon)', () => {
  afterEach(() => {
    __resetActiveMachineDirectTransfersForTests();
    vi.restoreAllMocks();
  });

  it('advertises MACHINE_DIRECT_FILE_TRANSFER_CAPABILITY in DAEMON_STATIC_CAPABILITIES', () => {
    expect(isDaemonCapabilityAdvertised(MACHINE_DIRECT_FILE_TRANSFER_CAPABILITY)).toBe(true);
  });

  it('refreshes authority deadline from local clock and sends DONE response', async () => {
    const sent: unknown[] = [];
    const req = makeValidRequest('r'.repeat(32), Date.now() - 86_400_000);
    const before = Date.now();
    const receiveMock = vi.fn(async (forwarded) => ({
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.DONE as const,
      requestId: forwarded.requestId,
      attachment: {
        id: 'a'.repeat(32),
        source: 'upload' as const,
        serverId: 'srv-1',
        daemonPath: '/uploads/report.pdf',
        originalName: 'report.pdf',
        size: 128,
        createdAt: new Date().toISOString(),
        downloadable: true,
      },
    }));

    await handleMachineDirectUploadCommand(req, { send: (m) => sent.push(m) }, { receiveMachineDirectUpload: receiveMock });

    expect(receiveMock).toHaveBeenCalledOnce();
    const forwarded = receiveMock.mock.calls[0]![0]!;
    expect(forwarded.expiresAt).toBeGreaterThanOrEqual(before + MACHINE_DIRECT_FILE_TRANSFER_LIMITS.AUTHORITY_TTL_MS);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: MACHINE_DIRECT_FILE_TRANSFER_MSG.DONE, requestId: req.requestId });
  });

  it('enforces MAX_CONCURRENT_RECEIVERS and rejects duplicate requestId while releasing slot on throw', async () => {
    const sent: unknown[] = [];
    const resolvers: Array<() => void> = [];
    const receiveMock = vi.fn(async (forwarded) => {
      await new Promise<void>((r) => { resolvers.push(r); });
      throw new Error(`boom-${forwarded.requestId}`);
    });

    const p1 = handleMachineDirectUploadCommand(makeValidRequest('1'.repeat(32)), { send: (m) => sent.push(m) }, { receiveMachineDirectUpload: receiveMock });
    const p2 = handleMachineDirectUploadCommand(makeValidRequest('2'.repeat(32)), { send: (m) => sent.push(m) }, { receiveMachineDirectUpload: receiveMock });
    await handleMachineDirectUploadCommand(makeValidRequest('3'.repeat(32)), { send: (m) => sent.push(m) }, { receiveMachineDirectUpload: receiveMock });
    await handleMachineDirectUploadCommand(makeValidRequest('1'.repeat(32)), { send: (m) => sent.push(m) }, { receiveMachineDirectUpload: receiveMock });

    expect(receiveMock).toHaveBeenCalledTimes(MACHINE_DIRECT_FILE_TRANSFER_LIMITS.MAX_CONCURRENT_RECEIVERS);
    expect(sent).toHaveLength(2);
    expect(sent).toEqual([
      { type: MACHINE_DIRECT_FILE_TRANSFER_MSG.ERROR, requestId: '3'.repeat(32), error: MACHINE_DIRECT_FILE_TRANSFER_ERROR.TRANSFER_FAILED },
      { type: MACHINE_DIRECT_FILE_TRANSFER_MSG.ERROR, requestId: '1'.repeat(32), error: MACHINE_DIRECT_FILE_TRANSFER_ERROR.TRANSFER_FAILED },
    ]);

    for (const r of resolvers) r();
    await Promise.all([p1, p2]);
    expect(sent).toHaveLength(4);

    // Slot is released after throw -> subsequent request succeeds.
    const okMock = vi.fn(async (forwarded) => ({
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.DONE as const,
      requestId: forwarded.requestId,
      attachment: {
        id: 'b'.repeat(32),
        source: 'upload' as const,
        serverId: 'srv-1',
        daemonPath: '/uploads/ok.pdf',
        originalName: 'report.pdf',
        size: 128,
        createdAt: new Date().toISOString(),
        downloadable: true,
      },
    }));
    await handleMachineDirectUploadCommand(makeValidRequest('4'.repeat(32)), { send: (m) => sent.push(m) }, { receiveMachineDirectUpload: okMock });
    expect(okMock).toHaveBeenCalledOnce();
    expect(sent[4]).toMatchObject({ type: MACHINE_DIRECT_FILE_TRANSFER_MSG.DONE, requestId: '4'.repeat(32) });
  });

  it('rejects invalid payload with SOURCE_INVALID when requestId is present', async () => {
    const sent: unknown[] = [];
    await handleMachineDirectUploadCommand({ requestId: 'bad-id', candidates: [{ host: '8.8.8.8', port: 53 }] }, { send: (m) => sent.push(m) });
    expect(sent).toEqual([
      { type: MACHINE_DIRECT_FILE_TRANSFER_MSG.ERROR, requestId: 'bad-id', error: MACHINE_DIRECT_FILE_TRANSFER_ERROR.SOURCE_INVALID },
    ]);
  });
});
