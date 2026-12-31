import { Hono } from 'hono';
import type { Env } from '../env.js';
import { getUserPref, setUserPref, deleteUserPref } from '../db/queries.js';
import { requireAuth } from '../security/authorization.js';
import { TTS_USER_CONFIG_PREF_KEY } from '../../../shared/tts-config.js';
import { VOICE_HOTWORDS_PREF_KEY } from '../../../shared/voice-hotwords.js';
import { LOCAL_PREVIEW_BOOKMARKS_PREF_KEY } from '../../../shared/local-preview-bookmarks.js';
import {
  COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY,
  COMPUTER_USE_UI_TREE_BLOCKLIST_REVISION_PREF_KEY,
  DEFAULT_UI_TREE_BLOCKLIST_APPS,
  parseStoredUiTreeBlocklistPref,
  serializeUiTreeBlocklistPref,
} from '../../../shared/computer-use.js';
import {
  parseSupervisorDefaultsJson,
  SUPERVISION_DEFAULTS_REVISION_PREF_KEY,
  SUPERVISION_USER_DEFAULT_PREF_KEY,
} from '../../../shared/supervision-config.js';
import { WsBridge } from '../ws/bridge.js';
import { daemonPodRebalancer } from '../ws/daemon-pod-rebalance.js';
import {
  allocateSupervisionDefaultsRevision,
  allocateUiTreeBlocklistRevision,
  broadcastUserPrefChangedToBrowsers,
  dispatchSupervisionDefaultsPush,
  readUserNonDeveloperMode,
  withOwnerSupervisionPrefsTransaction,
  withOwnerUiTreeBlocklistLock,
  withOwnerUiTreeBlocklistTransaction,
} from '../util/supervision-defaults-sync.js';
import {
  NON_DEVELOPER_MODE_PREF_KEY,
  parseStoredNonDeveloperModePref,
} from '../../../shared/non-developer-mode.js';
import {
  SUPERVISION_DEFAULTS_SCOPE,
} from '../../../shared/supervision-config.js';
import {
  SUPERVISION_AUDIT_ACTIONS,
  SUPERVISION_AUDIT_ACTOR_KINDS,
} from '../../../shared/supervision-audit.js';
import { recordSupervisionDefaultsAudit } from '../util/supervision-defaults-audit.js';

export const preferencesRoutes = new Hono<{ Bindings: Env; Variables: { userId: string } }>();

preferencesRoutes.use('/*', requireAuth());

const KEY_RE = /^[a-zA-Z0-9_.:@-]{1,128}$/;
const MAX_VALUE_BYTES = 65536; // 64KB
const isReservedPrefKey = (key: string): boolean => (
  key === TTS_USER_CONFIG_PREF_KEY
  || key === VOICE_HOTWORDS_PREF_KEY
  || key === LOCAL_PREVIEW_BOOKMARKS_PREF_KEY
  || key === SUPERVISION_DEFAULTS_REVISION_PREF_KEY
  || key === COMPUTER_USE_UI_TREE_BLOCKLIST_REVISION_PREF_KEY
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
    const { revision, nonDeveloperMode, beforeDefaults } = await withOwnerSupervisionPrefsTransaction(c.env.DB, userId, async (tx) => {
      const beforeRaw = await getUserPref(tx, userId, key);
      await setUserPref(tx, userId, key, serialized);
      const rev = await allocateSupervisionDefaultsRevision(tx, userId);
      const nonDev = await readUserNonDeveloperMode(tx, userId);
      return {
        revision: rev,
        nonDeveloperMode: nonDev,
        beforeDefaults: parseSupervisorDefaultsJson(beforeRaw),
      };
    });
    await recordSupervisionDefaultsAudit(c.env.DB, c, {
      userId,
      action: SUPERVISION_AUDIT_ACTIONS.DEFAULTS_UPDATE,
      scope: SUPERVISION_DEFAULTS_SCOPE.ACCOUNT,
      revision,
      actorKind: SUPERVISION_AUDIT_ACTOR_KINDS.OWNER,
      actorUserId: userId,
      route: 'PUT /api/preferences/:key',
      before: beforeDefaults,
      after: accountDefaults,
    });
    await dispatchSupervisionDefaultsPush(c.env.DB, userId, {
      accountDefaults,
      accountChanged: true,
      nonDeveloperMode,
      revision,
      findBridge: typeof WsBridge.find === 'function' ? (id) => WsBridge.find(id) : undefined,
      rebalancer: daemonPodRebalancer,
    });
    return c.json({ ok: true, revision });
  }

  if (key === NON_DEVELOPER_MODE_PREF_KEY) {
    const nonDeveloperMode = parseStoredNonDeveloperModePref(serialized);
    const { revision, accountDefaults } = await withOwnerSupervisionPrefsTransaction(c.env.DB, userId, async (tx) => {
      await setUserPref(tx, userId, key, serialized);
      const rawAccount = await getUserPref(tx, userId, SUPERVISION_USER_DEFAULT_PREF_KEY);
      const rev = await allocateSupervisionDefaultsRevision(tx, userId);
      return {
        revision: rev,
        accountDefaults: parseSupervisorDefaultsJson(rawAccount),
      };
    });
    await dispatchSupervisionDefaultsPush(c.env.DB, userId, {
      accountDefaults,
      accountChanged: true,
      nonDeveloperMode,
      includeDeviceOverrideServers: true,
      broadcastNonDeveloperModePref: true,
      revision,
      findBridge: typeof WsBridge.find === 'function' ? (id) => WsBridge.find(id) : undefined,
      rebalancer: daemonPodRebalancer,
    });
    return c.json({ ok: true, revision });
  }

  if (key === COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY) {
    const normalizedPayload = serializeUiTreeBlocklistPref(parseStoredUiTreeBlocklistPref(serialized));
    const normalizedJson = JSON.stringify(normalizedPayload);
    const revision = await withOwnerUiTreeBlocklistLock(userId, async () => {
      const rev = await withOwnerUiTreeBlocklistTransaction(c.env.DB, userId, async (tx) => {
        await setUserPref(tx, userId, key, normalizedJson);
        return allocateUiTreeBlocklistRevision(tx, userId);
      });
      broadcastUserPrefChangedToBrowsers(userId, key, normalizedPayload, rev);
      return rev;
    });
    if (typeof daemonPodRebalancer.publishSupervisionDefaultsPush === 'function') {
      await daemonPodRebalancer.publishSupervisionDefaultsPush(c.env.DB, {
        userId,
        serverIds: [],
        broadcastUiTreeBlocklistPref: true,
      }).catch(() => false);
    }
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
    const { revision, nonDeveloperMode, beforeDefaults } = await withOwnerSupervisionPrefsTransaction(c.env.DB, userId, async (tx) => {
      const beforeRaw = await getUserPref(tx, userId, key);
      await deleteUserPref(tx, userId, key);
      const rev = await allocateSupervisionDefaultsRevision(tx, userId);
      const nonDev = await readUserNonDeveloperMode(tx, userId);
      return {
        revision: rev,
        nonDeveloperMode: nonDev,
        beforeDefaults: parseSupervisorDefaultsJson(beforeRaw),
      };
    });
    await recordSupervisionDefaultsAudit(c.env.DB, c, {
      userId,
      action: SUPERVISION_AUDIT_ACTIONS.DEFAULTS_DELETE,
      scope: SUPERVISION_DEFAULTS_SCOPE.ACCOUNT,
      revision,
      actorKind: SUPERVISION_AUDIT_ACTOR_KINDS.OWNER,
      actorUserId: userId,
      route: 'DELETE /api/preferences/:key',
      before: beforeDefaults,
      after: null,
    });
    await dispatchSupervisionDefaultsPush(c.env.DB, userId, {
      accountDefaults: null,
      accountChanged: true,
      nonDeveloperMode,
      revision,
      findBridge: typeof WsBridge.find === 'function' ? (id) => WsBridge.find(id) : undefined,
      rebalancer: daemonPodRebalancer,
    });
    return c.json({ ok: true, revision });
  }

  if (key === NON_DEVELOPER_MODE_PREF_KEY) {
    const { revision, accountDefaults } = await withOwnerSupervisionPrefsTransaction(c.env.DB, userId, async (tx) => {
      await deleteUserPref(tx, userId, key);
      const rawAccount = await getUserPref(tx, userId, SUPERVISION_USER_DEFAULT_PREF_KEY);
      const rev = await allocateSupervisionDefaultsRevision(tx, userId);
      return {
        revision: rev,
        accountDefaults: parseSupervisorDefaultsJson(rawAccount),
      };
    });
    await dispatchSupervisionDefaultsPush(c.env.DB, userId, {
      accountDefaults,
      accountChanged: true,
      nonDeveloperMode: false,
      includeDeviceOverrideServers: true,
      broadcastNonDeveloperModePref: true,
      revision,
      findBridge: typeof WsBridge.find === 'function' ? (id) => WsBridge.find(id) : undefined,
      rebalancer: daemonPodRebalancer,
    });
    return c.json({ ok: true, revision });
  }

  if (key === COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY) {
    const defaultPayload = serializeUiTreeBlocklistPref([...DEFAULT_UI_TREE_BLOCKLIST_APPS]);
    const revision = await withOwnerUiTreeBlocklistLock(userId, async () => {
      const rev = await withOwnerUiTreeBlocklistTransaction(c.env.DB, userId, async (tx) => {
        await deleteUserPref(tx, userId, key);
        return allocateUiTreeBlocklistRevision(tx, userId);
      });
      broadcastUserPrefChangedToBrowsers(userId, key, defaultPayload, rev);
      return rev;
    });
    if (typeof daemonPodRebalancer.publishSupervisionDefaultsPush === 'function') {
      await daemonPodRebalancer.publishSupervisionDefaultsPush(c.env.DB, {
        userId,
        serverIds: [],
        broadcastUiTreeBlocklistPref: true,
      }).catch(() => false);
    }
    return c.json({ ok: true, revision });
  }

  await deleteUserPref(c.env.DB, userId, key);
  return c.json({ ok: true });
});
