import { Hono } from 'hono';
import type { Env } from '../env.js';
import { getUserPref, setUserPref, deleteUserPref } from '../db/queries.js';
import { requireAuth } from '../security/authorization.js';
import { TTS_USER_CONFIG_PREF_KEY } from '../../../shared/tts-config.js';
import { VOICE_HOTWORDS_PREF_KEY } from '../../../shared/voice-hotwords.js';
import {
  parseSupervisorDefaultsJson,
  SUPERVISION_DEFAULTS_REVISION_PREF_KEY,
  SUPERVISION_USER_DEFAULT_PREF_KEY,
} from '../../../shared/supervision-config.js';
import { WsBridge } from '../ws/bridge.js';
import { daemonPodRebalancer } from '../ws/daemon-pod-rebalance.js';
import {
  allocateSupervisionDefaultsRevision,
  dispatchSupervisionDefaultsPush,
  withOwnerSupervisionPrefsTransaction,
} from '../util/supervision-defaults-sync.js';

export const preferencesRoutes = new Hono<{ Bindings: Env; Variables: { userId: string } }>();

preferencesRoutes.use('/*', requireAuth());

const KEY_RE = /^[a-zA-Z0-9_.:@-]{1,128}$/;
const MAX_VALUE_BYTES = 65536; // 64KB
const isReservedPrefKey = (key: string): boolean => (
  key === TTS_USER_CONFIG_PREF_KEY
  || key === VOICE_HOTWORDS_PREF_KEY
  || key === SUPERVISION_DEFAULTS_REVISION_PREF_KEY
);

/** GET /api/preferences/:key */
preferencesRoutes.get('/:key', async (c) => {
  const userId = c.get('userId' as never) as string;
  const key = c.req.param('key')!;
  if (!KEY_RE.test(key)) return c.json({ error: 'invalid_key' }, 400);
  if (isReservedPrefKey(key)) return c.json({ error: 'reserved_key' }, 403);

  const raw = await getUserPref(c.env.DB, userId, key);
  if (raw === null) return c.json({ value: null });
  try {
    return c.json({ value: JSON.parse(raw) });
  } catch {
    return c.json({ value: null });
  }
});

/** PUT /api/preferences/:key */
preferencesRoutes.put('/:key', async (c) => {
  const userId = c.get('userId' as never) as string;
  const key = c.req.param('key')!;
  if (!KEY_RE.test(key)) return c.json({ error: 'invalid_key' }, 400);
  if (isReservedPrefKey(key)) return c.json({ error: 'reserved_key' }, 403);

  let body: { value?: unknown };
  try {
    body = await c.req.json() as typeof body;
  } catch {
    return c.json({ error: 'invalid_json' }, 400);
  }

  const serialized = JSON.stringify(body.value ?? null);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_VALUE_BYTES) {
    return c.json({ error: 'value_too_large' }, 400);
  }

  if (key === SUPERVISION_USER_DEFAULT_PREF_KEY) {
    const accountDefaults = parseSupervisorDefaultsJson(serialized);
    const revision = await withOwnerSupervisionPrefsTransaction(c.env.DB, userId, async (tx) => {
      await setUserPref(tx, userId, key, serialized);
      return allocateSupervisionDefaultsRevision(tx, userId);
    });
    await dispatchSupervisionDefaultsPush(c.env.DB, userId, {
      accountDefaults,
      accountChanged: true,
      revision,
      findBridge: typeof WsBridge.find === 'function' ? (id) => WsBridge.find(id) : undefined,
      rebalancer: daemonPodRebalancer,
    });
    return c.json({ ok: true, revision });
  }

  await setUserPref(c.env.DB, userId, key, serialized);
  return c.json({ ok: true });
});

/** DELETE /api/preferences/:key */
preferencesRoutes.delete('/:key', async (c) => {
  const userId = c.get('userId' as never) as string;
  const key = c.req.param('key')!;
  if (!KEY_RE.test(key)) return c.json({ error: 'invalid_key' }, 400);
  if (isReservedPrefKey(key)) return c.json({ error: 'reserved_key' }, 403);

  if (key === SUPERVISION_USER_DEFAULT_PREF_KEY) {
    const revision = await withOwnerSupervisionPrefsTransaction(c.env.DB, userId, async (tx) => {
      await deleteUserPref(tx, userId, key);
      return allocateSupervisionDefaultsRevision(tx, userId);
    });
    await dispatchSupervisionDefaultsPush(c.env.DB, userId, {
      accountDefaults: null,
      accountChanged: true,
      revision,
      findBridge: typeof WsBridge.find === 'function' ? (id) => WsBridge.find(id) : undefined,
      rebalancer: daemonPodRebalancer,
    });
    return c.json({ ok: true, revision });
  }

  await deleteUserPref(c.env.DB, userId, key);
  return c.json({ ok: true });
});
