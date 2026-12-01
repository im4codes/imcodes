import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AGY_BANKED_RESETS_DAEMON_MSG, AGY_BANKED_RESETS_MSG } from '../../shared/agy-banked-resets.js';

const agyResetsMock = vi.hoisted(() => ({
  setAgyBankedResetsOptIn: vi.fn(),
  listAgyBankedResets: vi.fn(),
  claimAgyBankedReset: vi.fn(),
}));

vi.mock('../../src/store/session-store.js', () => ({
  getSession: vi.fn(() => null),
  setSession: vi.fn(),
  removeSession: vi.fn(),
  getAllSessions: vi.fn(() => []),
  saveSessions: vi.fn(),
}));

vi.mock('../../src/agent/agy-banked-resets.js', () => agyResetsMock);

describe('handleWebCommand AGY banked resets roundtrip', () => {
  let handleWebCommand: (msg: unknown, serverLink: never) => void;

  beforeAll(async () => {
    ({ handleWebCommand } = await import('../../src/daemon/command-handler.js'));
  }, 30_000);

  beforeEach(() => {
    agyResetsMock.setAgyBankedResetsOptIn.mockReset();
    agyResetsMock.listAgyBankedResets.mockReset();
    agyResetsMock.claimAgyBankedReset.mockReset();
  });

  it('handles server-translated daemon SET_OPT_IN, LIST, and CONSUME commands and replies over serverLink', async () => {
    const send = vi.fn();
    const serverLink = { send } as never;

    handleWebCommand({ type: AGY_BANKED_RESETS_DAEMON_MSG.SET_OPT_IN, enabled: true }, serverLink);
    expect(agyResetsMock.setAgyBankedResetsOptIn).toHaveBeenCalledWith(true);

    agyResetsMock.listAgyBankedResets.mockResolvedValue({
      ok: true,
      list: {
        optedIn: true,
        authRequired: false,
        availableCount: 2,
        resets: [{ resetId: 'rst_1', displayLabel: 'Reset Card', claimable: true, remainingCount: 2, bucketIds: ['gemini-weekly'] }],
      },
    });
    handleWebCommand({ type: AGY_BANKED_RESETS_DAEMON_MSG.LIST, requestId: 'req-list-1' }, serverLink);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send).toHaveBeenCalledWith({
      type: AGY_BANKED_RESETS_MSG.LIST_RESPONSE,
      requestId: 'req-list-1',
      ok: true,
      optedIn: true,
      authRequired: false,
      availableCount: 2,
      resets: [{ resetId: 'rst_1', displayLabel: 'Reset Card', claimable: true, remainingCount: 2, bucketIds: ['gemini-weekly'] }],
    });

    agyResetsMock.claimAgyBankedReset.mockResolvedValue({ ok: true, outcome: 'reset' });
    handleWebCommand({
      type: AGY_BANKED_RESETS_DAEMON_MSG.CONSUME,
      requestId: 'req-claim-1',
      creditId: 'rst_1',
      idempotencyKey: 'idem-1',
    }, serverLink);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(agyResetsMock.claimAgyBankedReset).toHaveBeenCalledWith({ creditId: 'rst_1', idempotencyKey: 'idem-1' });
    expect(send).toHaveBeenLastCalledWith({
      type: AGY_BANKED_RESETS_MSG.CONSUME_RESPONSE,
      requestId: 'req-claim-1',
      ok: true,
      outcome: 'reset',
    });
  });

  it('ignores raw browser agy.banked_resets.* frames passed through by an older server without triggering credential reads or claims', async () => {
    const send = vi.fn();
    const serverLink = { send } as never;

    handleWebCommand({ type: AGY_BANKED_RESETS_MSG.SET_OPT_IN, enabled: true }, serverLink);
    handleWebCommand({ type: AGY_BANKED_RESETS_MSG.LIST, requestId: 'old-srv-list' }, serverLink);
    handleWebCommand({
      type: AGY_BANKED_RESETS_MSG.CONSUME,
      requestId: 'old-srv-claim',
      creditId: 'rst_1',
      idempotencyKey: 'idem-old-srv',
    }, serverLink);

    await new Promise((r) => setTimeout(r, 20));
    expect(agyResetsMock.setAgyBankedResetsOptIn).not.toHaveBeenCalled();
    expect(agyResetsMock.listAgyBankedResets).not.toHaveBeenCalled();
    expect(agyResetsMock.claimAgyBankedReset).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('drops in-flight AGY list/consume responses if ServerLink connectionGeneration advances across a reconnect', async () => {
    let linkGen = 1;
    const send = vi.fn();
    const sendIfSameConnection = vi.fn((expectedGen: number, payload: unknown) => {
      if (expectedGen !== linkGen) return false;
      send(payload);
      return true;
    });
    const serverLink = {
      getConnectionGeneration: () => linkGen,
      sendIfSameConnection,
      send,
    } as never;

    let resolveList!: (val: unknown) => void;
    let resolveClaim!: (val: unknown) => void;
    agyResetsMock.listAgyBankedResets.mockReturnValueOnce(new Promise((r) => { resolveList = r; }));
    agyResetsMock.claimAgyBankedReset.mockReturnValueOnce(new Promise((r) => { resolveClaim = r; }));

    handleWebCommand({ type: AGY_BANKED_RESETS_DAEMON_MSG.LIST, requestId: 'inflight-list-reconnect' }, serverLink);
    handleWebCommand({
      type: AGY_BANKED_RESETS_DAEMON_MSG.CONSUME,
      requestId: 'inflight-claim-reconnect',
      creditId: 'rst_1',
      idempotencyKey: 'idem-rec-1',
    }, serverLink);

    // Reconnect bumps connectionGeneration (e.g. daemon reconnected to an older server).
    linkGen = 2;
    resolveList({ ok: true, list: { optedIn: true, availableCount: 1, resets: [] } });
    resolveClaim({ ok: true, outcome: 'reset' });
    await vi.waitFor(() => expect(sendIfSameConnection).toHaveBeenCalledTimes(2));
    expect(send).not.toHaveBeenCalled();

    // Same-generation request on the active connection still delivers normally.
    agyResetsMock.listAgyBankedResets.mockResolvedValueOnce({
      ok: true,
      list: { optedIn: true, availableCount: 0, resets: [] },
    });
    handleWebCommand({ type: AGY_BANKED_RESETS_DAEMON_MSG.LIST, requestId: 'same-gen-list' }, serverLink);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      type: AGY_BANKED_RESETS_MSG.LIST_RESPONSE,
      requestId: 'same-gen-list',
      ok: true,
    }));
  });
});
