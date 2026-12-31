/**
 * Human-authenticated Live Control routes:
 * - `GET  /api/live-control/config`
 * - `PUT  /api/live-control/config`
 * - `POST /api/live-control/computer-use?serverId=<targetServerIdOrNodeId>`
 *
 * Security invariants:
 * - Strictly requires a logged-in human session (`resolveAuth`, rejects
 *   unauthenticated `401`, rejects daemon/controlled-node tokens `403`,
 *   rejects `doc_collaborator` scope `403`).
 * - API keys are encrypted with `BOT_ENCRYPTION_KEY` via `encryptBotConfig`;
 *   submitting a new API key without `BOT_ENCRYPTION_KEY` fails closed (`503`).
 *   `GET` returns ONLY `hasApiKey` + `maskedApiKey` (never plaintext/ciphertext).
 * - `/computer-use` enforces `?serverId=` Pod-sticky routing, owner/participant
 *   VIEW & EXECUTE permissions (allowing local controlled nodes for the owner),
 *   hard-rejects `unlock_screen` (`403`), applies shared UI-tree blocklist
 *   preflight/downgrade, shares per-actor/per-device rate limits, and records
 *   immutable `LIVE_CONTROL_AUDIT_SOURCE_ID` audit rows.
 */
import { Hono, type Context } from 'hono';
import { randomBytes } from 'node:crypto';
import type { Env } from '../env.js';
import { resolveAuth, type AuthContext } from '../security/authorization.js';
import { decryptBotConfig, encryptBotConfig } from '../security/crypto.js';
import { getUserPref, setUserPref } from '../db/queries.js';
import { resolveControlledMachineOperatorAccess, resolveMachineTargetServerId } from '../share/machine-access.js';
import {
  describeActionPayload,
  recordThrottledMachineActionDenial,
  tryConsumeMachineActionRateLimit,
  MACHINE_ACTION_RATE_LIMITED,
} from '../security/machine-action-gate.js';
import {
  stageMachineExecAuditIntent,
  type MachineExecAuditHandle,
} from '../security/machine-exec-audit.js';
import { logAudit } from '../security/audit.js';
import {
  COMPUTER_USE_HTTP_REASON,
  COMPUTER_USE_UNLOCK_SCREEN_TOOL,
} from '../../../shared/computer-use.js';
import { NODE_ROLE } from '../../../shared/remote-exec.js';
import {
  MACHINE_ACTION_RATE_LIMIT,
  MACHINE_DENIAL_REASON,
  machineActionForComputerUseTool,
  machineActionRequiresExecute,
} from '../../../shared/machine-access-policy.js';
import {
  LIVE_CONTROL_AUDIT_SOURCE_ID,
  LIVE_CONTROL_CONFIG_ERRORS,
  LIVE_CONTROL_CONFIG_PREF_KEY,
  buildLiveControlToolSchemas,
  maskLiveControlApiKey,
  parseStoredLiveControlConfig,
  sanitizeLiveControlConfigUpdate,
  type LiveControlProviderConfig,
  type LiveControlProviderProfileStored,
  type LiveControlPublicConfig,
  type LiveControlStoredConfig,
} from '../../../shared/live-control.js';
import {
  applyUiTreeBlocklistPreflight,
  computerUsePre as pre,
  dispatchAndSettleComputerUse,
  parseComputerUseInboundRequest,
  recordActionDenialSafe,
  type ComputerUseDispatcher,
} from '../services/computer-use-dispatch.js';

const ALLOWED_COMPUTER_USE_BODY_KEYS = new Set(['tool', 'arguments', 'timeoutMs', 'resourceOwner']);

async function requireHumanLiveControlAuth(
  c: Context<{ Bindings: Env }>,
): Promise<{ ok: true; auth: AuthContext } | { ok: false; status: 401 | 403 }> {
  const auth = await resolveAuth(c);
  if (!auth) return { ok: false, status: 401 };
  if (
    auth.serverId
    || auth.credentialKind === 'daemon'
    || auth.nodeRole === NODE_ROLE.CONTROLLED
    || auth.scope === 'doc_collaborator'
  ) {
    return { ok: false, status: 403 };
  }
  return { ok: true, auth };
}

function decryptStoredApiKeyQuiet(
  encrypted: string | null | undefined,
  encryptionKey: string | undefined,
): string | null {
  if (!encrypted) return null;
  const key = (encryptionKey ?? '').trim();
  if (!key) return null;
  try {
    const parsed = decryptBotConfig(encrypted, key);
    return typeof parsed.apiKey === 'string' && parsed.apiKey.length > 0 ? parsed.apiKey : null;
  } catch {
    return null;
  }
}

function toPublicConfig(
  stored: LiveControlStoredConfig,
  encryptionKey: string | undefined,
): LiveControlPublicConfig {
  const profiles: LiveControlProviderConfig[] = stored.profiles.map((profile) => {
    const hasApiKey = Boolean(profile.apiKeyEncrypted);
    const decrypted = hasApiKey ? decryptStoredApiKeyQuiet(profile.apiKeyEncrypted, encryptionKey) : null;
    return {
      id: profile.id,
      name: profile.name,
      provider: profile.provider,
      endpointUrl: profile.endpointUrl,
      model: profile.model,
      voice: profile.voice ?? null,
      speed: profile.speed ?? null,
      hasApiKey,
      maskedApiKey: decrypted ? maskLiveControlApiKey(decrypted) : null,
      extraConfig: profile.extraConfig ?? null,
    };
  });
  return {
    activeProfileId: stored.activeProfileId,
    profiles,
  };
}

export function createLiveControlRoutes(dispatcher?: ComputerUseDispatcher) {
  const routes = new Hono<{ Bindings: Env }>();

  routes.get('/config', async (c) => {
    const authRes = await requireHumanLiveControlAuth(c);
    if (!authRes.ok) {
      return c.json(
        { ok: false, error: authRes.status === 401 ? LIVE_CONTROL_CONFIG_ERRORS.SCOPED_AUTH : LIVE_CONTROL_CONFIG_ERRORS.FORBIDDEN },
        authRes.status,
      );
    }
    const raw = await getUserPref(c.env.DB, authRes.auth.userId, LIVE_CONTROL_CONFIG_PREF_KEY);
    const stored = parseStoredLiveControlConfig(raw);
    return c.json({
      ok: true,
      ...toPublicConfig(stored, c.env.BOT_ENCRYPTION_KEY),
      tools: buildLiveControlToolSchemas(),
    });
  });

  routes.put('/config', async (c) => {
    const authRes = await requireHumanLiveControlAuth(c);
    if (!authRes.ok) {
      return c.json(
        { ok: false, error: authRes.status === 401 ? LIVE_CONTROL_CONFIG_ERRORS.SCOPED_AUTH : LIVE_CONTROL_CONFIG_ERRORS.FORBIDDEN },
        authRes.status,
      );
    }
    const body = (await c.req.json().catch(() => null)) as unknown;
    const rawExisting = await getUserPref(c.env.DB, authRes.auth.userId, LIVE_CONTROL_CONFIG_PREF_KEY);
    const existing = parseStoredLiveControlConfig(rawExisting);
    const sanitized = sanitizeLiveControlConfigUpdate(body, existing);
    if (!sanitized.ok) {
      return c.json({ ok: false, error: sanitized.error, message: sanitized.message }, 400);
    }

    const encryptionKey = (c.env.BOT_ENCRYPTION_KEY ?? '').trim();
    if (sanitized.hasNewApiKey && !encryptionKey) {
      return c.json(
        {
          ok: false,
          error: LIVE_CONTROL_CONFIG_ERRORS.ENCRYPTION_NOT_CONFIGURED,
          message: 'Server BOT_ENCRYPTION_KEY is not configured; refusing to store API keys in plaintext.',
        },
        503,
      );
    }

    const nextProfiles: LiveControlProviderProfileStored[] = sanitized.profiles.map((entry) => {
      let apiKeyEncrypted: string | null = entry.preservedApiKeyEncrypted;
      if (entry.clearApiKey) {
        apiKeyEncrypted = null;
      } else if (entry.apiKeyToEncrypt) {
        apiKeyEncrypted = encryptBotConfig({ apiKey: entry.apiKeyToEncrypt }, encryptionKey);
      }
      return {
        id: entry.id,
        name: entry.name,
        provider: entry.provider,
        endpointUrl: entry.endpointUrl,
        model: entry.model,
        voice: entry.voice,
        speed: entry.speed,
        apiKeyEncrypted,
        extraConfig: entry.extraConfig,
      };
    });

    const nextStored: LiveControlStoredConfig = {
      activeProfileId: sanitized.activeProfileId,
      profiles: nextProfiles,
    };
    await setUserPref(
      c.env.DB,
      authRes.auth.userId,
      LIVE_CONTROL_CONFIG_PREF_KEY,
      JSON.stringify(nextStored),
    );
    return c.json({
      ok: true,
      ...toPublicConfig(nextStored, encryptionKey),
      tools: buildLiveControlToolSchemas(),
    });
  });

  routes.post('/computer-use', async (c) => {
    const authRes = await requireHumanLiveControlAuth(c);
    if (!authRes.ok) return c.json(pre(COMPUTER_USE_HTTP_REASON.SCOPED_AUTH), authRes.status);
    const { auth } = authRes;

    const targetReference = c.req.query('serverId')?.trim();
    if (!targetReference) return c.json(pre(COMPUTER_USE_HTTP_REASON.INVALID_REQUEST), 400);
    const targetId = await resolveMachineTargetServerId(c.env.DB, targetReference);
    if (!targetId) return c.json(pre(COMPUTER_USE_HTTP_REASON.TARGET_FORBIDDEN), 403);

    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (body) {
      for (const key of Object.keys(body)) {
        if (!ALLOWED_COMPUTER_USE_BODY_KEYS.has(key)) {
          return c.json(pre(COMPUTER_USE_HTTP_REASON.INVALID_REQUEST), 400);
        }
      }
    }

    const correlationId = randomBytes(16).toString('hex');
    const parsed = parseComputerUseInboundRequest(body, correlationId);
    if (!parsed.ok) {
      return c.json(pre(COMPUTER_USE_HTTP_REASON.INVALID_REQUEST), 400);
    }
    const { effectiveTool, effectiveArgs, validatedFrame } = parsed;
    const now = Date.now();
    const action = machineActionForComputerUseTool(effectiveTool);
    const requiresExecute = machineActionRequiresExecute(action);
    const payloadSummary = describeActionPayload(
      JSON.stringify({ tool: effectiveTool, arguments: effectiveArgs ?? null }),
    );

    // Hard-deny unlock_screen on live-control for ALL roles (never bypass auto-unlock).
    if (effectiveTool === COMPUTER_USE_UNLOCK_SCREEN_TOOL) {
      await recordActionDenialSafe(c.env.DB, {
        correlationId,
        userId: auth.userId,
        sourceServerId: LIVE_CONTROL_AUDIT_SOURCE_ID,
        targetServerId: targetId,
        action,
        reason: MACHINE_DENIAL_REASON.EXECUTE_NOT_GRANTED,
        ...payloadSummary,
        accessSource: null,
        now,
      });
      const ip = (c.get('clientIp' as never) as string | undefined) ?? 'unknown';
      logAudit({
        userId: auth.userId,
        action: 'machine.live_control_unlock_denied',
        ip,
        details: { sourceServerId: LIVE_CONTROL_AUDIT_SOURCE_ID, targetServerId: targetId },
      }, c.env.DB).catch(() => {});
      return c.json(pre(COMPUTER_USE_HTTP_REASON.TARGET_FORBIDDEN), 403);
    }

    // Live operator authorization (owner or effective participant; supports local controlled node).
    const access = await resolveControlledMachineOperatorAccess(c.env.DB, auth.userId, targetId, now);
    if (!access) {
      await recordThrottledMachineActionDenial(c.env.DB, {
        userId: auth.userId,
        sourceServerId: LIVE_CONTROL_AUDIT_SOURCE_ID,
        targetServerId: targetId,
        action,
        reason: MACHINE_DENIAL_REASON.NO_ACCESS,
        payload: payloadSummary,
        accessSource: null,
        now,
      });
      return c.json(pre(COMPUTER_USE_HTTP_REASON.TARGET_FORBIDDEN), 403);
    }

    if (requiresExecute) {
      if (access.exec_enabled !== true) {
        await recordThrottledMachineActionDenial(c.env.DB, {
          userId: auth.userId,
          sourceServerId: LIVE_CONTROL_AUDIT_SOURCE_ID,
          targetServerId: targetId,
          action,
          reason: MACHINE_DENIAL_REASON.EXEC_DISABLED,
          payload: payloadSummary,
          accessSource: access.access_source ?? null,
          now,
        });
        return c.json(pre(COMPUTER_USE_HTTP_REASON.EXEC_DISABLED), 403);
      }
      const participantExecuteAllowed = access.access_role === 'owner'
        || access.access_source === 'group'
        || access.exec_granted === true;
      if (!participantExecuteAllowed) {
        await recordThrottledMachineActionDenial(c.env.DB, {
          userId: auth.userId,
          sourceServerId: LIVE_CONTROL_AUDIT_SOURCE_ID,
          targetServerId: targetId,
          action,
          reason: MACHINE_DENIAL_REASON.EXECUTE_NOT_GRANTED,
          payload: payloadSummary,
          accessSource: access.access_source ?? null,
          now,
        });
        return c.json(pre(COMPUTER_USE_HTTP_REASON.TARGET_FORBIDDEN), 403);
      }
    }

    // Shared per-user + per-target sliding window rate limit.
    if (!tryConsumeMachineActionRateLimit(auth.userId, targetId, now)) {
      await recordThrottledMachineActionDenial(c.env.DB, {
        userId: auth.userId,
        sourceServerId: LIVE_CONTROL_AUDIT_SOURCE_ID,
        targetServerId: targetId,
        action,
        reason: MACHINE_ACTION_RATE_LIMITED,
        payload: payloadSummary,
        accessSource: access.access_source ?? null,
        now,
      });
      c.header('Retry-After', String(MACHINE_ACTION_RATE_LIMIT.WINDOW_MS / 1000));
      return c.json(pre(COMPUTER_USE_HTTP_REASON.TARGET_UNAVAILABLE), 429);
    }

    // Shared UI-tree blocklist preflight and legacy returnStateAfter downgrade.
    const blocklistOwnerUserId = access.user_id ?? auth.userId;
    const preflight = await applyUiTreeBlocklistPreflight(c.env.DB, {
      blocklistOwnerUserId,
      controlledCapabilities: access.controlled_capabilities,
      effectiveTool,
      effectiveArgs,
      correlationId,
      validatedFrame,
    });
    if (preflight.blocked) {
      return c.json(preflight.envelope);
    }
    if (preflight.invalid) {
      return c.json(pre(COMPUTER_USE_HTTP_REASON.INVALID_REQUEST), 400);
    }
    const outboundFrame = preflight.outboundFrame;

    let auditHandle: MachineExecAuditHandle | undefined;
    if (requiresExecute) {
      auditHandle = stageMachineExecAuditIntent(c.env.DB, {
        correlationId,
        userId: auth.userId,
        sourceServerId: LIVE_CONTROL_AUDIT_SOURCE_ID,
        targetServerId: targetId,
        ...payloadSummary,
        shell: action,
        now,
        action,
        accessSource: access.access_source,
      });
    }

    const settled = await dispatchAndSettleComputerUse(c.env.DB, {
      targetId,
      correlationId,
      outboundFrame,
      dispatchContext: {
        userId: auth.userId,
        isDaemon: false,
        sourceServerId: LIVE_CONTROL_AUDIT_SOURCE_ID,
      },
      dispatcher,
      requiresExecuteAudit: requiresExecute,
      auditHandle,
    });
    return c.json(settled.envelope);
  });

  return routes;
}

export const liveControlRoutes = createLiveControlRoutes();
