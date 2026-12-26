import { daemonApiUrl } from '../../shared/daemon-token-routes.js';
import {
  resolveMachineListMaxItems,
} from '../../shared/remote-exec.js';
import {
  authHeaders,
  classifyAuthorityDenial,
  formatAllowlistedDiagnosticCode,
  formatRemoteControlGuidanceMessage,
  MachineControlPlaneError,
  resolveMachineListMaxResponseBytes,
  parseControlPlaneHttpError,
  readBoundedText,
  sanitizeDiagnosticText,
} from './machine-exec-client.js';

export interface ControlledNodeManageAuthOpts {
  serverUrl: string;
  sourceServerId: string;
  sourceToken: string;
  sharedMachineAuthority?: string;
  fetchImpl?: typeof fetch;
}

export interface MachineGroupSummary {
  id: string;
  name: string;
  role?: string;
}

export interface RenameControlledMachineResult {
  ok: true;
  displayName: string;
}

export interface SetControlledMachineRemarkResult {
  ok: true;
  remark: string | null;
}

export interface SetMachineGroupMembershipResult {
  ok: true;
  teamId: string;
  member: boolean;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

async function requestControlPlaneJson<T>(opts: ControlledNodeManageAuthOpts & {
  method: 'GET' | 'POST';
  path: string;
  body?: unknown;
  label: string;
  parse: (data: unknown) => T | null;
}): Promise<T> {
  const doFetch = opts.fetchImpl ?? fetch;
  const url = daemonApiUrl(opts.serverUrl, opts.method, opts.path);
  const headers: Record<string, string> = {
    ...authHeaders(opts.sourceServerId, opts.sourceToken, opts.sharedMachineAuthority),
    ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
  };

  let res: Response;
  try {
    res = await doFetch(url, {
      method: opts.method,
      headers,
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
  } catch (err) {
    throw new MachineControlPlaneError(
      'transport',
      formatRemoteControlGuidanceMessage(
        `${opts.label} API unreachable: ${sanitizeDiagnosticText((err as Error | undefined)?.message)}`,
        { kind: 'transport' },
      ),
    );
  }

  if (!res.ok) {
    const details = await parseControlPlaneHttpError(res);
    const rawLabel = formatAllowlistedDiagnosticCode(details);
    const reasonLabel = rawLabel && rawLabel !== 'forbidden' ? rawLabel : undefined;
    const baseMessage = `${opts.label} API returned http_${res.status}${reasonLabel ? ` (${reasonLabel})` : ''}`;
    const provisional = new MachineControlPlaneError('http_status', baseMessage, details);
    const classification = classifyAuthorityDenial(provisional);
    throw new MachineControlPlaneError(
      'http_status',
      formatRemoteControlGuidanceMessage(baseMessage, {
        reason: details.serverReason,
        error: details.serverError,
        status: res.status,
        classification,
      }),
      details,
    );
  }

  const text = await readBoundedText(res, resolveMachineListMaxResponseBytes());
  if (text === null) {
    throw new MachineControlPlaneError('malformed', `${opts.label} API response exceeded byte cap or was unreadable`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new MachineControlPlaneError('malformed', `${opts.label} API response was not valid JSON`);
  }
  const result = opts.parse(parsed);
  if (result === null) {
    throw new MachineControlPlaneError('malformed', `${opts.label} API response had an invalid shape`);
  }
  return result;
}

/** Rename a controlled node's operator-facing display name via POST /api/machines/:serverId/display-name. */
export async function renameControlledMachine(
  opts: ControlledNodeManageAuthOpts & { targetServerId: string; displayName: string },
): Promise<RenameControlledMachineResult> {
  return requestControlPlaneJson({
    ...opts,
    method: 'POST',
    path: `/api/machines/${encodeURIComponent(opts.targetServerId)}/display-name`,
    body: { displayName: opts.displayName },
    label: 'machine display-name',
    parse: (data) => {
      if (!isPlainRecord(data) || data.ok !== true || typeof data.displayName !== 'string') return null;
      return { ok: true, displayName: data.displayName };
    },
  });
}

/** Update or clear a controlled node's operator remark via POST /api/machines/:serverId/remark. */
export async function setControlledMachineRemark(
  opts: ControlledNodeManageAuthOpts & { targetServerId: string; remark: string | null },
): Promise<SetControlledMachineRemarkResult> {
  return requestControlPlaneJson({
    ...opts,
    method: 'POST',
    path: `/api/machines/${encodeURIComponent(opts.targetServerId)}/remark`,
    body: { remark: opts.remark },
    label: 'machine remark',
    parse: (data) => {
      if (!isPlainRecord(data) || data.ok !== true) return null;
      if (data.remark !== null && typeof data.remark !== 'string') return null;
      return { ok: true, remark: data.remark };
    },
  });
}

/** List machine groups accessible to the owner account via GET /api/team. */
export async function listMachineGroups(
  opts: ControlledNodeManageAuthOpts,
): Promise<MachineGroupSummary[]> {
  return requestControlPlaneJson({
    ...opts,
    method: 'GET',
    path: '/api/team',
    label: 'team',
    parse: (data) => {
      if (!isPlainRecord(data) || !Array.isArray(data.teams)) return null;
      if (data.teams.length > resolveMachineListMaxItems()) return null;
      const groups: MachineGroupSummary[] = [];
      for (const entry of data.teams) {
        if (!isPlainRecord(entry) || typeof entry.id !== 'string' || entry.id.length === 0 || typeof entry.name !== 'string') {
          return null;
        }
        if (entry.role !== undefined && typeof entry.role !== 'string') {
          return null;
        }
        groups.push({
          id: entry.id,
          name: entry.name,
          ...(entry.role !== undefined ? { role: entry.role } : {}),
        });
      }
      return groups;
    },
  });
}

/** Add or remove a controlled node from a machine group via POST /api/machines/desk-binding. */
export async function setMachineGroupMembership(
  opts: ControlledNodeManageAuthOpts & { targetServerId: string; teamId: string; member: boolean },
): Promise<SetMachineGroupMembershipResult> {
  return requestControlPlaneJson({
    ...opts,
    method: 'POST',
    path: `/api/machines/desk-binding?serverId=${encodeURIComponent(opts.targetServerId)}`,
    body: { teamId: opts.teamId, member: opts.member },
    label: 'machine desk-binding',
    parse: (data) => {
      if (!isPlainRecord(data) || data.ok !== true || typeof data.teamId !== 'string' || typeof data.member !== 'boolean') {
        return null;
      }
      return { ok: true, teamId: data.teamId, member: data.member };
    },
  });
}
