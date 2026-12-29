import { describe, expect, it, vi } from 'vitest';

const sdkState = {
  initializeImpl: null as null | ((signal?: AbortSignal) => Promise<Record<string, unknown>>),
  spawnCalls: 0,
  lastSignal: undefined as AbortSignal | undefined,
};

vi.mock('@muse-code/sdk', () => ({
  MuseClient: class {
    durability = 'ephemeral';
    connection: unknown;
    constructor(connection: unknown) {
      this.connection = connection;
    }
    async close() {}
  },
  readSessionDurability: () => 'ephemeral',
  spawnMspConnection: (opts: { signal?: AbortSignal }) => {
    sdkState.spawnCalls += 1;
    sdkState.lastSignal = opts.signal;
    return {
      initialize: () => {
        if (!sdkState.initializeImpl) {
          throw new Error('initializeImpl not configured');
        }
        return sdkState.initializeImpl(opts.signal);
      },
    };
  },
}));

import { MuseCodeSdkProvider } from '../../src/agent/providers/muse-code-sdk.js';

describe('MuseCodeSdkProvider auth refresh vs disconnect race', () => {
  it('closes a late handshake.initialize() candidate and keeps a newer connection intact', async () => {
    sdkState.spawnCalls = 0;
    sdkState.lastSignal = undefined;

    const lateClose = vi.fn(async () => {});
    const newClose = vi.fn(async () => {});
    let resolveLateInit!: (val: Record<string, unknown>) => void;
    let initCount = 0;
    sdkState.initializeImpl = () => {
      initCount += 1;
      if (initCount === 1) {
        return new Promise<Record<string, unknown>>((res) => { resolveLateInit = res; });
      }
      return Promise.resolve({
        connection: { request: vi.fn(async () => ({ usage: null })) },
        initializeResult: { grantedCapabilities: [], serverInfo: { name: 'new' } },
        close: newClose,
      });
    };

    const muse = new MuseCodeSdkProvider();
    const internals = muse as unknown as {
      config: Record<string, unknown> | null;
      client: Record<string, unknown> | null;
      spawned: Record<string, unknown> | null;
      pendingAuthRefresh: boolean;
    };

    const connect1 = muse.connect({ cliPath: process.execPath });
    await vi.waitFor(() => expect(sdkState.spawnCalls).toBe(1));
    const firstSignal = sdkState.lastSignal;

    await muse.disconnect();
    expect(firstSignal?.aborted).toBe(true);

    // Install a brand-new connection while the first initialize() is still in flight.
    await muse.connect({ cliPath: process.execPath });
    expect(sdkState.spawnCalls).toBe(2);
    const newClient = internals.client;
    const newSpawned = internals.spawned;
    expect(newClient).not.toBeNull();

    // Now the stale first initialize() finally resolves.
    resolveLateInit({
      connection: { request: vi.fn(async () => ({ usage: null })) },
      initializeResult: { grantedCapabilities: [], serverInfo: { name: 'stale' } },
      close: lateClose,
    });
    await connect1;

    expect(lateClose).toHaveBeenCalledTimes(1);
    expect(newClose).not.toHaveBeenCalled();
    expect(internals.client).toBe(newClient);
    expect(internals.spawned).toBe(newSpawned);
    expect(internals.pendingAuthRefresh).toBe(false);
  });

  it('never spawns a new MSP client when disconnect() runs while refreshAuthAfterLogin() waits on prevClient.close()', async () => {
    sdkState.spawnCalls = 0;
    let resolveClose!: () => void;
    const muse = new MuseCodeSdkProvider();
    const internals = muse as unknown as {
      config: Record<string, unknown> | null;
      client: Record<string, unknown> | null;
      pendingAuthRefresh: boolean;
    };
    internals.config = { cliPath: process.execPath };
    internals.client = { close: () => new Promise<void>((res) => { resolveClose = res; }) };

    const refreshP = muse.refreshAuthAfterLogin();
    await muse.disconnect();
    resolveClose();
    await refreshP;

    expect(sdkState.spawnCalls).toBe(0);
    expect(internals.client).toBeNull();
    expect(internals.config).toBeNull();
    expect(internals.pendingAuthRefresh).toBe(false);
  });

  it('defers refresh during createSession approval wait and routes retry to the new client preserving history ID', async () => {
    const oldSend = vi.fn(async () => ({ turnId: 'old-turn' }));
    const newSend = vi.fn(async () => ({ turnId: 'new-turn' }));
    const oldClose = vi.fn(async () => {});
    let resolveApproval!: () => void;
    const oldResume = vi.fn(async () => ({
      sessionId: 'history-1',
      onApproval: vi.fn(),
      sendUserTurn: oldSend,
    }));
    const newResume = vi.fn(async () => ({
      sessionId: 'history-1',
      onApproval: vi.fn(),
      sendUserTurn: newSend,
    }));

    const muse = new MuseCodeSdkProvider();
    const internals = muse as unknown as {
      config: Record<string, unknown> | null;
      client: Record<string, unknown> | null;
      spawned: Record<string, unknown> | null;
      pendingAuthRefresh: boolean;
      connectWithGeneration: (cfg: Record<string, unknown>, gen: number) => Promise<void>;
    };
    internals.config = { cliPath: process.execPath, approvalMode: 'onRequest' };
    internals.client = { close: oldClose, resumeSession: oldResume };
    internals.spawned = {
      connection: {
        command: (method: string) => {
          if (method === 'session/setApprovalMode') {
            return new Promise<void>((res) => { resolveApproval = res; });
          }
          return Promise.resolve();
        },
      },
    };

    const createP = muse.createSession({ sessionKey: 'route', cwd: process.cwd(), resumeId: 'history-1' });
    await vi.waitFor(() => expect(oldResume).toHaveBeenCalledTimes(1));

    // Refresh while createSession is awaiting session/setApprovalMode MUST defer (no close yet).
    const refreshP = muse.refreshAuthAfterLogin();
    await refreshP;
    expect(internals.pendingAuthRefresh).toBe(true);
    expect(oldClose).not.toHaveBeenCalled();

    resolveApproval();
    await createP;

    vi.spyOn(internals, 'connectWithGeneration').mockImplementationOnce(async () => {
      internals.client = { close: vi.fn(async () => {}), resumeSession: newResume };
      internals.spawned = { connection: { command: async () => {} } };
    });

    await muse.send('route', 'retry');
    expect(oldClose).toHaveBeenCalledTimes(1);
    expect(newResume).toHaveBeenCalledWith({ sessionId: 'history-1' });
    expect(oldSend).toHaveBeenCalledTimes(0);
    expect(newSend).toHaveBeenCalledTimes(1);
  });

  it('rejects a stale startSession handle when the client swaps mid-createSession without attaching onApproval or storing the route', async () => {
    const staleOnApproval = vi.fn();
    let resolveStart!: (s: Record<string, unknown>) => void;
    const oldClient = {
      startSession: () => new Promise<Record<string, unknown>>((res) => { resolveStart = res; }),
      close: vi.fn(async () => {}),
    };
    const newClient = {
      startSession: vi.fn(),
      close: vi.fn(async () => {}),
    };

    const muse = new MuseCodeSdkProvider();
    const internals = muse as unknown as {
      config: Record<string, unknown> | null;
      client: Record<string, unknown> | null;
      sessions: Map<string, unknown>;
      connectionGeneration: number;
    };
    internals.config = { cliPath: process.execPath };
    internals.client = oldClient;

    const createP = muse.createSession({ sessionKey: 'new-route', cwd: process.cwd() });
    // Simulate a client swap happening while startSession is in flight.
    internals.connectionGeneration += 1;
    internals.client = newClient;
    resolveStart({ sessionId: 'stale-sid', onApproval: staleOnApproval, sendUserTurn: vi.fn() });

    await expect(createP).rejects.toMatchObject({ code: 'CONNECTION_LOST' });
    expect(staleOnApproval).not.toHaveBeenCalled();
    expect(internals.sessions.has('new-route')).toBe(false);
  });
});
