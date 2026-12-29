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
});
