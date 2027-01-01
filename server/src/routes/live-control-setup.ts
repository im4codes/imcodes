/**
 * Human-authenticated MiniCPM-o setup routes mounted under `/api/live-control/setup`:
 * - `POST /api/live-control/setup/probe?serverId=...`
 * - `POST /api/live-control/setup/deploy?serverId=...`
 * - `POST /api/live-control/setup/control?serverId=...`
 *
 * Security invariants:
 * - Strictly requires a logged-in human session (same gate as `/api/live-control/*`).
 * - Strictly enforces `?serverId=` Pod-sticky routing, same-account ownership,
 *   and `exec_enabled === true`.
 * - Clients never send arbitrary shell commands; every executed script is built
 *   exclusively by `shared/live-control-setup-script.ts` after allowlist validation.
 * - Every remote dispatch records an audit intent and settles the outcome.
 */
import { Hono, type Context } from 'hono';
import { randomBytes } from 'node:crypto';
import type { Env } from '../env.js';
import type { Database } from '../db/client.js';
import type { AuthContext } from '../security/authorization.js';
import { resolveMachineTargetServerId } from '../share/machine-access.js';
import { WsBridge } from '../ws/bridge.js';
import { daemonPodRebalancer } from '../ws/daemon-pod-rebalance.js';
import { cancelPendingExec, registerPendingExec } from '../ws/machine-exec-registry.js';
import {
  describeActionPayload,
  tryConsumeMachineActionRateLimit,
  MACHINE_ACTION_RATE_LIMITED,
} from '../security/machine-action-gate.js';
import {
  settleMachineExecAuditIntent,
  stageMachineExecAuditIntent,
} from '../security/machine-exec-audit.js';
import { MACHINE_ACTION, MACHINE_ACTION_RATE_LIMIT } from '../../../shared/machine-access-policy.js';
import { DAEMON_COMMAND_TYPES } from '../../../shared/daemon-command-types.js';
import {
  LIVE_CONTROL_AUDIT_SOURCE_ID,
  LIVE_CONTROL_CONFIG_ERRORS,
} from '../../../shared/live-control.js';
import {
  defaultRemoteExecShellForOs,
  type MachineExecFrame,
  type RemoteExecResult,
} from '../../../shared/remote-exec.js';
import {
  buildMiniCpmControlScript,
  buildMiniCpmDeployScript,
  buildMiniCpmOneLineCommand,
  buildMiniCpmProbeScript,
  normalizeSetupOs,
  parseMiniCpmControlOutput,
  parseMiniCpmDeployOutput,
  parseMiniCpmProbeOutput,
  validateSetupAction,
  validateSetupInstallDir,
  validateSetupMirror,
  validateSetupPort,
  validateSetupQuant,
} from '../../../shared/live-control-setup-script.js';

export type LiveControlSetupExecDispatcher = (
  db: Database,
  targetServerId: string,
  frame: MachineExecFrame,
  deadlineMs: number,
) => Promise<{ online: boolean; result?: RemoteExecResult }>;

export type LiveControlSetupAuthFn = (
  c: Context<{ Bindings: Env }>,
) => Promise<{ ok: true; auth: AuthContext } | { ok: false; status: 401 | 403 }>;

export interface LiveControlSetupRouteDeps {
  requireHumanAuth: LiveControlSetupAuthFn;
  execDispatcher?: LiveControlSetupExecDispatcher;
}

const PROBE_TIMEOUT_MS = 20_000;
const DEPLOY_TIMEOUT_MS = 25_000;
const CONTROL_TIMEOUT_MS = 20_000;

async function defaultSetupExecDispatcher(
  db: Database,
  targetServerId: string,
  frame: MachineExecFrame,
  deadlineMs: number,
): Promise<{ online: boolean; result?: RemoteExecResult }> {
  const bridge = WsBridge.get(targetServerId);
  if (!bridge.isDaemonConnected()) {
    daemonPodRebalancer.requestDaemonRebalance(targetServerId, db);
    return { online: false };
  }
  const generation = bridge.daemonConnectionGeneration();
  const pending = registerPendingExec(targetServerId, frame.correlationId, generation, deadlineMs);
  const sent = bridge.trySendMachineExec(
    JSON.stringify({ type: DAEMON_COMMAND_TYPES.MACHINE_EXEC, ...frame }),
    generation,
  );
  if (sent !== 'sent') {
    cancelPendingExec(frame.correlationId);
    if (sent === 'offline') daemonPodRebalancer.requestDaemonRebalance(targetServerId, db);
    return { online: false };
  }
  const result = await pending;
  return { online: true, ...(result ? { result } : {}) };
}

interface TargetHostRow {
  id: string;
  user_id: string;
  os: string | null;
  revoked_at: number | null;
  exec_enabled: boolean | null;
}

async function resolveOwnedExecHost(
  c: Context<{ Bindings: Env }>,
  requireHumanAuth: LiveControlSetupAuthFn,
): Promise<
  | { ok: true; auth: AuthContext; host: TargetHostRow }
  | { ok: false; response: Response }
> {
  const authRes = await requireHumanAuth(c);
  if (!authRes.ok) {
    return {
      ok: false,
      response: c.json(
        { ok: false, error: authRes.status === 401 ? LIVE_CONTROL_CONFIG_ERRORS.SCOPED_AUTH : LIVE_CONTROL_CONFIG_ERRORS.FORBIDDEN },
        authRes.status,
      ),
    };
  }
  const rawServerId = c.req.query('serverId')?.trim();
  if (!rawServerId) {
    return {
      ok: false,
      response: c.json({ ok: false, error: LIVE_CONTROL_CONFIG_ERRORS.INVALID_REQUEST, message: 'serverId query parameter is required' }, 400),
    };
  }
  const resolvedId = await resolveMachineTargetServerId(c.env.DB, rawServerId);
  if (!resolvedId) {
    return {
      ok: false,
      response: c.json({ ok: false, error: LIVE_CONTROL_CONFIG_ERRORS.FORBIDDEN, message: 'Target host not found' }, 403),
    };
  }
  const rows = await c.env.DB.query<TargetHostRow>(
    'SELECT id, user_id, os, revoked_at, exec_enabled FROM servers WHERE id = $1 LIMIT 1',
    [resolvedId],
  );
  const host = rows[0];
  if (!host || host.revoked_at != null || host.user_id !== authRes.auth.userId) {
    return {
      ok: false,
      response: c.json({ ok: false, error: LIVE_CONTROL_CONFIG_ERRORS.FORBIDDEN, message: 'Cross-account access denied' }, 403),
    };
  }
  if (host.exec_enabled !== true) {
    return {
      ok: false,
      response: c.json({ ok: false, error: 'exec_disabled', message: 'Remote execution is disabled on this host' }, 403),
    };
  }
  return { ok: true, auth: authRes.auth, host };
}

async function runSetupCommand(
  c: Context<{ Bindings: Env }>,
  dispatcher: LiveControlSetupExecDispatcher,
  auth: AuthContext,
  host: TargetHostRow,
  command: string,
  timeoutMs: number,
  actionLabel: string,
): Promise<
  | { ok: true; stdout: string; stderr: string; exitCode: number }
  | { ok: false; response: Response }
> {
  const now = Date.now();
  if (!tryConsumeMachineActionRateLimit(auth.userId, host.id, now)) {
    c.header('Retry-After', String(MACHINE_ACTION_RATE_LIMIT.WINDOW_MS / 1000));
    return {
      ok: false,
      response: c.json({ ok: false, error: MACHINE_ACTION_RATE_LIMITED }, 429),
    };
  }

  const correlationId = randomBytes(16).toString('hex');
  const normOs = normalizeSetupOs(host.os);
  const shell = defaultRemoteExecShellForOs(normOs === 'win32' ? 'win' : (normOs === 'darwin' ? 'mac' : 'linux'));
  const payloadSummary = describeActionPayload(`[live-control-setup:${actionLabel}] ${command}`);
  const auditHandle = stageMachineExecAuditIntent(c.env.DB, {
    correlationId,
    userId: auth.userId,
    sourceServerId: LIVE_CONTROL_AUDIT_SOURCE_ID,
    targetServerId: host.id,
    ...payloadSummary,
    shell,
    now,
    action: MACHINE_ACTION.EXEC,
    accessSource: 'owner',
  });

  const frame: MachineExecFrame = {
    correlationId,
    idempotencyKey: correlationId,
    command,
    shell,
    timeoutMs,
  };
  const dispatched = await dispatcher(c.env.DB, host.id, frame, timeoutMs + 5_000);
  if (!dispatched.online) {
    settleMachineExecAuditIntent(c.env.DB, correlationId, {
      outcome: 'not_dispatched',
      exitCode: null,
      timedOut: false,
      durationMs: Math.max(0, Date.now() - now),
      now: Date.now(),
    }, auditHandle);
    return {
      ok: false,
      response: c.json({ ok: false, error: 'host_offline', message: 'Target host is offline' }, 503),
    };
  }
  const result = dispatched.result;
  if (!result) {
    settleMachineExecAuditIntent(c.env.DB, correlationId, {
      outcome: 'dispatched_no_result',
      exitCode: null,
      timedOut: true,
      durationMs: Math.max(0, Date.now() - now),
      now: Date.now(),
    }, auditHandle);
    return {
      ok: false,
      response: c.json({ ok: false, error: 'setup_command_timeout', message: 'Host did not return setup output in time' }, 504),
    };
  }
  settleMachineExecAuditIntent(c.env.DB, correlationId, {
    outcome: result.timedOut ? 'node_timeout' : 'completed',
    exitCode: result.exitCode,
    timedOut: Boolean(result.timedOut),
    durationMs: result.durationMs,
    now: Date.now(),
  }, auditHandle);
  return {
    ok: true,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    exitCode: result.exitCode ?? (result.timedOut ? 124 : 1),
  };
}

export function createLiveControlSetupRoutes(deps: LiveControlSetupRouteDeps) {
  const routes = new Hono<{ Bindings: Env }>();
  const dispatcher = deps.execDispatcher ?? defaultSetupExecDispatcher;

  routes.post('/probe', async (c) => {
    const resolved = await resolveOwnedExecHost(c, deps.requireHumanAuth);
    if (!resolved.ok) return resolved.response;
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const os = normalizeSetupOs(resolved.host.os);
    const portRes = validateSetupPort(body?.port);
    if (!portRes.ok) return c.json({ ok: false, error: LIVE_CONTROL_CONFIG_ERRORS.INVALID_REQUEST, message: portRes.error }, 400);
    const dirRes = validateSetupInstallDir(body?.installDir, os);
    if (!dirRes.ok) return c.json({ ok: false, error: LIVE_CONTROL_CONFIG_ERRORS.INVALID_REQUEST, message: dirRes.error }, 400);

    const script = buildMiniCpmProbeScript({ os, port: portRes.port, installDir: dirRes.installDir });
    const exec = await runSetupCommand(c, dispatcher, resolved.auth, resolved.host, script, PROBE_TIMEOUT_MS, 'probe');
    if (!exec.ok) return exec.response;
    const probe = parseMiniCpmProbeOutput(exec.stdout, portRes.port);
    if (!probe) {
      return c.json({ ok: false, error: 'probe_parse_failed', message: exec.stderr || 'Failed to parse probe output' }, 502);
    }
    return c.json({
      ok: true,
      serverId: resolved.host.id,
      probe,
      oneLineCommand: buildMiniCpmOneLineCommand({ os, port: portRes.port, installDir: dirRes.installDir }),
    });
  });

  routes.post('/deploy', async (c) => {
    const resolved = await resolveOwnedExecHost(c, deps.requireHumanAuth);
    if (!resolved.ok) return resolved.response;
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const os = normalizeSetupOs(resolved.host.os);
    const portRes = validateSetupPort(body?.port);
    if (!portRes.ok) return c.json({ ok: false, error: LIVE_CONTROL_CONFIG_ERRORS.INVALID_REQUEST, message: portRes.error }, 400);
    const dirRes = validateSetupInstallDir(body?.installDir, os);
    if (!dirRes.ok) return c.json({ ok: false, error: LIVE_CONTROL_CONFIG_ERRORS.INVALID_REQUEST, message: dirRes.error }, 400);
    const mirrorRes = validateSetupMirror(body?.mirror);
    if (!mirrorRes.ok) return c.json({ ok: false, error: LIVE_CONTROL_CONFIG_ERRORS.INVALID_REQUEST, message: mirrorRes.error }, 400);
    const quantRes = validateSetupQuant(body?.quant);
    if (!quantRes.ok) return c.json({ ok: false, error: LIVE_CONTROL_CONFIG_ERRORS.INVALID_REQUEST, message: quantRes.error }, 400);

    const script = buildMiniCpmDeployScript({
      os,
      mirror: mirrorRes.mirror,
      quant: quantRes.quant,
      installDir: dirRes.installDir,
      port: portRes.port,
    });
    const exec = await runSetupCommand(c, dispatcher, resolved.auth, resolved.host, script, DEPLOY_TIMEOUT_MS, 'deploy');
    if (!exec.ok) return exec.response;
    const deploy = parseMiniCpmDeployOutput(exec.stdout);
    if (!deploy) {
      return c.json(
        { ok: false, error: 'deploy_launch_failed', message: exec.stderr || exec.stdout.slice(0, 400) || 'Failed to launch installer' },
        502,
      );
    }
    if (!deploy.ok) {
      const status = deploy.error === 'directory_not_managed' || deploy.error === 'lock_busy' ? 409 : 500;
      return c.json({ ok: false, error: deploy.error || 'deploy_launch_failed', serverId: resolved.host.id, deploy }, status);
    }
    return c.json({
      ok: true,
      serverId: resolved.host.id,
      deploy,
      oneLineCommand: buildMiniCpmOneLineCommand({
        os,
        mirror: mirrorRes.mirror,
        quant: quantRes.quant,
        installDir: dirRes.installDir,
        port: portRes.port,
      }),
    });
  });

  routes.post('/control', async (c) => {
    const resolved = await resolveOwnedExecHost(c, deps.requireHumanAuth);
    if (!resolved.ok) return resolved.response;
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const os = normalizeSetupOs(resolved.host.os);
    const actionRes = validateSetupAction(body?.action);
    if (!actionRes.ok) return c.json({ ok: false, error: LIVE_CONTROL_CONFIG_ERRORS.INVALID_REQUEST, message: actionRes.error }, 400);
    const portRes = validateSetupPort(body?.port);
    if (!portRes.ok) return c.json({ ok: false, error: LIVE_CONTROL_CONFIG_ERRORS.INVALID_REQUEST, message: portRes.error }, 400);
    const dirRes = validateSetupInstallDir(body?.installDir, os);
    if (!dirRes.ok) return c.json({ ok: false, error: LIVE_CONTROL_CONFIG_ERRORS.INVALID_REQUEST, message: dirRes.error }, 400);

    // Run start/restart detached so cold model loads never exceed HTTP/remote-exec timeouts.
    const isLongControl = actionRes.action === 'start' || actionRes.action === 'restart';
    const script = buildMiniCpmControlScript({
      os,
      action: actionRes.action,
      installDir: dirRes.installDir,
      port: portRes.port,
      detached: isLongControl,
      waitSeconds: isLongControl ? 180 : 30,
    });
    const exec = await runSetupCommand(c, dispatcher, resolved.auth, resolved.host, script, CONTROL_TIMEOUT_MS, `control:${actionRes.action}`);
    if (!exec.ok) return exec.response;
    const control = parseMiniCpmControlOutput(exec.stdout);
    if (!control) {
      return c.json({ ok: false, error: 'control_parse_failed', message: exec.stderr || 'Failed to parse control output' }, 502);
    }
    if (!control.ok) {
      const status = control.error === 'directory_not_managed' || control.error === 'lock_busy' ? 409 : 500;
      return c.json({ ok: false, error: control.error || 'control_failed', serverId: resolved.host.id, control }, status);
    }
    return c.json({ ok: true, serverId: resolved.host.id, control });
  });

  return routes;
}
