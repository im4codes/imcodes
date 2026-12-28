import { createHash, createHmac } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createTurnIceServerAuthority,
  createTurnIceServers,
  readTurnServiceConfig,
  resolveTurnIceServerAuthority,
} from '../src/ws/turn-credentials.js';
import { __setLoadedEnterpriseServerPluginForTests } from '../src/enterprise-host.js';
import type { Database } from '../src/db/client.js';
import type { EnterpriseIceServerAuthorityContext, EnterpriseServerPlugin } from '../src/enterprise-contract.js';
import { TURN_SERVICE_DEFAULTS } from '../../shared/turn-service.js';

const env = {
  TURN_ENABLED: 'true',
  TURN_HOST: 'im.example.com',
  TURN_PORT: '3479',
  TURN_EXTERNAL_IP: '203.0.113.10',
  TURN_SHARED_SECRET: 'a'.repeat(64),
  TURN_CREDENTIAL_TTL_SECONDS: '3600',
  TURN_RELAY_MIN_PORT: '49160',
  TURN_RELAY_MAX_PORT: '49200',
};

describe('temporary TURN credentials', () => {
  it('mints coturn REST credentials bound to user and expiry without exposing the shared secret', () => {
    const nowMs = 1_780_000_000_000;
    const servers = createTurnIceServers('user-a', { env, nowMs });
    expect(servers).toHaveLength(3);
    const turn = servers[1];
    expect(typeof turn).toBe('object');
    if (typeof turn === 'string') throw new Error('expected structured TURN entry');
    const subject = createHash('sha256').update('user-a').digest('hex').slice(0, 24);
    const username = `${Math.floor(nowMs / 1000) + 3600}:${subject}`;
    const credential = createHmac('sha1', env.TURN_SHARED_SECRET).update(username).digest('base64');
    expect(turn).toEqual({
      urls: ['turn:im.example.com:3479?transport=udp'],
      username,
      credential,
    });
    expect(JSON.stringify(servers)).not.toContain(env.TURN_SHARED_SECRET);
    expect(createTurnIceServers('user-b', { env, nowMs })[1]).not.toEqual(turn);
    expect(createTurnIceServerAuthority('user-a', { env, nowMs })).toMatchObject({
      credentialExpiresAt: nowMs + 3_600_000,
      iceServers: servers,
    });
  });

  it('defaults temporary credentials beyond the sliding two-hour route window', () => {
    const nowMs = 1_780_000_000_000;
    const authority = createTurnIceServerAuthority('user-a', {
      env: { ...env, TURN_CREDENTIAL_TTL_SECONDS: undefined },
      nowMs,
    });
    expect(authority.credentialExpiresAt).toBe(nowMs + 24 * 60 * 60 * 1000);
  });

  it('hands out a relay bitrate cap only when the operator set a valid one', () => {
    const nowMs = Date.UTC(2026, 0, 1);
    // Default: no limit at all.
    expect(readTurnServiceConfig(env)?.bitrateCapBps).toBeUndefined();
    expect(createTurnIceServerAuthority('user-a', { env, nowMs })).not.toHaveProperty('relayBitrateCapBps');
    const capped = { ...env, TURN_BITRATE_CAP_BPS: '500000' };
    expect(readTurnServiceConfig(capped)).toMatchObject({ bitrateCapBps: 500_000 });
    expect(createTurnIceServerAuthority('user-a', { env: capped, nowMs }))
      .toMatchObject({ relayBitrateCapBps: 500_000 });
    for (const validCap of ['350000', '15000000', '30000000', '80000000']) {
      expect(readTurnServiceConfig({ ...env, TURN_BITRATE_CAP_BPS: validCap }))
        .toMatchObject({ bitrateCapBps: Number(validCap) });
    }
    // A malformed or out-of-range cap is ignored rather than breaking TURN for everyone.
    for (const bad of ['0', '349999', '80000001', '99000000', 'fast', '1.5e6x']) {
      const config = readTurnServiceConfig({ ...env, TURN_BITRATE_CAP_BPS: bad });
      expect(config).toBeDefined();
      expect(config?.bitrateCapBps).toBeUndefined();
    }
  });

  it('fails closed to STUN for incomplete or out-of-bounds configuration', () => {
    expect(readTurnServiceConfig({ ...env, TURN_SHARED_SECRET: 'short' })).toBeUndefined();
    expect(readTurnServiceConfig({ ...env, TURN_EXTERNAL_IP: '' })).toBeUndefined();
    expect(readTurnServiceConfig({ ...env, TURN_PORT: '70000' })).toBeUndefined();
    expect(readTurnServiceConfig({ ...env, TURN_CREDENTIAL_TTL_SECONDS: '60' })).toBeUndefined();
    expect(readTurnServiceConfig({ ...env, TURN_RELAY_MIN_PORT: '50000', TURN_RELAY_MAX_PORT: '49000' })).toBeUndefined();
    expect(readTurnServiceConfig({ ...env, TURN_PORT: '49180' })).toBeUndefined();
    // CONTRACT CHANGE, deliberate and now complete: this file first encoded a
    // 256-port ceiling, which silently invalidated the production 49201-50200
    // range. That was replaced by a 4096-port resource cap, which was still a
    // number in application code and still able to refuse a correctly
    // configured TURN service — coturn's own default span is 16384 ports. The
    // width limit is gone entirely; the relay range is deployment
    // configuration, and only protocol-valid checks reject.
    expect(readTurnServiceConfig({ ...env, TURN_RELAY_MIN_PORT: '49000', TURN_RELAY_MAX_PORT: '49256' })).toMatchObject({
      relayMinPort: 49_000,
      relayMaxPort: 49_256,
    });
    expect(readTurnServiceConfig({ ...env, TURN_RELAY_MIN_PORT: '49152', TURN_RELAY_MAX_PORT: '65535' }),
      "coturn's own default relay range must be usable").toMatchObject({
      relayMinPort: 49_152,
      relayMaxPort: 65_535,
    });
    expect(createTurnIceServers('user-a', { env: { ...env, TURN_ENABLED: 'false' } })).toEqual([
      'stun:stun.cloudflare.com:3478',
    ]);
  });
});

/**
 * The production incident (2026-09-09): a phone on 5G could not open a direct
 * file transfer, and the Windows node downstairs could not open a remote
 * desktop session. Both reached SDP answer in two or three seconds and then
 * died with nothing to nominate, and coturn itself was healthy.
 *
 * The cause was here. deck.example.com publishes relay UDP 49201-50200, a span of
 * 999, and this module rejected the whole configuration over that span alone —
 * silently, falling back to a STUN-only list. So no client of either feature
 * ever received a TURN URL, and no relay candidate could exist.
 *
 * The installer, meanwhile, wrote that very range into .env, into coturn's
 * min-port/max-port and into the Docker publish range. The two halves of the
 * product disagreed about what a valid relay range is; that is what these pin.
 */
const PRODUCTION_ENV = {
  TURN_ENABLED: 'true',
  TURN_HOST: 'deck.example.com',
  TURN_PORT: '3480',
  TURN_EXTERNAL_IP: '198.51.100.95',
  // Correct LENGTH only. The real shared secret is never needed to exercise
  // range validation and must never appear in a test.
  TURN_SHARED_SECRET: 'x'.repeat(64),
  TURN_CREDENTIAL_TTL_SECONDS: '86400',
  TURN_RELAY_MIN_PORT: '49201',
  TURN_RELAY_MAX_PORT: '50200',
} as const;

function relayTransports(servers: ReturnType<typeof createTurnIceServers>): string[] {
  return servers
    .filter((entry): entry is Exclude<typeof entry, string> => typeof entry !== 'string')
    .flatMap((entry) => entry.urls);
}

describe('the production relay range is a valid relay range', () => {
  const nowMs = 1_780_000_000_000;

  it('accepts deck.example.com 49201-50200 and mints UDP + TCP relay material', () => {
    const authority = createTurnIceServerAuthority('user-mobile', { env: PRODUCTION_ENV, nowMs });
    expect(readTurnServiceConfig(PRODUCTION_ENV)).toMatchObject({
      host: 'deck.example.com',
      port: 3480,
      relayMinPort: 49_201,
      relayMaxPort: 50_200,
    });
    expect(relayTransports(authority.iceServers)).toEqual([
      'turn:deck.example.com:3480?transport=udp',
      'turn:deck.example.com:3480?transport=tcp',
    ]);
    expect(authority.credentialExpiresAt).toBe(nowMs + 86_400_000);
    expect(JSON.stringify(authority)).not.toContain(PRODUCTION_ENV.TURN_SHARED_SECRET);
  });

  it('still fails closed for ranges that are genuinely wrong', () => {
    // Inverted, out of bounds, listener inside the range, and a range so wide
    // that publishing it would be a typo rather than a deployment.
    expect(readTurnServiceConfig({ ...PRODUCTION_ENV, TURN_RELAY_MIN_PORT: '50201' })).toBeUndefined();
    expect(readTurnServiceConfig({ ...PRODUCTION_ENV, TURN_RELAY_MAX_PORT: '70000' })).toBeUndefined();
    expect(readTurnServiceConfig({ ...PRODUCTION_ENV, TURN_PORT: '49500' })).toBeUndefined();
    // A wide span is NOT "genuinely wrong": it is a deployment decision that
    // coturn honours, so the runtime must honour it too.
    expect(readTurnServiceConfig({
      ...PRODUCTION_ENV,
      TURN_RELAY_MIN_PORT: '10000',
      TURN_RELAY_MAX_PORT: '60000',
    })).toMatchObject({ relayMinPort: 10_000, relayMaxPort: 60_000 });
  });

  it('still hands out STUN only when TURN is deliberately switched off', () => {
    const off = createTurnIceServerAuthority('user-mobile', {
      env: { ...PRODUCTION_ENV, TURN_ENABLED: 'false' },
      nowMs,
    });
    expect(relayTransports(off.iceServers)).toEqual([]);
    expect(off.iceServers).toEqual(['stun:stun.cloudflare.com:3478']);
  });
});

describe('resolveTurnIceServerAuthority plugin hook and fallback', () => {
  afterEach(() => {
    __setLoadedEnterpriseServerPluginForTests(null);
  });

  const fakeDb = {} as Database;

  it('passes distinct purpose contexts to plugin resolveIceServerAuthority asynchronously', async () => {
    const seenContexts: EnterpriseIceServerAuthorityContext[] = [];
    const plugin: EnterpriseServerPlugin = {
      name: 'ice-authority-test-plugin',
      schemaCompat: { minRequiredEeMigration: 0, maxSupportedEeMigration: 0 },
      registerRoutes() {},
      async resolveIceServerAuthority(db, ctx) {
        expect(db).toBe(fakeDb);
        seenContexts.push(ctx);
        if (ctx.purpose === 'remote_desktop') {
          return {
            iceServers: [{ urls: ['turn:rd-relay.example.test:3478?transport=udp'], username: 'rd-u', credential: 'rd-p' }],
            credentialExpiresAt: 1_900_000_000_000,
            relayBitrateCapBps: 4_000_000,
          };
        }
        if (ctx.purpose === 'direct_file') {
          return {
            iceServers: [{ urls: ['turn:df-relay.example.test:3478?transport=tcp'], username: 'df-u', credential: 'df-p' }],
            credentialExpiresAt: 1_900_000_100_000,
          };
        }
        return {
          iceServers: [{ urls: ['turn:pf-relay.example.test:3478?transport=udp'], username: 'pf-u', credential: 'pf-p' }],
          credentialExpiresAt: 1_900_000_200_000,
        };
      },
    };
    __setLoadedEnterpriseServerPluginForTests(plugin);

    const rd = await resolveTurnIceServerAuthority(fakeDb, {
      purpose: 'remote_desktop',
      userId: 'user-1',
      serverId: 'srv-rd',
      sessionId: 'sess-1',
      routeMode: 'account',
      clientIp: '198.51.100.10',
    });
    const df = await resolveTurnIceServerAuthority(fakeDb, {
      purpose: 'direct_file',
      userId: 'user-1',
      serverId: 'srv-df',
      leaseId: 'lease-1',
      routeMode: 'direct',
    });
    const pf = await resolveTurnIceServerAuthority(fakeDb, {
      purpose: 'port_forward',
      userId: 'user-1',
      serverId: 'srv-pf',
      leaseId: 'tun-1',
      routeMode: 'auto',
    });

    expect(seenContexts.map((c) => c.purpose)).toEqual(['remote_desktop', 'direct_file', 'port_forward']);
    expect(seenContexts[0]).toMatchObject({ serverId: 'srv-rd', sessionId: 'sess-1', routeMode: 'account', clientIp: '198.51.100.10' });
    expect(rd).toEqual({
      iceServers: [{ urls: ['turn:rd-relay.example.test:3478?transport=udp'], username: 'rd-u', credential: 'rd-p' }],
      credentialExpiresAt: 1_900_000_000_000,
      relayBitrateCapBps: 4_000_000,
    });
    expect(df.iceServers).toEqual([{ urls: ['turn:df-relay.example.test:3478?transport=tcp'], username: 'df-u', credential: 'df-p' }]);
    expect(pf.iceServers).toEqual([{ urls: ['turn:pf-relay.example.test:3478?transport=udp'], username: 'pf-u', credential: 'pf-p' }]);
  });

  it('honors non-null empty iceServers verbatim and falls back when no plugin, null result, or hook throws', async () => {
    const nowMs = 1_780_000_000_000;
    const expectedFallback = createTurnIceServerAuthority('user-fallback', { env: PRODUCTION_ENV, nowMs });

    expect(await resolveTurnIceServerAuthority(fakeDb, {
      purpose: 'remote_desktop',
      userId: 'user-fallback',
    }, { env: PRODUCTION_ENV, nowMs })).toEqual(expectedFallback);

    __setLoadedEnterpriseServerPluginForTests({
      name: 'null-plugin',
      schemaCompat: { minRequiredEeMigration: 0, maxSupportedEeMigration: 0 },
      registerRoutes() {},
      resolveIceServerAuthority: async () => null,
    });
    expect(await resolveTurnIceServerAuthority(fakeDb, {
      purpose: 'direct_file',
      userId: 'user-fallback',
    }, { env: PRODUCTION_ENV, nowMs })).toEqual(expectedFallback);

    __setLoadedEnterpriseServerPluginForTests({
      name: 'empty-plugin',
      schemaCompat: { minRequiredEeMigration: 0, maxSupportedEeMigration: 0 },
      registerRoutes() {},
      resolveIceServerAuthority: async () => ({ iceServers: [] }),
    });
    expect(await resolveTurnIceServerAuthority(fakeDb, {
      purpose: 'port_forward',
      userId: 'user-fallback',
    }, { env: PRODUCTION_ENV, nowMs })).toEqual({ iceServers: [] });

    __setLoadedEnterpriseServerPluginForTests({
      name: 'empty-with-meta-plugin',
      schemaCompat: { minRequiredEeMigration: 0, maxSupportedEeMigration: 0 },
      registerRoutes() {},
      resolveIceServerAuthority: async () => ({
        iceServers: [],
        credentialExpiresAt: 1_900_000_000_000,
      }),
    });
    expect(await resolveTurnIceServerAuthority(fakeDb, {
      purpose: 'remote_desktop',
      userId: 'user-fallback',
    }, { env: PRODUCTION_ENV, nowMs })).toEqual({
      iceServers: [],
      credentialExpiresAt: 1_900_000_000_000,
    });

    __setLoadedEnterpriseServerPluginForTests({
      name: 'throwing-plugin',
      schemaCompat: { minRequiredEeMigration: 0, maxSupportedEeMigration: 0 },
      registerRoutes() {},
      resolveIceServerAuthority: async () => {
        throw new Error('plugin unavailable');
      },
    });
    expect(await resolveTurnIceServerAuthority(fakeDb, {
      purpose: 'remote_desktop',
      userId: 'user-fallback',
    }, { env: PRODUCTION_ENV, nowMs })).toEqual(expectedFallback);
  });
});
