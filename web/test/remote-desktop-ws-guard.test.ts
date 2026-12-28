import { describe, expect, it } from 'vitest';
import {
  doesWsMatchAccountScope,
  doesWsMatchRemoteDesktopHost,
} from '../src/ws-target-guard.js';

describe('doesWsMatchRemoteDesktopHost / doesWsMatchAccountScope (RD-P1-6)', () => {
  const makeWs = (opts: {
    serverId: string;
    relayOrigin?: string | null;
    accountUserId?: string | null;
    explicitAccountUserId?: string | null | undefined;
  }) => ({
    targetsServer: (id: string) => id === opts.serverId,
    getExternalRelayOrigin: () => opts.relayOrigin ?? null,
    getAccountUserId: () => opts.accountUserId ?? null,
    ...(opts.explicitAccountUserId !== undefined
      ? { getExplicitAccountUserId: () => opts.explicitAccountUserId }
      : {}),
  });

  it('rejects external relay ws for primary-relay remote desktop host with matching serverId', () => {
    const relayWs = makeWs({
      serverId: 'srv-1',
      relayOrigin: 'https://relay.example.com',
      accountUserId: null,
    });
    expect(doesWsMatchRemoteDesktopHost(relayWs, 'srv-1', null, null)).toBe(false);
    expect(doesWsMatchRemoteDesktopHost(relayWs, 'srv-1', undefined, null)).toBe(false);
  });

  it('accepts primary relay ws matching serverId and account scope', () => {
    const primaryWs = makeWs({ serverId: 'srv-1', relayOrigin: null, accountUserId: null });
    expect(doesWsMatchRemoteDesktopHost(primaryWs, 'srv-1', null, null)).toBe(true);
    expect(doesWsMatchRemoteDesktopHost(primaryWs, 'srv-1', undefined, null)).toBe(true);
    expect(doesWsMatchRemoteDesktopHost(primaryWs, 'srv-2', null, null)).toBe(false);
  });

  it('rejects cross-account ws reuse on same serverId', () => {
    const primaryWs = makeWs({ serverId: 'srv-1', accountUserId: null });
    const compAWs = makeWs({ serverId: 'srv-1', accountUserId: 'usr-a', explicitAccountUserId: 'usr-a' });
    const compBWs = makeWs({ serverId: 'srv-1', accountUserId: 'usr-b', explicitAccountUserId: 'usr-b' });

    expect(doesWsMatchRemoteDesktopHost(primaryWs, 'srv-1', 'usr-a', null)).toBe(false);
    expect(doesWsMatchRemoteDesktopHost(compAWs, 'srv-1', null, null)).toBe(false);
    expect(doesWsMatchRemoteDesktopHost(compAWs, 'srv-1', 'usr-b', null)).toBe(false);
    expect(doesWsMatchRemoteDesktopHost(compAWs, 'srv-1', 'usr-a', null)).toBe(true);
    expect(doesWsMatchAccountScope(compBWs, 'usr-b')).toBe(true);
  });

  it('treats blank accountUserId as primary and stays compatible with minimal test mocks', () => {
    const primaryWs = makeWs({ serverId: 'srv-1', accountUserId: null });
    expect(doesWsMatchAccountScope(primaryWs, '   ')).toBe(true);
    expect(doesWsMatchRemoteDesktopHost({ targetsServer: (id) => id === 'srv-1' }, 'srv-1', 'usr-a', null)).toBe(true);
    expect(doesWsMatchRemoteDesktopHost(null, 'srv-1', null, null)).toBe(false);
  });
});
