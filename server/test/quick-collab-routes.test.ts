import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/index.js';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { sha256Hex, signJwt } from '../src/security/crypto.js';
import { SERVER_ID_HEADER } from '../../shared/http-header-names.js';
import {
  QUICK_COLLAB_API_PATH,
  QUICK_COLLAB_ERRORS,
  QUICK_COLLAB_LIMITS,
  QUICK_COLLAB_MESSAGE_STATUS,
  QUICK_COLLAB_WS_MSG,
} from '../../shared/quick-collab-agents.js';
import {
  __resetQuickCollabDaemonStateForTests,
  deliverQuickCollabPayload,
  getPendingMirrorReplyRetryCount,
  handleQuickCollabTimelineEvent,
  quickCollabDispatchMessageId,
} from '../../src/daemon/quick-collab.js';
import {
  __clearQuickCollabFanInTimersForTests,
  __setQuickCollabRuntimeDepsForTests,
  sweepDueQuickCollabFanInBatches,
  sweepDueQuickCollabFanInBatches,
  sweepExpiredQuickCollabClaims,
} from '../src/routes/quick-collab.js';
import {
  SHARED_MACHINE_AUTHORITY_HEADER,
} from '../../shared/shared-machine-authority.js';
import {
  issueSharedMachineAuthorityForSession,
} from '../src/share/shared-machine-authority.js';
import { activeUserAnswer } from './helpers/user-status.js';

interface ServerRow {
  id: string;
  node_id: string | null;
  user_id: string;
  team_id: string | null;
  name: string;
  token_hash: string;
  node_role: string | null;
  revoked_at: number | null;
  status: string;
  last_heartbeat_at: number | null;
}

interface SessionRow {
  id: string;
  server_id: string;
  name: string;
  project_name: string;
  label: string | null;
  role: string;
  agent_type: string;
  state: string;
  created_at: number;
}

interface SubSessionRow {
  id: string;
  server_id: string;
  type: string;
  label: string | null;
  parent_session: string | null;
  closed_at: number | null;
  created_at: number;
}

interface AgentRow {
  id: string;
  user_id: string;
  host_server_id: string;
  host_session_key: string;
  target_server_id: string;
  target_session_key: string;
  target_session_id: string | null;
  target_kind: 'main' | 'sub';
  custom_alias: string | null;
  sort_order: number;
  created_at: number;
  updated_at: number;
}

interface MessageRow {
  id: string;
  correlation_id: string;
  thread_id: string | null;
  batch_id: string | null;
  wake_host_on_reply: boolean;
  turn_seq: number;
  fan_in_deadline_at: number | null;
  fan_in_flushed_at: number | null;
  covered_reply_ids?: string[] | string | null;
  claim_token: string | null;
  claim_expires_at: number | null;
  user_id: string;
  origin_server_id: string;
  origin_server_name: string;
  origin_session_key: string;
  origin_alias: string;
  target_server_id: string;
  target_session_key: string;
  target_kind: 'main' | 'sub';
  target_alias: string;
  body: string;
  reply_text: string | null;
  status: string;
  hop_count: number;
  mirrored_at: number | null;
  origin_reply_acked_at: number | null;
  expires_at: number;
  created_at: number;
  updated_at: number;
}

interface ThreadRow {
  thread_id: string;
  user_id: string;
  host_server_id: string;
  host_session_key: string;
  status: 'active' | 'closed';
  closed_by: string | null;
  closed_reason: string | null;
  created_at: number;
  closed_at: number | null;
}

interface SessionShareRow {
  id: string;
  server_id: string;
  session_name: string;
  target_user_id: string;
  role: 'viewer' | 'participant';
  created_by: string;
  created_at: number;
  updated_at: number;
  expires_at: number | null;
  revoked_at: number | null;
}

interface SubSessionShareRow {
  id: string;
  server_id: string;
  sub_session_id: string;
  target_user_id: string;
  role: 'viewer' | 'participant';
  created_by: string;
  created_at: number;
  updated_at: number;
  expires_at: number | null;
  revoked_at: number | null;
}

function sqlLikeToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/%/g, '.*')
    .replace(/_/g, '.');
  return new RegExp(`^${escaped}$`);
}

function createFakeQuickCollabDb() {
  const servers: ServerRow[] = [];
  const sessions: SessionRow[] = [];
  const subSessions: SubSessionRow[] = [];
  const agents: AgentRow[] = [];
  const messages: MessageRow[] = [];
  const threads: ThreadRow[] = [];
  const sessionShares: SessionShareRow[] = [];
  const subSessionShares: SubSessionShareRow[] = [];

  const runQuery = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> => {
    const s = sql.replace(/\s+/g, ' ').trim();
    const userStatus = activeUserAnswer(s);
    if (userStatus) return [userStatus] as T[];

    if (s.includes('UNION ALL') && s.includes('FROM session_shares')) {
      const uid = params[1] as string;
      const nowParam = params[0] as number;
      const mainRows = sessionShares
        .filter((r) => r.target_user_id === uid && r.revoked_at == null && (r.expires_at == null || r.expires_at > nowParam))
        .map((r) => ({ target_kind: 'main', ...r, sub_session_id: null }));
      const subRows = subSessionShares
        .filter((r) => r.target_user_id === uid && r.revoked_at == null && (r.expires_at == null || r.expires_at > nowParam))
        .map((r) => ({ target_kind: 'subsession', ...r, session_name: null }));
      return [...mainRows, ...subRows] as T[];
    }
    if (s.includes('FROM sub_session_shares') && s.includes('sub_session_id = $4')) {
      const nowParam = params[0] as number;
      const uid = params[1] as string;
      const sid = params[2] as string;
      const subId = params[3] as string;
      return subSessionShares
        .filter(
          (r) => r.server_id === sid
            && r.target_user_id === uid
            && r.sub_session_id === subId
            && r.revoked_at == null
            && (r.expires_at == null || r.expires_at > nowParam),
        )
        .map((r) => ({ target_kind: 'subsession', ...r, session_name: null })) as T[];
    }
    if (s.includes('FROM session_shares') && s.includes("role = 'viewer'")) {
      const sid = params[0] as string;
      const uid = params[1] as string;
      const nowParam = (s.includes('session_name = $3') ? params[3] : params[2]) as number;
      const sessName = s.includes('session_name = $3') ? params[2] as string : null;
      const matched = sessionShares.filter(
        (r) => r.server_id === sid
          && r.target_user_id === uid
          && r.role === 'viewer'
          && r.revoked_at == null
          && (r.expires_at == null || r.expires_at > nowParam)
          && (sessName === null || r.session_name === sessName),
      );
      if (s.includes('AS exists')) return [{ exists: matched.length > 0 }] as T[];
      return matched.map((r) => ({ session_name: r.session_name })) as T[];
    }
    if (s.includes('FROM session_shares') && s.includes('session_name = $4')) {
      const nowParam = params[0] as number;
      const uid = params[1] as string;
      const sid = params[2] as string;
      const sessName = params[3] as string;
      return sessionShares
        .filter(
          (r) => r.server_id === sid
            && r.target_user_id === uid
            && r.session_name === sessName
            && r.revoked_at == null
            && (r.expires_at == null || r.expires_at > nowParam),
        )
        .map((r) => ({ target_kind: 'main', ...r, sub_session_id: null })) as T[];
    }
    if (s.includes('FROM server_shares') || s.includes('FROM session_shares') || s.includes('FROM sub_session_shares')
      || s.includes('FROM team_members') || s.includes('FROM server_members') || s.includes('FROM shares')
      || s.includes('FROM user_team_memberships') || s.includes('FROM user_settings') || s.includes('FROM server_cli_control')) {
      return [] as T[];
    }
    if (s.startsWith('SELECT id, node_id, user_id, name, node_role, revoked_at, status, last_heartbeat_at FROM servers WHERE id = $1')) {
      return servers.filter((r) => r.id === params[0]) as T[];
    }
    if (s.startsWith('SELECT id, node_id, user_id, name, node_role, revoked_at, status, last_heartbeat_at FROM servers WHERE id = ANY($1::text[])')) {
      const ids = params[0] as string[];
      const excludeRole = s.includes('node_role <> $2') ? params[1] as string : null;
      return servers.filter((r) => (
        ids.includes(r.id)
        && (!s.includes('revoked_at IS NULL') || r.revoked_at == null)
        && (excludeRole === null || r.node_role !== excludeRole)
      )) as T[];
    }
    if (s.startsWith('SELECT id, node_id, user_id, name, node_role, revoked_at, status, last_heartbeat_at FROM servers WHERE user_id = $1')) {
      return servers.filter((r) => r.user_id === params[0] && r.revoked_at == null) as T[];
    }
    if (s.startsWith('SELECT name FROM servers WHERE id = $1')) {
      return servers.filter((r) => r.id === params[0]).map((r) => ({ name: r.name })) as T[];
    }
    if (s.includes('FROM servers WHERE id = $1 AND token_hash = $2')) {
      return servers
        .filter((r) => r.id === params[0] && r.token_hash === params[1])
        .map((r) => ({ ...r, owner_status: 'active' })) as T[];
    }
    if (s.includes('FROM servers WHERE token_hash = $1')) {
      return servers
        .filter((r) => r.token_hash === params[0])
        .map((r) => ({ ...r, owner_status: 'active' })) as T[];
    }
    if (s.startsWith('SELECT id, user_id, token_hash') && s.includes('FROM servers')) {
      return servers.filter((r) => r.id === params[0]) as T[];
    }
    if (s.includes('SELECT EXISTS (SELECT 1 FROM sessions WHERE server_id = $1 AND name = $2) AS exists')) {
      return [{ exists: sessions.some((r) => r.server_id === params[0] && r.name === params[1]) }] as T[];
    }
    if (s.includes('SELECT EXISTS (SELECT 1 FROM sub_sessions WHERE server_id = $1 AND id = $2')) {
      return [{ exists: subSessions.some((r) => r.server_id === params[0] && r.id === params[1] && r.closed_at == null) }] as T[];
    }
    if (s.includes('SELECT EXISTS (SELECT 1 FROM servers WHERE id = $1) AS exists')) {
      return [{ exists: servers.some((r) => r.id === params[0]) }] as T[];
    }
    if (s.startsWith('SELECT user_id FROM servers WHERE id = $1')) {
      return servers.filter((r) => r.id === params[0]).map((r) => ({ user_id: r.user_id })) as T[];
    }
    if (s.includes('FROM sessions WHERE server_id = $1 AND name = $2')) {
      const prefixExclude = s.includes('NOT starts_with(name, $3)') ? String(params[2]) : null;
      return sessions.filter((r) => (
        r.server_id === params[0]
        && r.name === params[1]
        && (prefixExclude === null || !String(r.name).startsWith(prefixExclude))
      )) as T[];
    }
    if (s.includes('FROM sessions WHERE server_id = ANY($1::text[])')) {
      const ids = params[0] as string[];
      const prefixExclude = s.includes('NOT starts_with(name, $2)') ? String(params[1]) : null;
      const likeMatch = s.match(/name NOT LIKE '([^']+)'/);
      const likeRe = likeMatch ? sqlLikeToRegExp(likeMatch[1]!) : null;
      return sessions.filter((r) => (
        ids.includes(r.server_id)
        && (prefixExclude === null || !String(r.name).startsWith(prefixExclude))
        && (likeRe === null || !likeRe.test(String(r.name)))
      )) as T[];
    }
    if (s.includes('FROM sessions WHERE server_id = $1')) {
      const prefixExclude = s.includes('NOT starts_with(name, $2)') ? String(params[1]) : null;
      const likeMatch = s.match(/name NOT LIKE '([^']+)'/);
      const likeRe = likeMatch ? sqlLikeToRegExp(likeMatch[1]!) : null;
      return sessions.filter((r) => (
        r.server_id === params[0]
        && (prefixExclude === null || !String(r.name).startsWith(prefixExclude))
        && (likeRe === null || !likeRe.test(String(r.name)))
      )) as T[];
    }
    if (s.includes('FROM sub_sessions WHERE server_id = $1 AND id = $2')) {
      return subSessions.filter((r) => r.server_id === params[0] && r.id === params[1]) as T[];
    }
    if (s.includes('FROM sub_sessions WHERE server_id = $1 AND id = ANY($2::text[])')) {
      const subIds = params[1] as string[];
      return subSessions.filter((r) => r.server_id === params[0] && subIds.includes(r.id)) as T[];
    }
    if (s.includes('FROM sub_sessions WHERE server_id = ANY($1::text[])')) {
      const ids = params[0] as string[];
      const subIds = params[1] as string[];
      return subSessions.filter((r) => ids.includes(r.server_id) && subIds.includes(r.id)) as T[];
    }
    if (s.includes('FROM sub_sessions WHERE server_id = $1 AND closed_at IS NULL')) {
      return subSessions.filter((r) => (
        r.server_id === params[0]
        && r.closed_at == null
        && (!s.includes('execution_clone_metadata IS NULL') || r.execution_clone_metadata == null)
      )) as T[];
    }

    // quick_collab_agents
    if (s.startsWith('SELECT COUNT(*) AS cnt FROM quick_collab_agents')) {
      const cnt = agents.filter(
        (r) => r.user_id === params[0] && r.host_server_id === params[1] && r.host_session_key === params[2],
      ).length;
      return [{ cnt }] as T[];
    }
    if (s.startsWith('SELECT target_server_id, target_session_key FROM quick_collab_agents')) {
      return agents
        .filter((r) => r.user_id === params[0] && r.host_server_id === params[1] && r.host_session_key === params[2])
        .map((r) => ({ target_server_id: r.target_server_id, target_session_key: r.target_session_key })) as T[];
    }
    if (s.startsWith('DELETE FROM quick_collab_agents')) {
      const idx = agents.findIndex((r) => (
        r.id === params[0]
        && r.user_id === params[1]
        && (params.length < 4 || (r.host_server_id === params[2] && r.host_session_key === params[3]))
      ));
      if (idx === -1) return [] as T[];
      const [removed] = agents.splice(idx, 1);
      return [removed!] as T[];
    }
    if (s.startsWith('SELECT ') && s.includes('FROM quick_collab_agents WHERE id = $1 AND user_id = $2 AND host_server_id = $3 AND host_session_key = $4')) {
      return agents.filter(
        (r) => r.id === params[0] && r.user_id === params[1] && r.host_server_id === params[2] && r.host_session_key === params[3],
      ) as T[];
    }
    if (s.startsWith('SELECT ') && s.includes('FROM quick_collab_agents WHERE id = $1 AND user_id = $2')) {
      return agents.filter((r) => r.id === params[0] && r.user_id === params[1]) as T[];
    }
    if (s.startsWith('SELECT ') && s.includes('FROM quick_collab_agents WHERE user_id = $1 AND host_server_id = $2 AND host_session_key = $3 AND target_server_id = $4 AND target_session_key = $5')) {
      return agents.filter(
        (r) => r.user_id === params[0]
          && r.host_server_id === params[1]
          && r.host_session_key === params[2]
          && r.target_server_id === params[3]
          && r.target_session_key === params[4],
      ) as T[];
    }
    if (s.startsWith('SELECT ') && s.includes('FROM quick_collab_agents WHERE user_id = $1 AND host_server_id = $2 AND host_session_key = $3')) {
      return agents
        .filter((r) => r.user_id === params[0] && r.host_server_id === params[1] && r.host_session_key === params[2])
        .sort((a, b) => a.sort_order - b.sort_order || a.created_at - b.created_at) as T[];
    }
    if (s.startsWith('INSERT INTO quick_collab_agents')) {
      const row: AgentRow = {
        id: params[0] as string,
        user_id: params[1] as string,
        host_server_id: params[2] as string,
        host_session_key: params[3] as string,
        target_server_id: params[4] as string,
        target_session_key: params[5] as string,
        target_session_id: params[6] as string | null,
        target_kind: params[7] as 'main' | 'sub',
        custom_alias: params[8] as string | null,
        sort_order: params[9] as number,
        created_at: params[10] as number,
        updated_at: params[10] as number,
      };
      agents.push(row);
      return [row] as T[];
    }
    if (s.startsWith('UPDATE quick_collab_agents SET custom_alias = $1, target_session_id = COALESCE')) {
      const row = agents.find((r) => r.id === params[3]);
      if (!row) return [] as T[];
      row.custom_alias = params[0] as string | null;
      if (params[1] != null) row.target_session_id = params[1] as string;
      row.updated_at = params[2] as number;
      return [row] as T[];
    }
    if (s.startsWith('UPDATE quick_collab_agents SET custom_alias = $1, sort_order = $2')) {
      const row = agents.find((r) => r.id === params[3] && r.user_id === params[4]);
      if (!row) return [] as T[];
      row.custom_alias = params[0] as string | null;
      row.sort_order = params[1] as number;
      row.updated_at = params[2] as number;
      return [row] as T[];
    }

    // quick_collab_threads
    if (s.startsWith('INSERT INTO quick_collab_threads')) {
      const row: ThreadRow = {
        thread_id: params[0] as string,
        user_id: params[1] as string,
        host_server_id: params[2] as string,
        host_session_key: params[3] as string,
        status: params[4] as 'active' | 'closed',
        closed_by: null,
        closed_reason: null,
        created_at: params[5] as number,
        closed_at: null,
      };
      threads.push(row);
      return [row] as T[];
    }
    if (s.startsWith('SELECT status FROM quick_collab_threads WHERE thread_id = $1')) {
      return threads.filter((t) => t.thread_id === params[0]).map((t) => ({ status: t.status })) as T[];
    }
    if (s.startsWith('SELECT * FROM quick_collab_threads WHERE thread_id = $1 AND user_id = $2 AND host_server_id = $3 AND host_session_key = $4')) {
      return threads.filter(
        (t) => t.thread_id === params[0] && t.user_id === params[1] && t.host_server_id === params[2] && t.host_session_key === params[3],
      ) as T[];
    }
    if (s.startsWith('SELECT * FROM quick_collab_threads WHERE thread_id = $1 AND user_id = $2')) {
      return threads.filter((t) => t.thread_id === params[0] && t.user_id === params[1]) as T[];
    }
    if (s.startsWith('SELECT * FROM quick_collab_threads WHERE thread_id = $1')) {
      return threads.filter((t) => t.thread_id === params[0]) as T[];
    }
    if (s.startsWith('UPDATE quick_collab_threads SET status = $1')) {
      const row = threads.find((t) => t.thread_id === params[4] && t.user_id === params[5]);
      if (!row) return [] as T[];
      row.status = params[0] as 'active' | 'closed';
      row.closed_by = row.closed_by ?? (params[1] as string | null);
      row.closed_reason = row.closed_reason ?? (params[2] as string | null);
      row.closed_at = row.closed_at ?? (params[3] as number | null);
      return [row] as T[];
    }

    // quick_collab_messages
    if (s.startsWith('SELECT DISTINCT batch_id FROM quick_collab_messages')) {
      const nowParam = params[0] as number;
      const seen = new Set<string>();
      for (const m of messages) {
        if (
          m.wake_host_on_reply
          && m.fan_in_flushed_at == null
          && m.fan_in_deadline_at != null
          && m.fan_in_deadline_at <= nowParam
          && m.batch_id
        ) {
          seen.add(m.batch_id);
        }
      }
      return [...seen].map((batch_id) => ({ batch_id })) as T[];
    }
    if (s.startsWith('SELECT thread_id FROM quick_collab_messages WHERE batch_id = $1')) {
      const found = messages.find((m) => m.batch_id === params[0] && m.wake_host_on_reply);
      return found ? [{ thread_id: found.thread_id }] as T[] : [] as T[];
    }
    if (s.startsWith('UPDATE quick_collab_messages SET fan_in_flushed_at = COALESCE(fan_in_flushed_at, $1), updated_at = $1 WHERE thread_id = $2')) {
      for (const m of messages) {
        if (m.thread_id === params[1] && m.wake_host_on_reply && m.fan_in_flushed_at == null) {
          m.fan_in_flushed_at = params[0] as number;
          m.updated_at = params[0] as number;
        }
      }
      return [] as T[];
    }
    if (s.startsWith('UPDATE quick_collab_messages SET fan_in_flushed_at = COALESCE(fan_in_flushed_at, $1), updated_at = $1 WHERE batch_id = $2')) {
      for (const m of messages) {
        if (m.batch_id === params[1] && m.wake_host_on_reply && m.fan_in_flushed_at == null) {
          m.fan_in_flushed_at = params[0] as number;
          m.updated_at = params[0] as number;
        }
      }
      return [] as T[];
    }
    if (s.startsWith('UPDATE quick_collab_messages SET fan_in_flushed_at = $1, updated_at = $1 WHERE batch_id = $2')) {
      const claimed: Array<{ id: string }> = [];
      for (const m of messages) {
        if (m.batch_id === params[1] && m.wake_host_on_reply && m.fan_in_flushed_at == null) {
          m.fan_in_flushed_at = params[0] as number;
          m.updated_at = params[0] as number;
          claimed.push({ id: m.id });
        }
      }
      return claimed as T[];
    }
    if (s.startsWith('SELECT thread_id FROM quick_collab_messages WHERE id = $1 AND target_server_id = $2')) {
      return messages
        .filter((r) => r.id === params[0] && r.target_server_id === params[1])
        .map((r) => ({ thread_id: r.thread_id })) as T[];
    }
    if (s.startsWith('SELECT * FROM quick_collab_messages WHERE status = $1 AND expires_at > $2 AND claim_expires_at IS NOT NULL AND claim_expires_at <= $2')) {
      const nowParam = params[1] as number;
      return messages
        .filter(
          (r) => r.status === params[0]
            && r.expires_at > nowParam
            && r.claim_expires_at != null
            && r.claim_expires_at <= nowParam,
        )
        .sort((a, b) => (a.claim_expires_at ?? 0) - (b.claim_expires_at ?? 0) || a.id.localeCompare(b.id))
        .slice(0, 50) as T[];
    }
    if (s.startsWith('UPDATE quick_collab_messages SET claim_token = NULL, claim_expires_at = $1, updated_at = $2 WHERE id = $3 AND status = $4 AND claim_expires_at IS NOT NULL AND claim_expires_at <= $2 RETURNING *')) {
      const nowParam = params[1] as number;
      const row = messages.find(
        (r) => r.id === params[2]
          && r.status === params[3]
          && r.claim_expires_at != null
          && r.claim_expires_at <= nowParam,
      );
      if (!row) return [] as T[];
      row.claim_token = null;
      row.claim_expires_at = Number(params[0]);
      row.updated_at = nowParam;
      return [row] as T[];
    }
    if (s.startsWith('UPDATE quick_collab_messages SET claim_token = $1, claim_expires_at = $2, updated_at = $3 WHERE id = $4 AND target_server_id = $5 AND status = $6 AND (claim_token IS NULL')) {
      const nowParam = params[2] as number;
      const row = messages.find(
        (r) => r.id === params[3]
          && r.target_server_id === params[4]
          && r.status === params[5]
          && (
            r.claim_token == null
            || r.claim_expires_at == null
            || r.claim_expires_at <= nowParam
            || r.claim_token === params[0]
          ),
      );
      if (!row) return [] as T[];
      row.claim_token = params[0] as string;
      row.claim_expires_at = Number(params[1]);
      row.updated_at = nowParam;
      return [{ id: row.id }] as T[];
    }
    if (s.startsWith('UPDATE quick_collab_messages SET status = $1, claim_token = NULL, claim_expires_at = NULL, updated_at = $2 WHERE id = $3 AND target_server_id = $4 AND status = $5 AND (claim_token IS NULL OR claim_token = $6) RETURNING id')) {
      const row = messages.find(
        (r) => r.id === params[2]
          && r.target_server_id === params[3]
          && r.status === params[4]
          && (r.claim_token == null || r.claim_token === params[5]),
      );
      if (!row) return [] as T[];
      row.status = params[0] as string;
      row.claim_token = null;
      row.claim_expires_at = null;
      row.updated_at = params[1] as number;
      return [{ id: row.id }] as T[];
    }
    if (s.startsWith('UPDATE quick_collab_messages SET status = $1, claim_token = NULL, claim_expires_at = NULL, updated_at = $2 WHERE id = $3 AND target_server_id = $4 AND status = $5 RETURNING id')) {
      const row = messages.find((r) => r.id === params[2] && r.target_server_id === params[3] && r.status === params[4]);
      if (!row) return [] as T[];
      row.status = params[0] as string;
      row.claim_token = null;
      row.claim_expires_at = null;
      row.updated_at = params[1] as number;
      return [{ id: row.id }] as T[];
    }
    if (s.startsWith('UPDATE quick_collab_messages SET status = $1, claim_token = NULL, claim_expires_at = NULL, updated_at = $2 WHERE thread_id = $3 AND status = $4')) {
      for (const m of messages) {
        if (m.thread_id === params[2] && m.status === params[3]) {
          m.status = params[0] as string;
          m.claim_token = null;
          m.claim_expires_at = null;
          m.updated_at = params[1] as number;
        }
      }
      return [] as T[];
    }
    if (s.startsWith('UPDATE quick_collab_messages SET status = $1, claim_token = NULL, claim_expires_at = NULL, updated_at = $2 WHERE id = $3 AND target_server_id = $4 AND status = $5')) {
      const row = messages.find((r) => r.id === params[2] && r.target_server_id === params[3] && r.status === params[4]);
      if (row) {
        row.status = params[0] as string;
        row.claim_token = null;
        row.claim_expires_at = null;
        row.updated_at = params[1] as number;
      }
      return [] as T[];
    }
    if (s.startsWith('UPDATE quick_collab_messages SET status = $1, claim_token = NULL, claim_expires_at = NULL, updated_at = $2 WHERE id = $3 AND status = $4')) {
      const row = messages.find((r) => r.id === params[2] && r.status === params[3]);
      if (row) {
        row.status = params[0] as string;
        row.claim_token = null;
        row.claim_expires_at = null;
        row.updated_at = params[1] as number;
      }
      return [] as T[];
    }
    if (s.startsWith('UPDATE quick_collab_messages SET claim_token = $1, claim_expires_at = $2, updated_at = $3 WHERE id = $4 AND target_server_id = $5 AND status = $6')) {
      const row = messages.find((r) => r.id === params[3] && r.target_server_id === params[4] && r.status === params[5]);
      if (row) {
        row.claim_token = params[0] as string;
        row.claim_expires_at = Number(params[1]);
        row.updated_at = params[2] as number;
      }
      return [] as T[];
    }
    if (s.startsWith('UPDATE quick_collab_messages SET claim_token = NULL, claim_expires_at = $1, updated_at = $2 WHERE target_server_id = $3 AND id = ANY($4::text[]) AND status = $5 AND claim_token = $6')) {
      const ids = params[3] as string[];
      for (const r of messages) {
        if (r.target_server_id === params[2] && ids.includes(r.id) && r.status === params[4] && r.claim_token === params[5]) {
          r.claim_token = null;
          r.claim_expires_at = Number(params[0]);
          r.updated_at = params[1] as number;
        }
      }
      return [] as T[];
    }
    if (s.startsWith('UPDATE quick_collab_messages SET claim_token = NULL, claim_expires_at = $1, updated_at = $2 WHERE target_server_id = $3 AND id = ANY($4::text[]) AND status = $5')) {
      const ids = params[3] as string[];
      for (const r of messages) {
        if (r.target_server_id === params[2] && ids.includes(r.id) && r.status === params[4]) {
          r.claim_token = null;
          r.claim_expires_at = Number(params[0]);
          r.updated_at = params[1] as number;
        }
      }
      return [] as T[];
    }
    if (s.startsWith('SELECT id, thread_id, status, claim_token, claim_expires_at FROM quick_collab_messages WHERE id = $1 AND target_server_id = $2')) {
      return messages
        .filter((r) => r.id === params[0] && r.target_server_id === params[1])
        .map((r) => ({
          id: r.id,
          thread_id: r.thread_id,
          status: r.status,
          claim_token: r.claim_token,
          claim_expires_at: r.claim_expires_at,
        })) as T[];
    }
    if (s.startsWith('UPDATE quick_collab_messages SET status = $1, updated_at = $2 WHERE thread_id = $3 AND status = $4')) {
      for (const m of messages) {
        if (m.thread_id === params[2] && m.status === params[3]) {
          m.status = params[0] as string;
          m.updated_at = params[1] as number;
        }
      }
      return [] as T[];
    }
    if (s.startsWith('INSERT INTO quick_collab_messages')) {
      const hasDeadlineCol = s.includes('fan_in_deadline_at');
      const hasWakeCol = s.includes('thread_id, batch_id, wake_host_on_reply, turn_seq');
      const hasCoveredReplyCol = s.includes('covered_reply_ids');
      const hasLiteralTurn = s.includes('wake_host_on_reply, turn_seq') && s.includes(', 1, $6,');
      let row: MessageRow;
      if (hasDeadlineCol) {
        row = {
          id: params[0] as string,
          correlation_id: params[1] as string,
          thread_id: params[2] as string | null,
          batch_id: params[3] as string | null,
          wake_host_on_reply: Boolean(params[4]),
          turn_seq: 1,
          fan_in_deadline_at: params[5] != null ? Number(params[5]) : null,
          fan_in_flushed_at: null,
          claim_token: null,
          claim_expires_at: null,
          user_id: params[6] as string,
          origin_server_id: params[7] as string,
          origin_server_name: params[8] as string,
          origin_session_key: params[9] as string,
          origin_alias: params[10] as string,
          target_server_id: params[11] as string,
          target_session_key: params[12] as string,
          target_kind: params[13] as 'main' | 'sub',
          target_alias: params[14] as string,
          body: params[15] as string,
          reply_text: null,
          status: params[16] as string,
          hop_count: 1,
          mirrored_at: null,
          origin_reply_acked_at: null,
          expires_at: params[17] as number,
          created_at: params[18] as number,
          updated_at: params[18] as number,
        };
      } else if (hasWakeCol && hasLiteralTurn) {
        row = {
          id: params[0] as string,
          correlation_id: params[1] as string,
          thread_id: params[2] as string | null,
          batch_id: params[3] as string | null,
          wake_host_on_reply: Boolean(params[4]),
          turn_seq: 1,
          fan_in_deadline_at: null,
          fan_in_flushed_at: null,
          claim_token: null,
          claim_expires_at: null,
          user_id: params[5] as string,
          origin_server_id: params[6] as string,
          origin_server_name: params[7] as string,
          origin_session_key: params[8] as string,
          origin_alias: params[9] as string,
          target_server_id: params[10] as string,
          target_session_key: params[11] as string,
          target_kind: params[12] as 'main' | 'sub',
          target_alias: params[13] as string,
          body: params[14] as string,
          reply_text: null,
          status: params[15] as string,
          hop_count: 1,
          mirrored_at: null,
          origin_reply_acked_at: null,
          expires_at: params[16] as number,
          created_at: params[17] as number,
          updated_at: params[17] as number,
        };
      } else if (hasWakeCol && hasCoveredReplyCol) {
        row = {
          id: params[0] as string,
          correlation_id: params[1] as string,
          thread_id: params[2] as string | null,
          batch_id: params[3] as string | null,
          wake_host_on_reply: false,
          turn_seq: Number(params[4] ?? 1),
          fan_in_deadline_at: null,
          fan_in_flushed_at: null,
          covered_reply_ids: (params[15] as string | null) ?? null,
          claim_token: null,
          claim_expires_at: null,
          user_id: params[5] as string,
          origin_server_id: params[6] as string,
          origin_server_name: params[7] as string,
          origin_session_key: params[8] as string,
          origin_alias: params[9] as string,
          target_server_id: params[10] as string,
          target_session_key: params[11] as string,
          target_kind: params[12] as 'main' | 'sub',
          target_alias: params[13] as string,
          body: params[14] as string,
          reply_text: null,
          status: params[16] as string,
          hop_count: 1,
          mirrored_at: null,
          origin_reply_acked_at: null,
          expires_at: params[17] as number,
          created_at: params[18] as number,
          updated_at: params[18] as number,
        };
      } else if (hasWakeCol) {
        row = {
          id: params[0] as string,
          correlation_id: params[1] as string,
          thread_id: params[2] as string | null,
          batch_id: params[3] as string | null,
          wake_host_on_reply: false,
          turn_seq: Number(params[4] ?? 1),
          fan_in_deadline_at: null,
          fan_in_flushed_at: null,
          claim_token: null,
          claim_expires_at: null,
          user_id: params[5] as string,
          origin_server_id: params[6] as string,
          origin_server_name: params[7] as string,
          origin_session_key: params[8] as string,
          origin_alias: params[9] as string,
          target_server_id: params[10] as string,
          target_session_key: params[11] as string,
          target_kind: params[12] as 'main' | 'sub',
          target_alias: params[13] as string,
          body: params[14] as string,
          reply_text: null,
          status: params[15] as string,
          hop_count: 1,
          mirrored_at: null,
          origin_reply_acked_at: null,
          expires_at: params[16] as number,
          created_at: params[17] as number,
          updated_at: params[17] as number,
        };
      } else {
        row = {
          id: params[0] as string,
          correlation_id: params[1] as string,
          thread_id: null,
          batch_id: null,
          wake_host_on_reply: false,
          turn_seq: 1,
          fan_in_deadline_at: null,
          fan_in_flushed_at: null,
          claim_token: null,
          claim_expires_at: null,
          user_id: params[2] as string,
          origin_server_id: params[3] as string,
          origin_server_name: params[4] as string,
          origin_session_key: params[5] as string,
          origin_alias: params[6] as string,
          target_server_id: params[7] as string,
          target_session_key: params[8] as string,
          target_kind: params[9] as 'main' | 'sub',
          target_alias: params[10] as string,
          body: params[11] as string,
          reply_text: null,
          status: params[12] as string,
          hop_count: 1,
          mirrored_at: null,
          origin_reply_acked_at: null,
          expires_at: params[13] as number,
          created_at: params[14] as number,
          updated_at: params[14] as number,
        };
      }
      // Enforce unique partial index idx_quick_collab_messages_wakeup_dedup
      if (
        s.includes('ON CONFLICT DO NOTHING')
        && row.thread_id
        && row.batch_id
        && (row.batch_id.startsWith('fanin:') || row.batch_id.startsWith('wakeup:') || row.batch_id.startsWith('host-relay:'))
      ) {
        const dup = messages.some(
          (m) => m.thread_id === row.thread_id
            && m.batch_id === row.batch_id
            && m.target_server_id === row.target_server_id
            && m.target_session_key === row.target_session_key,
        );
        if (dup) return [] as T[];
      }
      messages.push(row);
      return [row] as T[];
    }
    if (s.startsWith('SELECT COUNT(*) AS cnt FROM quick_collab_messages WHERE batch_id = $1')) {
      const cnt = messages.filter(
        (m) => m.batch_id === params[0]
          && m.wake_host_on_reply
          && (!m.reply_text || m.reply_text === '')
          && (m.status === params[1] || m.status === params[2])
          && m.expires_at > (params[3] as number),
      ).length;
      return [{ cnt }] as T[];
    }
    if (s.startsWith('SELECT id FROM quick_collab_messages WHERE thread_id = $1 AND batch_id = $2 AND target_server_id = $3 AND target_session_key = $4')) {
      return messages
        .filter(
          (m) => m.thread_id === params[0]
            && m.batch_id === params[1]
            && m.target_server_id === params[2]
            && m.target_session_key === params[3],
        )
        .map((m) => ({ id: m.id })) as T[];
    }
    if (s.startsWith('SELECT * FROM quick_collab_messages WHERE batch_id = $1 AND wake_host_on_reply = TRUE')) {
      return messages
        .filter((m) => m.batch_id === params[0] && m.wake_host_on_reply)
        .sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id)) as T[];
    }
    if (s.startsWith('SELECT id, reply_text FROM quick_collab_messages WHERE batch_id = $1 AND wake_host_on_reply = TRUE')) {
      return messages
        .filter((m) => m.batch_id === params[0] && m.wake_host_on_reply)
        .map((m) => ({ id: m.id, reply_text: m.reply_text })) as T[];
    }
    if (s.startsWith('SELECT * FROM quick_collab_messages WHERE thread_id = $1 AND id <> $2 ORDER BY created_at DESC')) {
      return messages
        .filter((m) => m.thread_id === params[0] && m.id !== params[1])
        .sort((a, b) => b.created_at - a.created_at)
        .slice(0, Number(params[2] ?? 5)) as T[];
    }
    if (s.includes('FROM quick_collab_messages WHERE id = $1 AND target_server_id = $2 AND status = $3 AND expires_at > $4')) {
      return messages.filter(
        (r) => r.id === params[0] && r.target_server_id === params[1] && r.status === params[2] && r.expires_at > (params[3] as number),
      ) as T[];
    }
    if (s.includes('FROM quick_collab_messages WHERE id = $1 AND origin_server_id = $2 AND status = $3')) {
      return messages.filter(
        (r) => r.id === params[0] && r.origin_server_id === params[1] && r.status === params[2]
          && (!s.includes('origin_reply_acked_at IS NULL') || r.origin_reply_acked_at == null),
      ) as T[];
    }
    if (s.includes('FROM quick_collab_messages WHERE target_server_id = $1 AND status = $2 AND expires_at > $3')) {
      const hasCursor = s.includes('created_at > $4');
      const nowParam = params[2] as number;
      const checkLease = s.includes('claim_token IS NULL OR claim_expires_at IS NULL OR claim_expires_at <= $3');
      const afterTs = hasCursor ? (params[3] as number) : 0;
      const afterId = hasCursor ? (params[4] as string) : '';
      const lim = (hasCursor ? params[5] : params[3]) as number;
      return messages
        .filter(
          (r) => r.target_server_id === params[0]
            && r.status === params[1]
            && r.expires_at > nowParam
            && (!checkLease || r.claim_token == null || r.claim_expires_at == null || r.claim_expires_at <= nowParam)
            && (!hasCursor || r.created_at > afterTs || (r.created_at === afterTs && r.id > afterId)),
        )
        .sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id))
        .slice(0, lim) as T[];
    }
    if (s.includes('FROM quick_collab_messages WHERE origin_server_id = $1 AND status = $2 AND origin_reply_acked_at IS NULL')) {
      const hasCursor = s.includes('created_at > $4');
      const afterTs = hasCursor ? (params[3] as number) : 0;
      const afterId = hasCursor ? (params[4] as string) : '';
      const lim = (hasCursor ? params[5] : params[3]) as number;
      return messages
        .filter(
          (r) => r.origin_server_id === params[0]
            && r.status === params[1]
            && r.origin_reply_acked_at == null
            && r.reply_text != null
            && r.expires_at > (params[2] as number)
            && (!hasCursor || r.created_at > afterTs || (r.created_at === afterTs && r.id > afterId)),
        )
        .sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id))
        .slice(0, lim) as T[];
    }
    if (s.includes('FROM quick_collab_messages WHERE id = $1 AND correlation_id = $2 AND origin_server_id = $3 AND origin_session_key = $4 AND target_server_id = $5 AND target_session_key = $6')) {
      return messages.filter(
        (r) => r.id === params[0]
          && r.correlation_id === params[1]
          && r.origin_server_id === params[2]
          && r.origin_session_key === params[3]
          && r.target_server_id === params[4]
          && r.target_session_key === params[5],
      ) as T[];
    }
    if (s.startsWith('UPDATE quick_collab_messages SET origin_reply_acked_at = $1, updated_at = $1 WHERE origin_server_id = $2')) {
      const ids = params[2] as string[];
      for (const r of messages) {
        if (r.origin_server_id === params[1] && ids.includes(r.id) && r.status === params[3] && r.origin_reply_acked_at == null) {
          r.origin_reply_acked_at = params[0] as number;
          r.updated_at = params[0] as number;
        }
      }
      return [] as T[];
    }
    if (s.startsWith('UPDATE quick_collab_messages SET origin_reply_acked_at = $1, updated_at = $1 WHERE id = $2')) {
      const row = messages.find((r) => r.id === params[1] && r.origin_reply_acked_at == null);
      if (row) {
        row.origin_reply_acked_at = params[0] as number;
        row.updated_at = params[0] as number;
      }
      return [] as T[];
    }
    if (s.startsWith('SELECT id, thread_id, status FROM quick_collab_messages WHERE id = $1 AND target_server_id = $2')) {
      return messages
        .filter((r) => r.id === params[0] && r.target_server_id === params[1])
        .map((r) => ({ id: r.id, thread_id: r.thread_id, status: r.status })) as T[];
    }
    if (s.startsWith('UPDATE quick_collab_messages SET status = $1, updated_at = $2 WHERE id = $3 AND target_server_id = $4 AND status = $5')) {
      const row = messages.find((r) => r.id === params[2] && r.target_server_id === params[3] && r.status === params[4]);
      if (row) {
        row.status = params[0] as string;
        row.updated_at = params[1] as number;
      }
      return [] as T[];
    }
    if (s.startsWith('UPDATE quick_collab_messages SET status = $1, updated_at = $2 WHERE target_server_id = $3 AND id = ANY($4::text[]) AND status = $5 AND mirrored_at IS NULL')) {
      const ids = params[3] as string[];
      for (const r of messages) {
        if (r.target_server_id === params[2] && ids.includes(r.id) && r.status === params[4] && r.mirrored_at == null) {
          r.status = params[0] as string;
          r.updated_at = params[1] as number;
        }
      }
      return [] as T[];
    }
    if (s.startsWith('UPDATE quick_collab_messages SET status = $1, updated_at = $2 WHERE id = $3')) {
      const row = messages.find((r) => r.id === params[2] && r.status === params[3]);
      if (row) {
        row.status = params[0] as string;
        row.updated_at = params[1] as number;
      }
      return [] as T[];
    }
    if (s.startsWith('UPDATE quick_collab_messages SET status = $1, updated_at = $2')) {
      const ids = params[3] as string[];
      for (const r of messages) {
        if (r.target_server_id === params[2] && ids.includes(r.id) && r.status === params[4]) {
          r.status = params[0] as string;
          r.updated_at = params[1] as number;
        }
      }
      return [] as T[];
    }
    if (s.startsWith('UPDATE quick_collab_messages SET status = $1, reply_text = $2, mirrored_at = $3, claim_token = NULL, claim_expires_at = NULL, updated_at = $3')) {
      const row = messages.find(
        (r) => r.id === params[3]
          && r.target_server_id === params[4]
          && (r.status === params[5] || r.status === params[6])
          && r.mirrored_at == null
          && r.hop_count === 1,
      );
      if (!row) return [] as T[];
      row.status = params[0] as string;
      row.reply_text = params[1] as string;
      row.mirrored_at = params[2] as number;
      row.claim_token = null;
      row.claim_expires_at = null;
      row.updated_at = params[2] as number;
      return [row] as T[];
    }
    return [] as T[];
  };

  const db = {
    query: runQuery,
    queryOne: async <T = Record<string, unknown>>(sql: string, params?: unknown[]) => (await runQuery<T>(sql, params))[0] ?? null,
    execute: async (sql: string, params?: unknown[]) => {
      await runQuery(sql, params);
      return { rowCount: 1 };
    },
    transaction: async <T>(fn: (tx: Database) => Promise<T>) => fn(db as unknown as Database),
  } as unknown as Database;

  return { db, servers, sessions, subSessions, agents, messages, threads, sessionShares, subSessionShares };
}

describe('Quick-Collab @Agent server routes', () => {
  const JWT_KEY = 'test-quick-collab-jwt-key-32-chars-minimum!';
  const now = 1_750_000_000_000;
  let fake: ReturnType<typeof createFakeQuickCollabDb>;
  let app: ReturnType<typeof buildApp>;
  let user1Jwt = '';
  let user2Jwt = '';
  let framesByServer: Map<string, Array<Record<string, unknown>>>;
  let broadcastsByServer: Map<string, Array<Record<string, unknown>>>;
  let connectedServers: Set<string>;
  let publishedNotifies: Array<Record<string, unknown>>;

  beforeEach(async () => {
    fake = createFakeQuickCollabDb();
    framesByServer = new Map();
    broadcastsByServer = new Map();
    connectedServers = new Set(['srv-1', 'srv-2']);
    publishedNotifies = [];

    fake.servers.push(
      {
        id: 'srv-1', node_id: null, user_id: 'u1', team_id: null, name: 'mini',
        token_hash: sha256Hex('tok-srv-1'), node_role: 'full', revoked_at: null,
        status: 'online', last_heartbeat_at: now,
      },
      {
        id: 'srv-2', node_id: null, user_id: 'u1', team_id: null, name: 'linux',
        token_hash: sha256Hex('tok-srv-2'), node_role: 'full', revoked_at: null,
        status: 'online', last_heartbeat_at: now,
      },
      {
        id: 'srv-offline', node_id: null, user_id: 'u1', team_id: null, name: 'dormant',
        token_hash: sha256Hex('tok-srv-off'), node_role: 'full', revoked_at: null,
        status: 'offline', last_heartbeat_at: now - 3_600_000,
      },
      {
        id: 'srv-other', node_id: null, user_id: 'u2', team_id: null, name: 'bob-box',
        token_hash: sha256Hex('tok-srv-other'), node_role: 'full', revoked_at: null,
        status: 'online', last_heartbeat_at: now,
      },
    );

    fake.sessions.push(
      { id: 'sess-cd', server_id: 'srv-1', name: 'deck_cd_brain', project_name: 'cd', label: 'CD Brain', role: 'brain', agent_type: 'claude-code', state: 'idle', created_at: 1 },
      { id: 'sess-ops', server_id: 'srv-1', name: 'deck_ops_brain', project_name: 'ops', label: 'Ops', role: 'brain', agent_type: 'codex-sdk', state: 'idle', created_at: 2 },
      { id: 'sess-rem', server_id: 'srv-2', name: 'deck_web_brain', project_name: 'web', label: 'Web', role: 'brain', agent_type: 'agy-sdk', state: 'idle', created_at: 3 },
      { id: 'sess-off', server_id: 'srv-offline', name: 'deck_bak_brain', project_name: 'bak', label: 'Bak', role: 'brain', agent_type: 'codex-sdk', state: 'stopped', created_at: 4 },
      { id: 'sess-u2', server_id: 'srv-other', name: 'deck_priv_brain', project_name: 'priv', label: 'Priv', role: 'brain', agent_type: 'claude-code', state: 'idle', created_at: 5 },
    );

    fake.subSessions.push(
      { id: 'sub1', server_id: 'srv-1', type: 'codex-sdk', label: 'Reviewer', parent_session: 'deck_cd_brain', closed_at: null, created_at: 1 },
      { id: 'subclosed', server_id: 'srv-1', type: 'codex-sdk', label: 'Closed', parent_session: 'deck_cd_brain', closed_at: now - 10, created_at: 2 },
      { id: 'subrem', server_id: 'srv-2', type: 'agy-sdk', label: 'QA', parent_session: 'deck_web_brain', closed_at: null, created_at: 3 },
      { id: 'subu2', server_id: 'srv-other', type: 'claude-code', label: 'SecretSub', parent_session: 'deck_priv_brain', closed_at: null, created_at: 4 },
    );

    __setQuickCollabRuntimeDepsForTests({
      getBridge: (serverId) => ({
        isDaemonConnected: () => connectedServers.has(serverId),
        trySendQuickCollabFrame: (frame: Record<string, unknown>) => {
          if (!connectedServers.has(serverId)) return false;
          const list = framesByServer.get(serverId) ?? [];
          list.push(frame);
          framesByServer.set(serverId, list);
          return true;
        },
        tryBroadcastToBrowsers: (payload: Record<string, unknown>) => {
          const list = broadcastsByServer.get(serverId) ?? [];
          list.push(payload);
          broadcastsByServer.set(serverId, list);
          return true;
        },
      }) as any,
      publishNotify: async (_db, input) => {
        publishedNotifies.push(input as unknown as Record<string, unknown>);
        return true;
      },
      now: () => now,
    });

    const env = { DB: fake.db, JWT_SIGNING_KEY: JWT_KEY, BOT_ENCRYPTION_KEY: '', NODE_ENV: 'test' } as unknown as Env;
    app = buildApp(env);
    user1Jwt = signJwt({ sub: 'u1', role: 'owner', type: 'web' }, JWT_KEY, 3600);
    user2Jwt = signJwt({ sub: 'u2', role: 'owner', type: 'web' }, JWT_KEY, 3600);
  });

  afterEach(() => {
    __clearQuickCollabFanInTimersForTests();
    __setQuickCollabRuntimeDepsForTests(null);
    vi.restoreAllMocks();
  });

  const userHeaders = (jwt: string) => ({
    'Content-Type': 'application/json',
    Authorization: `Bearer ${jwt}`,
  });

  const daemonHeaders = (serverId: string, token: string) => ({
    'Content-Type': 'application/json',
    [SERVER_ID_HEADER]: serverId,
    Authorization: `Bearer ${token}`,
  });

  it('manages CRUD, dynamically updates defaultName across renames, and broadcasts AGENTS_UPDATED', async () => {
    // Add remote sub-session with NULL customAlias
    const addRes = await app.request(`${QUICK_COLLAB_API_PATH}/agents`, {
      method: 'POST',
      headers: userHeaders(user1Jwt),
      body: JSON.stringify({
        hostServerId: 'srv-1',
        hostSessionKey: 'deck_cd_brain',
        targetServerId: 'srv-2',
        targetSessionKey: 'deck_sub_subrem',
      }),
    });
    expect(addRes.status).toBe(201);
    const added = (await addRes.json()) as any;
    expect(added.agent.defaultName).toBe('linux:Web:QA');
    expect(added.agent.effectiveAlias).toBe('linux:Web:QA');
    expect(broadcastsByServer.get('srv-1')?.[0]).toMatchObject({
      type: QUICK_COLLAB_WS_MSG.AGENTS_UPDATED,
      hostServerId: 'srv-1',
      hostSessionKey: 'deck_cd_brain',
      count: 1,
    });

    // Rename server, parent session, AND sub-session -> live defaultName & effectiveAlias update automatically!
    fake.servers.find((s) => s.id === 'srv-2')!.name = 'gpu-box';
    fake.sessions.find((s) => s.id === 'sess-rem')!.label = 'Frontend';
    fake.subSessions.find((s) => s.id === 'subrem')!.label = 'E2E';

    const listAfterRename = await app.request(
      `${QUICK_COLLAB_API_PATH}/agents?hostServerId=srv-1&hostSessionKey=deck_cd_brain`,
      { headers: userHeaders(user1Jwt) },
    );
    expect(listAfterRename.status).toBe(200);
    const renamedAgent = ((await listAfterRename.json()) as any).agents[0];
    expect(renamedAgent.defaultName).toBe('gpu-box:Frontend:E2E');
    expect(renamedAgent.effectiveAlias).toBe('gpu-box:Frontend:E2E');
    expect(renamedAgent.targetSessionKey).toBe('deck_sub_subrem');

    // Custom alias overrides; null resets back to live defaultName
    const patchCustom = await app.request(`${QUICK_COLLAB_API_PATH}/agents/${added.agent.id}`, {
      method: 'PATCH',
      headers: userHeaders(user1Jwt),
      body: JSON.stringify({ customAlias: 'e2e bot' }),
    });
    expect(((await patchCustom.json()) as any).agent.effectiveAlias).toBe('e2e-bot');

    const patchReset = await app.request(`${QUICK_COLLAB_API_PATH}/agents/${added.agent.id}`, {
      method: 'PATCH',
      headers: userHeaders(user1Jwt),
      body: JSON.stringify({ customAlias: null }),
    });
    expect(((await patchReset.json()) as any).agent.effectiveAlias).toBe('gpu-box:Frontend:E2E');

    // Cross-user delete rejected 404; owner delete succeeds & broadcasts count=0
    const badDel = await app.request(`${QUICK_COLLAB_API_PATH}/agents/${added.agent.id}`, {
      method: 'DELETE',
      headers: userHeaders(user2Jwt),
    });
    expect(badDel.status).toBe(404);

    const okDel = await app.request(`${QUICK_COLLAB_API_PATH}/agents/${added.agent.id}`, {
      method: 'DELETE',
      headers: userHeaders(user1Jwt),
    });
    expect(okDel.status).toBe(200);
    expect(broadcastsByServer.get('srv-1')?.at(-1)).toMatchObject({ count: 0 });
  });

  it('groups candidates into 3 authorized buckets and blocks unauthorized cross-user targets', async () => {
    const res = await app.request(
      `${QUICK_COLLAB_API_PATH}/candidates?hostServerId=srv-1&hostSessionKey=deck_cd_brain`,
      { headers: userHeaders(user1Jwt) },
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as any;
    expect(json.currentSubs.map((s: any) => s.sessionKey)).toEqual(['deck_sub_sub1']);
    expect(json.sameServer.map((s: any) => s.sessionKey)).toEqual(['deck_ops_brain']);
    expect(json.remoteServers.map((g: any) => g.serverId).sort()).toEqual(['srv-2', 'srv-offline']);
    // Closed sub-sessions and other user's server/sub never leak
    expect(JSON.stringify(json)).not.toContain('subclosed');
    expect(JSON.stringify(json)).not.toContain('srv-other');
    expect(JSON.stringify(json)).not.toContain('subu2');

    // Attempting to add another user's sub-session fails closed (404)
    const crossAdd = await app.request(`${QUICK_COLLAB_API_PATH}/agents`, {
      method: 'POST',
      headers: userHeaders(user1Jwt),
      body: JSON.stringify({
        hostServerId: 'srv-1',
        hostSessionKey: 'deck_cd_brain',
        targetServerId: 'srv-other',
        targetSessionKey: 'deck_sub_subu2',
      }),
    });
    expect([403, 404]).toContain(crossAdd.status);
  });

  it('excludes legacy deck_sub_* rows, unlabelled workers, and execution clones; preserves deck_submit_brain/deck_subject_brain; resolves nested & cyclic sub-sessions to root main sessions', async () => {
    fake.sessions.push(
      { id: 'sess-legacy-sub', server_id: 'srv-1', name: 'deck_sub_ag15', project_name: 'legacy', label: 'Ag15', role: 'brain', agent_type: 'codex-sdk', state: 'idle', created_at: 10 },
      { id: 'sess-legacy-worker', server_id: 'srv-1', name: 'deck_foo_w1', project_name: 'foo', label: null, role: 'w1', agent_type: 'claude-code', state: 'idle', created_at: 11 },
      { id: 'sess-submit', server_id: 'srv-1', name: 'deck_submit_brain', project_name: 'submit', label: 'Submit', role: 'brain', agent_type: 'codex-sdk', state: 'idle', created_at: 12 },
      { id: 'sess-subject', server_id: 'srv-1', name: 'deck_subject_brain', project_name: 'subject', label: 'Subject', role: 'brain', agent_type: 'claude-code', state: 'idle', created_at: 13 },
    );
    fake.subSessions.push(
      { id: 'clone1', server_id: 'srv-1', type: 'codex-sdk', label: 'EphemeralClone', parent_session: 'deck_cd_brain', closed_at: null, execution_clone_metadata: { kind: 'execution_clone', parentRunId: 'run-1' }, created_at: 10 },
      { id: 'grand_cd', server_id: 'srv-1', type: 'agy-sdk', label: 'GrandChildCD', parent_session: 'deck_sub_sub1', closed_at: null, created_at: 11 },
      { id: 'ops_child', server_id: 'srv-1', type: 'codex-sdk', label: 'OpsChild', parent_session: 'deck_ops_brain', closed_at: null, created_at: 12 },
      { id: 'ops_grand', server_id: 'srv-1', type: 'agy-sdk', label: 'OpsGrand', parent_session: 'deck_sub_ops_child', closed_at: null, created_at: 13 },
      { id: 'cyc_a', server_id: 'srv-1', type: 'codex-sdk', label: 'CycleA', parent_session: 'deck_sub_cyc_b', closed_at: null, created_at: 14 },
      { id: 'cyc_b', server_id: 'srv-1', type: 'codex-sdk', label: 'CycleB', parent_session: 'deck_sub_cyc_a', closed_at: null, created_at: 15 },
    );

    const res = await app.request(
      `${QUICK_COLLAB_API_PATH}/candidates?hostServerId=srv-1&hostSessionKey=deck_cd_brain`,
      { headers: userHeaders(user1Jwt) },
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as any;
    const allKeys = [
      ...json.currentSubs.map((s: any) => s.sessionKey),
      ...json.sameServer.map((s: any) => s.sessionKey),
    ];
    expect(allKeys).not.toContain('deck_sub_ag15');
    expect(allKeys).not.toContain('deck_foo_w1');
    expect(allKeys).not.toContain('deck_sub_clone1');
    expect(json.currentSubs.map((s: any) => s.sessionKey)).toEqual(['deck_sub_sub1', 'deck_sub_grand_cd']);
    expect(json.currentSubs.every((s: any) => s.parentSession === 'deck_cd_brain')).toBe(true);

    const sameMains = json.sameServer.filter((s: any) => s.kind === 'main');
    expect(sameMains.map((s: any) => s.sessionKey)).toEqual(['deck_ops_brain', 'deck_submit_brain', 'deck_subject_brain']);
    const opsGrand = json.sameServer.find((s: any) => s.sessionKey === 'deck_sub_ops_grand');
    expect(opsGrand).toMatchObject({ kind: 'sub', parentSession: 'deck_ops_brain' });
    expect(json.sameServer.find((s: any) => s.sessionKey === 'deck_sub_cyc_a')).toMatchObject({ kind: 'sub', parentSession: 'deck_sub_cyc_b' });
    expect(json.sameServer.find((s: any) => s.sessionKey === 'deck_sub_cyc_b')).toMatchObject({ kind: 'sub', parentSession: 'deck_sub_cyc_a' });

    // Adding deck_submit_brain keeps missing: false in GET /agents (never filtered out by LIKE '_' wildcard)
    const addSubmit = await app.request(`${QUICK_COLLAB_API_PATH}/agents`, {
      method: 'POST',
      headers: userHeaders(user1Jwt),
      body: JSON.stringify({
        hostServerId: 'srv-1',
        hostSessionKey: 'deck_cd_brain',
        targetServerId: 'srv-1',
        targetSessionKey: 'deck_submit_brain',
      }),
    });
    expect(addSubmit.status).toBe(201);
    const addSubmitJson = (await addSubmit.json()) as any;
    expect(addSubmitJson.agent).toMatchObject({ targetSessionKey: 'deck_submit_brain', missing: false });

    const listSubmit = await app.request(
      `${QUICK_COLLAB_API_PATH}/agents?hostServerId=srv-1&hostSessionKey=deck_cd_brain`,
      { headers: userHeaders(user1Jwt) },
    );
    expect(listSubmit.status).toBe(200);
    const listSubmitJson = (await listSubmit.json()) as any;
    expect(listSubmitJson.agents.find((a: any) => a.targetSessionKey === 'deck_submit_brain')).toMatchObject({ missing: false });

    // Host itself is a sub-session: its own descendants stay in currentSubs and its root main stays visible in sameServer
    const subHostRes = await app.request(
      `${QUICK_COLLAB_API_PATH}/candidates?hostServerId=srv-1&hostSessionKey=deck_sub_sub1`,
      { headers: userHeaders(user1Jwt) },
    );
    expect(subHostRes.status).toBe(200);
    const subHostJson = (await subHostRes.json()) as any;
    expect(subHostJson.currentSubs.map((s: any) => s.sessionKey)).toEqual(['deck_sub_grand_cd']);
    expect(subHostJson.sameServer.filter((s: any) => s.kind === 'main').map((s: any) => s.sessionKey)).toContain('deck_cd_brain');
    expect(subHostJson.sameServer.map((s: any) => s.sessionKey)).not.toContain('deck_sub_sub1');
    expect(subHostJson.currentSubs.map((s: any) => s.sessionKey)).not.toContain('deck_sub_sub1');
  });

  it('supports direct sub-session participant shares without leaking parent metadata, and enforces unified ancestor-chain auth for nested shared subs', async () => {
    // 1. Direct sub-session participant share ONLY (no server/main share on srv-other)
    fake.subSessionShares.push({
      id: 'subsh-1', server_id: 'srv-other', sub_session_id: 'subu2', target_user_id: 'u1',
      role: 'participant', created_by: 'u2', created_at: now, updated_at: now, expires_at: null, revoked_at: null,
    });
    // Also add a viewer-only share on another sub-session & a controlled node with a sub share
    fake.subSessions.push(
      { id: 'subu2_view', server_id: 'srv-other', type: 'claude-code', label: 'ViewerOnlySub', parent_session: 'deck_priv_brain', closed_at: null, created_at: 20 },
      { id: 'subu2_deep', server_id: 'srv-other', type: 'codex-sdk', label: 'DeepChild', parent_session: 'deck_sub_subu2', closed_at: null, created_at: 21 },
    );
    fake.subSessionShares.push({
      id: 'subsh-view', server_id: 'srv-other', sub_session_id: 'subu2_view', target_user_id: 'u1',
      role: 'viewer', created_by: 'u2', created_at: now, updated_at: now, expires_at: null, revoked_at: null,
    });
    fake.servers.push({
      id: 'srv-ctrl', node_id: 'node-ctrl', user_id: 'u2', team_id: null, name: 'ctrl-box',
      token_hash: sha256Hex('tok-srv-ctrl'), node_role: 'controlled', revoked_at: null,
      status: 'online', last_heartbeat_at: now,
    });
    fake.subSessions.push({
      id: 'sub_ctrl', server_id: 'srv-ctrl', type: 'codex-sdk', label: 'CtrlSub', parent_session: 'deck_ctrl_brain', closed_at: null, created_at: 22,
    });
    fake.subSessionShares.push({
      id: 'subsh-ctrl', server_id: 'srv-ctrl', sub_session_id: 'sub_ctrl', target_user_id: 'u1',
      role: 'participant', created_by: 'u2', created_at: now, updated_at: now, expires_at: null, revoked_at: null,
    });

    const candOnly = await app.request(
      `${QUICK_COLLAB_API_PATH}/candidates?hostServerId=srv-1&hostSessionKey=deck_cd_brain`,
      { headers: userHeaders(user1Jwt) },
    );
    expect(candOnly.status).toBe(200);
    const candOnlyJson = (await candOnly.json()) as any;
    expect(candOnlyJson.remoteServers.some((r: any) => r.serverId === 'srv-ctrl')).toBe(false);
    const otherOnly = candOnlyJson.remoteServers.find((r: any) => r.serverId === 'srv-other');
    expect(otherOnly).toBeTruthy();
    expect(otherOnly.sessions.map((s: any) => s.sessionKey)).toEqual(['deck_sub_subu2']);
    expect(otherOnly.sessions[0]).toMatchObject({
      kind: 'sub',
      parentSession: null,
      sessionLabel: null,
      projectName: null,
      state: null,
    });

    const addDirect = await app.request(`${QUICK_COLLAB_API_PATH}/agents`, {
      method: 'POST',
      headers: userHeaders(user1Jwt),
      body: JSON.stringify({
        hostServerId: 'srv-1',
        hostSessionKey: 'deck_cd_brain',
        targetServerId: 'srv-other',
        targetSessionKey: 'deck_sub_subu2',
      }),
    });
    expect(addDirect.status).toBe(201);
    const addDirectJson = (await addDirect.json()) as any;
    expect(addDirectJson.agent).toMatchObject({
      targetSessionKey: 'deck_sub_subu2',
      missing: false,
      parentSession: null,
      sessionLabel: null,
      projectName: null,
      state: null,
    });

    // Viewer-only sub, unshared main, and controlled-node sub remain forbidden
    expect((await app.request(`${QUICK_COLLAB_API_PATH}/agents`, {
      method: 'POST',
      headers: userHeaders(user1Jwt),
      body: JSON.stringify({ hostServerId: 'srv-1', hostSessionKey: 'deck_cd_brain', targetServerId: 'srv-other', targetSessionKey: 'deck_sub_subu2_view' }),
    })).status).toBe(403);
    expect((await app.request(`${QUICK_COLLAB_API_PATH}/agents`, {
      method: 'POST',
      headers: userHeaders(user1Jwt),
      body: JSON.stringify({ hostServerId: 'srv-1', hostSessionKey: 'deck_cd_brain', targetServerId: 'srv-other', targetSessionKey: 'deck_priv_brain' }),
    })).status).toBe(403);
    expect((await app.request(`${QUICK_COLLAB_API_PATH}/agents`, {
      method: 'POST',
      headers: userHeaders(user1Jwt),
      body: JSON.stringify({ hostServerId: 'srv-1', hostSessionKey: 'deck_cd_brain', targetServerId: 'srv-ctrl', targetSessionKey: 'deck_sub_sub_ctrl' }),
    })).status).toBe(403);

    // 2. Granting an UNRELATED main share (deck_public_brain) must STILL NOT leak deck_priv_brain metadata
    fake.sessions.push({
      id: 'sess-u2-pub', server_id: 'srv-other', name: 'deck_public_brain', project_name: 'pub',
      label: 'Public', role: 'brain', agent_type: 'claude-code', state: 'idle', created_at: 30,
    });
    fake.sessionShares.push({
      id: 'sh-pub', server_id: 'srv-other', session_name: 'deck_public_brain', target_user_id: 'u1',
      role: 'participant', created_by: 'u2', created_at: now, updated_at: now, expires_at: null, revoked_at: null,
    });
    const reAddDirect = await app.request(`${QUICK_COLLAB_API_PATH}/agents`, {
      method: 'POST',
      headers: userHeaders(user1Jwt),
      body: JSON.stringify({
        hostServerId: 'srv-1',
        hostSessionKey: 'deck_cd_brain',
        targetServerId: 'srv-other',
        targetSessionKey: 'deck_sub_subu2',
        customAlias: 'helper',
      }),
    });
    expect(reAddDirect.status).toBe(200);
    expect(((await reAddDirect.json()) as any).agent).toMatchObject({
      targetSessionKey: 'deck_sub_subu2',
      missing: false,
      parentSession: null,
      sessionLabel: null,
      projectName: null,
      state: null,
    });

    // Revoke direct sub-session share -> disappears from candidates, flips to missing, re-add 403
    fake.subSessionShares[0]!.revoked_at = now;
    const afterRevokeCand = await (await app.request(
      `${QUICK_COLLAB_API_PATH}/candidates?hostServerId=srv-1&hostSessionKey=deck_cd_brain`,
      { headers: userHeaders(user1Jwt) },
    )).json() as any;
    const otherAfterRevoke = afterRevokeCand.remoteServers.find((r: any) => r.serverId === 'srv-other');
    expect(otherAfterRevoke.sessions.map((s: any) => s.sessionKey)).toEqual(['deck_public_brain']);
    const afterRevokeList = await (await app.request(
      `${QUICK_COLLAB_API_PATH}/agents?hostServerId=srv-1&hostSessionKey=deck_cd_brain`,
      { headers: userHeaders(user1Jwt) },
    )).json() as any;
    expect(afterRevokeList.agents.find((a: any) => a.targetSessionKey === 'deck_sub_subu2')).toMatchObject({
      missing: true,
      parentSession: null,
      sessionLabel: null,
      projectName: null,
    });
    expect((await app.request(`${QUICK_COLLAB_API_PATH}/agents`, {
      method: 'POST',
      headers: userHeaders(user1Jwt),
      body: JSON.stringify({ hostServerId: 'srv-1', hostSessionKey: 'deck_cd_brain', targetServerId: 'srv-other', targetSessionKey: 'deck_sub_subu2' }),
    })).status).toBe(403);

    // 3. Root main participant share ONLY on deck_priv_brain authorizes grandchild deck_sub_subu2_deep -> deck_sub_subu2 -> deck_priv_brain
    fake.sessionShares.push({
      id: 'sh-priv', server_id: 'srv-other', session_name: 'deck_priv_brain', target_user_id: 'u1',
      role: 'participant', created_by: 'u2', created_at: now, updated_at: now, expires_at: null, revoked_at: null,
    });
    const deepCandJson = await (await app.request(
      `${QUICK_COLLAB_API_PATH}/candidates?hostServerId=srv-1&hostSessionKey=deck_cd_brain`,
      { headers: userHeaders(user1Jwt) },
    )).json() as any;
    const otherWithPriv = deepCandJson.remoteServers.find((r: any) => r.serverId === 'srv-other');
    expect(otherWithPriv.sessions.find((s: any) => s.sessionKey === 'deck_sub_subu2_deep')).toMatchObject({
      kind: 'sub',
      parentSession: 'deck_priv_brain',
      sessionLabel: 'Priv',
      projectName: 'priv',
    });

    const addDeep = await app.request(`${QUICK_COLLAB_API_PATH}/agents`, {
      method: 'POST',
      headers: userHeaders(user1Jwt),
      body: JSON.stringify({
        hostServerId: 'srv-1',
        hostSessionKey: 'deck_cd_brain',
        targetServerId: 'srv-other',
        targetSessionKey: 'deck_sub_subu2_deep',
      }),
    });
    expect(addDeep.status).toBe(201);
    expect(((await addDeep.json()) as any).agent).toMatchObject({
      targetSessionKey: 'deck_sub_subu2_deep',
      missing: false,
      parentSession: 'deck_priv_brain',
      sessionLabel: 'Priv',
      projectName: 'priv',
    });

    const listDeep = await (await app.request(
      `${QUICK_COLLAB_API_PATH}/agents?hostServerId=srv-1&hostSessionKey=deck_cd_brain`,
      { headers: userHeaders(user1Jwt) },
    )).json() as any;
    expect(listDeep.agents.find((a: any) => a.targetSessionKey === 'deck_sub_subu2_deep')).toMatchObject({
      missing: false,
      parentSession: 'deck_priv_brain',
      sessionLabel: 'Priv',
    });

    // Closing intermediate ancestor breaks root inheritance consistently across discovery, add, and list
    const midSub = fake.subSessions.find((s) => s.id === 'subu2')!;
    midSub.closed_at = now;
    const afterMidCloseList = await (await app.request(
      `${QUICK_COLLAB_API_PATH}/agents?hostServerId=srv-1&hostSessionKey=deck_cd_brain`,
      { headers: userHeaders(user1Jwt) },
    )).json() as any;
    expect(afterMidCloseList.agents.find((a: any) => a.targetSessionKey === 'deck_sub_subu2_deep')).toMatchObject({
      missing: true,
      parentSession: null,
      sessionLabel: null,
    });
    expect((await app.request(`${QUICK_COLLAB_API_PATH}/agents`, {
      method: 'POST',
      headers: userHeaders(user1Jwt),
      body: JSON.stringify({ hostServerId: 'srv-1', hostSessionKey: 'deck_cd_brain', targetServerId: 'srv-other', targetSessionKey: 'deck_sub_subu2_deep' }),
    })).status).toBe(403);

    // Reopen midSub, then revoke root main share -> deep flips back to missing & 403
    midSub.closed_at = null;
    fake.sessionShares.find((s) => s.id === 'sh-priv')!.revoked_at = now;
    const afterRootRevoke = await (await app.request(
      `${QUICK_COLLAB_API_PATH}/agents?hostServerId=srv-1&hostSessionKey=deck_cd_brain`,
      { headers: userHeaders(user1Jwt) },
    )).json() as any;
    expect(afterRootRevoke.agents.find((a: any) => a.targetSessionKey === 'deck_sub_subu2_deep')).toMatchObject({
      missing: true,
      parentSession: null,
      sessionLabel: null,
    });
    expect((await app.request(`${QUICK_COLLAB_API_PATH}/agents`, {
      method: 'POST',
      headers: userHeaders(user1Jwt),
      body: JSON.stringify({ hostServerId: 'srv-1', hostSessionKey: 'deck_cd_brain', targetServerId: 'srv-other', targetSessionKey: 'deck_sub_subu2_deep' }),
    })).status).toBe(403);
  });

  it('dispatches multi-target send (sub + same-server + remote + offline), emits canonical outbound markers, and enforces strict 1-hop mirror-reply', async () => {
    // Unauthorized target in batch rejects ENTIRE send before dispatching anything
    const badSend = await app.request(`${QUICK_COLLAB_API_PATH}/send?serverId=srv-1`, {
      method: 'POST',
      headers: userHeaders(user1Jwt),
      body: JSON.stringify({
        hostServerId: 'srv-1',
        hostSessionKey: 'deck_cd_brain',
        body: 'hi',
        targets: [
          { serverId: 'srv-1', sessionKey: 'deck_sub_sub1', alias: 'rev' },
          { serverId: 'srv-other', sessionKey: 'deck_priv_brain', alias: 'bob' },
        ],
      }),
    });
    expect([403, 404]).toContain(badSend.status);
    expect(fake.messages).toHaveLength(0);

    // Valid multi-target send: local sub + remote sub + offline main
    const sendRes = await app.request(`${QUICK_COLLAB_API_PATH}/send?serverId=srv-1`, {
      method: 'POST',
      headers: userHeaders(user1Jwt),
      body: JSON.stringify({
        hostServerId: 'srv-1',
        hostSessionKey: 'deck_cd_brain',
        body: 'status please',
        targets: [
          { serverId: 'srv-1', sessionKey: 'deck_sub_sub1', alias: 'rev' },
          { serverId: 'srv-2', sessionKey: 'deck_sub_subrem', alias: 'qa' },
          { serverId: 'srv-offline', sessionKey: 'deck_bak_brain', alias: 'bak' },
        ],
      }),
    });
    expect(sendRes.status).toBe(200);
    const sendJson = (await sendRes.json()) as any;
    expect(sendJson.results.map((r: any) => r.status)).toEqual(['delivered', 'delivered', 'queued']);

    // Outbound host frame carries canonical clickable capsule markers
    const outFrame = framesByServer.get('srv-1')?.find((f) => f.type === QUICK_COLLAB_WS_MSG.OUTBOUND) as any;
    expect(outFrame).toBeTruthy();
    expect(outFrame.payload.displayText).toContain('@(srv-1/deck_sub_sub1)-(rev)');
    expect(outFrame.payload.displayText).toContain('@(srv-2/deck_sub_subrem)-(qa)');

    // Offline daemon drains pending on reconnect
    const pendingRes = await app.request(`${QUICK_COLLAB_API_PATH}/pending`, {
      headers: daemonHeaders('srv-offline', 'tok-srv-off'),
    });
    expect(pendingRes.status).toBe(200);
    const pendingJson = (await pendingRes.json()) as any;
    expect(pendingJson.messages).toHaveLength(1);
    expect(pendingJson.messages[0].targetSessionKey).toBe('deck_bak_brain');

    const qaResult = sendJson.results[1];
    // Forged mirror-reply claiming another server identity -> 403 MIRROR_FORBIDDEN
    const mismatchMirror = await app.request(`${QUICK_COLLAB_API_PATH}/mirror-reply`, {
      method: 'POST',
      headers: daemonHeaders('srv-1', 'tok-srv-1'),
      body: JSON.stringify({
        messageId: qaResult.messageId,
        correlationId: sendJson.correlationId,
        originServerId: 'srv-1',
        originSessionKey: 'deck_cd_brain',
        fromServerId: 'srv-2',
        fromSessionKey: 'deck_sub_subrem',
        replyText: 'spoofed',
        hopCount: 1,
      }),
    });
    expect(mismatchMirror.status).toBe(403);
    expect(await mismatchMirror.json()).toMatchObject({ error: QUICK_COLLAB_ERRORS.MIRROR_FORBIDDEN });

    // Wrong authenticated server trying to mirror another target's message -> 404
    const forgedMirror = await app.request(`${QUICK_COLLAB_API_PATH}/mirror-reply`, {
      method: 'POST',
      headers: daemonHeaders('srv-1', 'tok-srv-1'),
      body: JSON.stringify({
        messageId: qaResult.messageId,
        correlationId: sendJson.correlationId,
        originServerId: 'srv-1',
        originSessionKey: 'deck_cd_brain',
        fromServerId: 'srv-1',
        fromSessionKey: 'deck_sub_subrem',
        replyText: 'forged',
        hopCount: 1,
      }),
    });
    expect(forgedMirror.status).toBe(404); // server-scoped match fails closed

    // hopCount=2 rejected 400
    const hop2 = await app.request(`${QUICK_COLLAB_API_PATH}/mirror-reply`, {
      method: 'POST',
      headers: daemonHeaders('srv-2', 'tok-srv-2'),
      body: JSON.stringify({
        messageId: qaResult.messageId,
        correlationId: sendJson.correlationId,
        originServerId: 'srv-1',
        originSessionKey: 'deck_cd_brain',
        fromServerId: 'srv-2',
        fromSessionKey: 'deck_sub_subrem',
        replyText: 'loop',
        hopCount: 2,
      }),
    });
    expect(hop2.status).toBe(400);

    // Valid 1-hop mirror reply delivers MIRROR_REPLY frame to origin; second replay returns 409!
    const okMirror = await app.request(`${QUICK_COLLAB_API_PATH}/mirror-reply`, {
      method: 'POST',
      headers: daemonHeaders('srv-2', 'tok-srv-2'),
      body: JSON.stringify({
        messageId: qaResult.messageId,
        correlationId: sendJson.correlationId,
        originServerId: 'srv-1',
        originSessionKey: 'deck_cd_brain',
        fromServerId: 'srv-2',
        fromSessionKey: 'deck_sub_subrem',
        replyText: 'QA all green',
        hopCount: 1,
      }),
    });
    expect(okMirror.status).toBe(200);
    const mirrorFrame = framesByServer.get('srv-1')?.find((f) => f.type === QUICK_COLLAB_WS_MSG.MIRROR_REPLY) as any;
    expect(mirrorFrame.payload.replyText).toBe('QA all green');

    // Exact same auth binding + exact same saved replyText returns idempotent 200 without duplicating WS frames.
    const countBeforeReplay = (framesByServer.get('srv-1') ?? []).filter((f) => f.type === QUICK_COLLAB_WS_MSG.MIRROR_REPLY).length;
    const replayMirror = await app.request(`${QUICK_COLLAB_API_PATH}/mirror-reply`, {
      method: 'POST',
      headers: daemonHeaders('srv-2', 'tok-srv-2'),
      body: JSON.stringify({
        messageId: qaResult.messageId,
        correlationId: sendJson.correlationId,
        originServerId: 'srv-1',
        originSessionKey: 'deck_cd_brain',
        fromServerId: 'srv-2',
        fromSessionKey: 'deck_sub_subrem',
        replyText: 'QA all green',
        hopCount: 1,
      }),
    });
    expect(replayMirror.status).toBe(200);
    expect(await replayMirror.json()).toMatchObject({ ok: true, deduplicated: true, messageId: qaResult.messageId });
    expect((framesByServer.get('srv-1') ?? []).filter((f) => f.type === QUICK_COLLAB_WS_MSG.MIRROR_REPLY)).toHaveLength(countBeforeReplay);

    // Conflicting replyText still rejects with 409 MIRROR_ALREADY_USED.
    const dupMirror = await app.request(`${QUICK_COLLAB_API_PATH}/mirror-reply`, {
      method: 'POST',
      headers: daemonHeaders('srv-2', 'tok-srv-2'),
      body: JSON.stringify({
        messageId: qaResult.messageId,
        correlationId: sendJson.correlationId,
        originServerId: 'srv-1',
        originSessionKey: 'deck_cd_brain',
        fromServerId: 'srv-2',
        fromSessionKey: 'deck_sub_subrem',
        replyText: 'duplicate',
        hopCount: 1,
      }),
    });
    expect(dupMirror.status).toBe(409);
  });

  it('supports daemon-authenticated MCP list/add/remove with own-sub direct pass, live WS broadcast, and denies unauthorized pulls', async () => {
    // Own sub-session succeeds directly via /mcp/add (Tier 1) and broadcasts.
    const addRes = await app.request(`${QUICK_COLLAB_API_PATH}/mcp/add`, {
      method: 'POST',
      headers: daemonHeaders('srv-1', 'tok-srv-1'),
      body: JSON.stringify({
        hostSessionKey: 'deck_cd_brain',
        targetServerId: 'srv-1',
        targetSessionKey: 'deck_sub_sub1',
        customAlias: 'own-bot',
      }),
    });
    expect(addRes.status).toBe(200);
    const addJson = (await addRes.json()) as any;
    expect(addJson.count).toBe(1);
    expect(broadcastsByServer.get('srv-1')?.at(-1)).toMatchObject({
      type: QUICK_COLLAB_WS_MSG.AGENTS_UPDATED,
      count: 1,
    });

    // Unauthorized target denied (403/404, zero existence leak)
    const denyAdd = await app.request(`${QUICK_COLLAB_API_PATH}/mcp/add`, {
      method: 'POST',
      headers: daemonHeaders('srv-1', 'tok-srv-1'),
      body: JSON.stringify({
        hostSessionKey: 'deck_cd_brain',
        targetServerId: 'srv-other',
        targetSessionKey: 'deck_priv_brain',
      }),
    });
    expect([403, 404]).toContain(denyAdd.status);

    // /mcp/list with candidates defaults to own subs + same-project mains only.
    const listDefaultRes = await app.request(`${QUICK_COLLAB_API_PATH}/mcp/list`, {
      method: 'POST',
      headers: daemonHeaders('srv-1', 'tok-srv-1'),
      body: JSON.stringify({ hostSessionKey: 'deck_cd_brain', includeCandidates: true }),
    });
    expect(listDefaultRes.status).toBe(200);
    const listDefaultJson = (await listDefaultRes.json()) as any;
    expect(listDefaultJson.agents).toHaveLength(1);
    expect(listDefaultJson.candidates.currentSubs).toHaveLength(1);
    expect(listDefaultJson.candidates.sameServer.some((s: any) => s.sessionKey === 'deck_ops_brain')).toBe(false);

    // /mcp/list with includeExternal=true exposes external candidates for approval requests.
    const listExtRes = await app.request(`${QUICK_COLLAB_API_PATH}/mcp/list`, {
      method: 'POST',
      headers: daemonHeaders('srv-1', 'tok-srv-1'),
      body: JSON.stringify({ hostSessionKey: 'deck_cd_brain', includeCandidates: true, includeExternal: true }),
    });
    expect(listExtRes.status).toBe(200);
    const listExtJson = (await listExtRes.json()) as any;
    expect(listExtJson.candidates.sameServer.some((s: any) => s.sessionKey === 'deck_ops_brain')).toBe(true);

    // Cross-window isolation: removing from deck_ops_brain cannot remove deck_cd_brain's entry
    const wrongWindowRm = await app.request(`${QUICK_COLLAB_API_PATH}/mcp/remove`, {
      method: 'POST',
      headers: daemonHeaders('srv-1', 'tok-srv-1'),
      body: JSON.stringify({ hostSessionKey: 'deck_ops_brain', agentId: addJson.agent.id }),
    });
    expect(wrongWindowRm.status).toBe(404);

    // Remove by alias succeeds on own window & broadcasts count=0
    const rmOk = await app.request(`${QUICK_COLLAB_API_PATH}/mcp/remove`, {
      method: 'POST',
      headers: daemonHeaders('srv-1', 'tok-srv-1'),
      body: JSON.stringify({ hostSessionKey: 'deck_cd_brain', alias: 'own-bot' }),
    });
    expect(rmOk.status).toBe(200);
    expect((await rmOk.json()) as any).toMatchObject({ ok: true, count: 0 });
    expect(broadcastsByServer.get('srv-1')?.at(-1)).toMatchObject({ count: 0 });
  });

  it('enforces MAX_AGENTS_PER_WINDOW cap cleanly', async () => {
    for (let i = 0; i < QUICK_COLLAB_LIMITS.MAX_AGENTS_PER_WINDOW; i += 1) {
      fake.agents.push({
        id: `qca_seed_${i}`,
        user_id: 'u1',
        host_server_id: 'srv-1',
        host_session_key: 'deck_cd_brain',
        target_server_id: 'srv-1',
        target_session_key: `deck_extra_${i}`,
        target_session_id: null,
        target_kind: 'main',
        custom_alias: null,
        sort_order: i,
        created_at: now,
        updated_at: now,
      });
    }
    const overRes = await app.request(`${QUICK_COLLAB_API_PATH}/agents`, {
      method: 'POST',
      headers: userHeaders(user1Jwt),
      body: JSON.stringify({
        hostServerId: 'srv-1',
        hostSessionKey: 'deck_cd_brain',
        targetServerId: 'srv-1',
        targetSessionKey: 'deck_sub_sub1',
      }),
    });
    expect(overRes.status).toBe(400);
    expect(await overRes.json()).toMatchObject({ error: QUICK_COLLAB_ERRORS.LIMIT_EXCEEDED });
  });

  it('re-validates session-level share revocation on directory enrichment and pending delivery while keeping sibling shares intact (P0 #4)', async () => {
    // Give u2 a second session on srv-other; share BOTH sessions with u1 as participant
    fake.sessions.push({
      id: 'sess-u2-b', server_id: 'srv-other', name: 'deck_priv_b', project_name: 'priv-b',
      label: 'PrivB', role: 'brain', agent_type: 'codex-sdk', state: 'idle', created_at: 6,
    });
    fake.sessionShares.push(
      {
        id: 'sh-a', server_id: 'srv-other', session_name: 'deck_priv_brain', target_user_id: 'u1',
        role: 'participant', created_by: 'u2', created_at: now, updated_at: now, expires_at: null, revoked_at: null,
      },
      {
        id: 'sh-b', server_id: 'srv-other', session_name: 'deck_priv_b', target_user_id: 'u1',
        role: 'participant', created_by: 'u2', created_at: now, updated_at: now, expires_at: null, revoked_at: null,
      },
    );

    // Pin both shared sessions
    expect((await app.request(`${QUICK_COLLAB_API_PATH}/agents`, {
      method: 'POST', headers: userHeaders(user1Jwt),
      body: JSON.stringify({ hostServerId: 'srv-1', hostSessionKey: 'deck_cd_brain', targetServerId: 'srv-other', targetSessionKey: 'deck_priv_brain' }),
    })).status).toBe(201);
    expect((await app.request(`${QUICK_COLLAB_API_PATH}/agents`, {
      method: 'POST', headers: userHeaders(user1Jwt),
      body: JSON.stringify({ hostServerId: 'srv-1', hostSessionKey: 'deck_cd_brain', targetServerId: 'srv-other', targetSessionKey: 'deck_priv_b' }),
    })).status).toBe(201);

    // Queue pending messages to both while srv-other is offline
    connectedServers.delete('srv-other');
    const sendBoth = await app.request(`${QUICK_COLLAB_API_PATH}/send?serverId=srv-1`, {
      method: 'POST', headers: userHeaders(user1Jwt),
      body: JSON.stringify({
        hostServerId: 'srv-1', hostSessionKey: 'deck_cd_brain', body: 'check',
        targets: [
          { serverId: 'srv-other', sessionKey: 'deck_priv_brain', alias: 'a' },
          { serverId: 'srv-other', sessionKey: 'deck_priv_b', alias: 'b' },
        ],
      }),
    });
    expect(sendBoth.status).toBe(200);

    // Revoke ONLY deck_priv_brain share while keeping deck_priv_b active!
    fake.sessionShares.find((s) => s.id === 'sh-a')!.revoked_at = now;

    // Directory enrichment MUST mark deck_priv_brain missing & scrub metadata, while deck_priv_b stays live
    const dirRes = await app.request(
      `${QUICK_COLLAB_API_PATH}/agents?hostServerId=srv-1&hostSessionKey=deck_cd_brain`,
      { headers: userHeaders(user1Jwt) },
    );
    expect(dirRes.status).toBe(200);
    const list = ((await dirRes.json()) as any).agents as any[];
    const revoked = list.find((a) => a.targetSessionKey === 'deck_priv_brain');
    const kept = list.find((a) => a.targetSessionKey === 'deck_priv_b');
    expect(revoked.missing).toBe(true);
    expect(revoked.sessionLabel).toBeNull();
    expect(revoked.projectName).toBeNull();
    expect(revoked.state).toBeNull();
    expect(revoked.agentType).toBeNull();
    expect(kept.missing).toBe(false);
    expect(kept.sessionLabel).toBe('PrivB');

    // Pending drain MUST drop revoked message (mark expired) and deliver ONLY deck_priv_b
    const pendingRes = await app.request(`${QUICK_COLLAB_API_PATH}/pending`, {
      headers: daemonHeaders('srv-other', 'tok-srv-other'),
    });
    expect(pendingRes.status).toBe(200);
    const pendingJson = (await pendingRes.json()) as any;
    expect(pendingJson.messages.map((m: any) => m.targetSessionKey)).toEqual(['deck_priv_b']);
    expect(fake.messages.find((m) => m.target_session_key === 'deck_priv_brain')?.status).toBe('expired');
  });

  it('persists mirrored replies for offline origin windows, redelivers via /pending, clears via /mirror-ack, and supports /mcp/send to remote sub-sessions (P0 #2/#3/#5)', async () => {
    // 1. MCP send to remote sub-session succeeds and delivers to srv-2
    const mcpSendRes = await app.request(`${QUICK_COLLAB_API_PATH}/mcp/send`, {
      method: 'POST', headers: daemonHeaders('srv-1', 'tok-srv-1'),
      body: JSON.stringify({
        hostSessionKey: 'deck_cd_brain',
        targetServerId: 'srv-2',
        targetSessionKey: 'deck_sub_subrem',
        message: 'run targeted check',
      }),
    });
    expect(mcpSendRes.status).toBe(200);
    const mcpSendJson = (await mcpSendRes.json()) as any;
    expect(mcpSendJson.deliveryStatus).toBe('delivered');

    // Unauthorized MCP send rejected
    const badMcpSend = await app.request(`${QUICK_COLLAB_API_PATH}/mcp/send`, {
      method: 'POST', headers: daemonHeaders('srv-1', 'tok-srv-1'),
      body: JSON.stringify({
        hostSessionKey: 'deck_cd_brain',
        targetServerId: 'srv-other',
        targetSessionKey: 'deck_priv_brain',
        message: 'no access',
      }),
    });
    expect([403, 404]).toContain(badMcpSend.status);

    // 2. Origin srv-1 goes OFFLINE before srv-2 posts its 1-hop mirror reply
    connectedServers.delete('srv-1');
    const mirrorRes = await app.request(`${QUICK_COLLAB_API_PATH}/mirror-reply`, {
      method: 'POST', headers: daemonHeaders('srv-2', 'tok-srv-2'),
      body: JSON.stringify({
        messageId: mcpSendJson.messageId,
        correlationId: mcpSendJson.correlationId,
        originServerId: 'srv-1',
        originSessionKey: 'deck_cd_brain',
        fromServerId: 'srv-2',
        fromSessionKey: 'deck_sub_subrem',
        replyText: 'checks green while you were offline',
        hopCount: 1,
      }),
    });
    expect(mirrorRes.status).toBe(200);
    expect((await mirrorRes.json()) as any).toMatchObject({ ok: true, deliveredLocally: false });

    // 3. Origin srv-1 reconnects and pulls /pending -> receives unacked mirrorReply
    const drain1 = await app.request(`${QUICK_COLLAB_API_PATH}/pending?limit=1`, {
      headers: daemonHeaders('srv-1', 'tok-srv-1'),
    });
    expect(drain1.status).toBe(200);
    const drain1Json = (await drain1.json()) as any;
    expect(drain1Json.mirrorReplies).toHaveLength(1);
    expect(drain1Json.mirrorReplies[0]).toMatchObject({
      messageId: mcpSendJson.messageId,
      replyText: 'checks green while you were offline',
      fromKind: 'sub',
    });

    // 4. Origin ACKs via /mirror-ack -> subsequent /pending returns empty mirrorReplies
    const ackRes = await app.request(`${QUICK_COLLAB_API_PATH}/mirror-ack`, {
      method: 'POST', headers: daemonHeaders('srv-1', 'tok-srv-1'),
      body: JSON.stringify({ messageId: mcpSendJson.messageId }),
    });
    expect(ackRes.status).toBe(200);

    const drain2 = await app.request(`${QUICK_COLLAB_API_PATH}/pending`, {
      headers: daemonHeaders('srv-1', 'tok-srv-1'),
    });
    expect(((await drain2.json()) as any).mirrorReplies).toHaveLength(0);
  });

  it('Phase 3: broadcasts @all across 8 active members, fans in once with merged summary, allows >8 explicit wakeup turns, and force-closes threads cleanly', async () => {
    // Seed 8 active sub-sessions on srv-1 and pin all 8 to deck_cd_brain
    for (let i = 1; i <= 8; i += 1) {
      fake.subSessions.push({
        id: `b${i}`,
        server_id: 'srv-1',
        type: 'codex-sdk',
        label: `Bot${i}`,
        parent_session: 'deck_cd_brain',
        closed_at: null,
        created_at: 100 + i,
      });
      await app.request(`${QUICK_COLLAB_API_PATH}/agents`, {
        method: 'POST',
        headers: userHeaders(user1Jwt),
        body: JSON.stringify({
          hostServerId: 'srv-1',
          hostSessionKey: 'deck_cd_brain',
          targetServerId: 'srv-1',
          targetSessionKey: `deck_sub_b${i}`,
          customAlias: `bot${i}`,
        }),
      });
    }
    framesByServer.clear();

    // 1. @all + wakeHostOnReply broadcasts to ALL 8 members (>5 cap lifted!)
    const sendAllRes = await app.request(`${QUICK_COLLAB_API_PATH}/send?serverId=srv-1`, {
      method: 'POST',
      headers: userHeaders(user1Jwt),
      body: JSON.stringify({
        hostServerId: 'srv-1',
        hostSessionKey: 'deck_cd_brain',
        body: 'Report status',
        all: true,
        wakeHostOnReply: true,
      }),
    });
    expect(sendAllRes.status).toBe(200);
    const sendAllJson = (await sendAllRes.json()) as any;
    expect(sendAllJson.isAll).toBe(true);
    expect(sendAllJson.wakeHostOnReply).toBe(true);
    expect(sendAllJson.threadId).toBeTruthy();
    expect(sendAllJson.batchId).toBeTruthy();
    expect(sendAllJson.results).toHaveLength(8);
    expect(sendAllJson.results.every((r: any) => r.status === 'delivered')).toBe(true);

    // Every delivered frame carries roster & threadId
    const deliverFrames = (framesByServer.get('srv-1') ?? []).filter((f) => f.type === QUICK_COLLAB_WS_MSG.DELIVER) as any[];
    expect(deliverFrames).toHaveLength(8);
    expect(deliverFrames[0].message.roster.length).toBeGreaterThanOrEqual(8);
    expect(deliverFrames[0].message.threadId).toBe(sendAllJson.threadId);

    // 2. First 7 replies do NOT wake host yet; 8th reply triggers ONE merged fan-in wakeup to host!
    framesByServer.clear();
    for (let i = 0; i < 8; i += 1) {
      const r = sendAllJson.results[i];
      const mRes = await app.request(`${QUICK_COLLAB_API_PATH}/mirror-reply`, {
        method: 'POST',
        headers: daemonHeaders('srv-1', 'tok-srv-1'),
        body: JSON.stringify({
          messageId: r.messageId,
          correlationId: sendAllJson.correlationId,
          originServerId: 'srv-1',
          originSessionKey: 'deck_cd_brain',
          fromServerId: 'srv-1',
          fromSessionKey: r.sessionKey,
          replyText: i === 0 ? 'OK-1 @all' : `OK-${i + 1}`,
          hopCount: 1,
        }),
      });
      expect(mRes.status).toBe(200);
      const mJson = (await mRes.json()) as any;
      if (i < 7) {
        expect(mJson.wokeTargets).toEqual([]);
      } else {
        expect(mJson.wokeTargets).toHaveLength(1);
      }
    }
    const fanInDeliveries = (framesByServer.get('srv-1') ?? []).filter(
      (f) => f.type === QUICK_COLLAB_WS_MSG.DELIVER && (f as any).message.batchId === `fanin:${sendAllJson.batchId}`,
    ) as any[];
    expect(fanInDeliveries).toHaveLength(1);
    expect(fanInDeliveries[0].message.isWakeup).toBe(true);
    expect(fanInDeliveries[0].message.targetSessionKey).toBe('deck_cd_brain');
    expect(fanInDeliveries[0].message.body).toContain('OK-1');
    expect(fanInDeliveries[0].message.body).toContain('OK-8');

    // @all inside bot1's reply did NOT re-broadcast to 8 members
    const peerAllWakeups = (framesByServer.get('srv-1') ?? []).filter(
      (f) => f.type === QUICK_COLLAB_WS_MSG.DELIVER && String((f as any).message.batchId ?? '').startsWith('wakeup:'),
    );
    expect(peerAllWakeups).toHaveLength(0);

    // 3. Explicit peer-to-peer wakeup chain passes 10 turns (>8) with NO arbitrary hop cap
    // Opt out of initial turn-1 fan-in so turn 1 verifies peer wakeup handoff cleanly;
    // turns 2..10 are peer-to-peer wakeup: rows and also deliver loop-free host-relay: to Host.
    const chainSend = await app.request(`${QUICK_COLLAB_API_PATH}/send?serverId=srv-1`, {
      method: 'POST',
      headers: userHeaders(user1Jwt),
      body: JSON.stringify({
        hostServerId: 'srv-1',
        hostSessionKey: 'deck_cd_brain',
        body: 'start chain',
        wakeHostOnReply: false,
        targets: [{ serverId: 'srv-1', sessionKey: 'deck_sub_b1', alias: 'bot1' }],
      }),
    });
    const chainJson = (await chainSend.json()) as any;
    let currentMsgId = chainJson.results[0].messageId;
    let currentFrom = 'deck_sub_b1';
    for (let turn = 1; turn <= 10; turn += 1) {
      const nextIdx = (turn % 2) + 1;
      const nextAlias = `bot${nextIdx}`;
      const nextKey = `deck_sub_b${nextIdx}`;
      const beforeDelivers = (framesByServer.get('srv-1') ?? []).filter((f) => f.type === QUICK_COLLAB_WS_MSG.DELIVER);
      const beforeCount = beforeDelivers.length;
      const replyRes = await app.request(`${QUICK_COLLAB_API_PATH}/mirror-reply`, {
        method: 'POST',
        headers: daemonHeaders('srv-1', 'tok-srv-1'),
        body: JSON.stringify({
          messageId: currentMsgId,
          correlationId: chainJson.correlationId,
          originServerId: 'srv-1',
          originSessionKey: 'deck_cd_brain',
          fromServerId: 'srv-1',
          fromSessionKey: currentFrom,
          replyText: `turn-${turn} handing to @${nextAlias}`,
          hopCount: 1,
        }),
      });
      expect(replyRes.status).toBe(200);
      const replyJson = (await replyRes.json()) as any;
      const deliveries = (framesByServer.get('srv-1') ?? []).filter((f) => f.type === QUICK_COLLAB_WS_MSG.DELIVER) as any[];
      const added = deliveries.slice(beforeCount).map((d) => d.message);
      const peerWakeup = added.find((m) => String(m.batchId ?? '').startsWith('wakeup:'));
      expect(peerWakeup).toBeTruthy();
      if (turn === 1) {
        expect(replyJson.wokeTargets).toEqual([nextAlias]);
        expect(deliveries.length).toBe(beforeCount + 1);
      } else {
        expect(replyJson.wokeTargets).toEqual([nextAlias, 'mini:CD-Brain']);
        expect(deliveries.length).toBe(beforeCount + 2);
        const hostRelay = added.find((m) => m.batchId === `host-relay:${currentMsgId}`);
        expect(hostRelay).toMatchObject({ targetSessionKey: 'deck_cd_brain', isWakeup: true });
      }
      expect(peerWakeup.turnSeq).toBe(turn + 1);
      // Peer relay rows stay anchored to host window so host timeline receives every reply
      expect(peerWakeup.originServerId).toBe('srv-1');
      expect(peerWakeup.originSessionKey).toBe('deck_cd_brain');
      currentMsgId = peerWakeup.messageId;
      currentFrom = nextKey;
    }

    // Mark the last delivered turn as ACKed (in-flight on peer daemon) before closing thread
    await app.request(`${QUICK_COLLAB_API_PATH}/ack`, {
      method: 'POST',
      headers: daemonHeaders('srv-1', 'tok-srv-1'),
      body: JSON.stringify({ messageId: currentMsgId }),
    });

    // 4. Force-close thread via Web route: broadcasts THREAD_CLOSED, blocks new sends (409), and late reply wakes 0 agents
    const closeRes = await app.request(`${QUICK_COLLAB_API_PATH}/threads/${chainJson.threadId}/close?serverId=srv-1`, {
      method: 'POST',
      headers: userHeaders(user1Jwt),
      body: JSON.stringify({ closedReason: 'user_clicked' }),
    });
    expect(closeRes.status).toBe(200);
    expect(broadcastsByServer.get('srv-1')?.at(-1)).toMatchObject({
      type: QUICK_COLLAB_WS_MSG.THREAD_CLOSED,
      threadId: chainJson.threadId,
    });

    const closedSend = await app.request(`${QUICK_COLLAB_API_PATH}/send?serverId=srv-1`, {
      method: 'POST',
      headers: userHeaders(user1Jwt),
      body: JSON.stringify({
        hostServerId: 'srv-1',
        hostSessionKey: 'deck_cd_brain',
        threadId: chainJson.threadId,
        body: 'too late',
        targets: [{ serverId: 'srv-1', sessionKey: 'deck_sub_b1', alias: 'bot1' }],
      }),
    });
    expect(closedSend.status).toBe(409);
    expect(await closedSend.json()).toMatchObject({ error: QUICK_COLLAB_ERRORS.THREAD_CLOSED });

    const beforeLateDeliveries = (framesByServer.get('srv-1') ?? []).filter((f) => f.type === QUICK_COLLAB_WS_MSG.DELIVER).length;
    const lateReply = await app.request(`${QUICK_COLLAB_API_PATH}/mirror-reply`, {
      method: 'POST',
      headers: daemonHeaders('srv-1', 'tok-srv-1'),
      body: JSON.stringify({
        messageId: currentMsgId,
        correlationId: chainJson.correlationId,
        originServerId: 'srv-1',
        originSessionKey: 'deck_cd_brain',
        fromServerId: 'srv-1',
        fromSessionKey: currentFrom,
        replyText: 'late reply calling @bot1 @bot2',
        hopCount: 1,
      }),
    });
    expect(lateReply.status).toBe(200);
    expect((await lateReply.json()) as any).toMatchObject({ threadClosed: true, wokeTargets: [] });
    const afterLateDeliveries = (framesByServer.get('srv-1') ?? []).filter((f) => f.type === QUICK_COLLAB_WS_MSG.DELIVER).length;
    expect(afterLateDeliveries).toBe(beforeLateDeliveries);
  });

  it('Round 1 REWORK guards: durable single fan-in across restart/pods, closed thread blocks pending drains, cross-server relay mirrors to host timeline, and daemon close checks host authorization', async () => {
    // Seed remote peer qa (srv-2) and offline peer bak (srv-offline) on host roster
    await app.request(`${QUICK_COLLAB_API_PATH}/agents`, {
      method: 'POST',
      headers: userHeaders(user1Jwt),
      body: JSON.stringify({
        hostServerId: 'srv-1',
        hostSessionKey: 'deck_cd_brain',
        targetServerId: 'srv-1',
        targetSessionKey: 'deck_sub_sub1',
        customAlias: 'rev',
      }),
    });
    await app.request(`${QUICK_COLLAB_API_PATH}/agents`, {
      method: 'POST',
      headers: userHeaders(user1Jwt),
      body: JSON.stringify({
        hostServerId: 'srv-1',
        hostSessionKey: 'deck_cd_brain',
        targetServerId: 'srv-2',
        targetSessionKey: 'deck_sub_subrem',
        customAlias: 'qa',
      }),
    });
    await app.request(`${QUICK_COLLAB_API_PATH}/agents`, {
      method: 'POST',
      headers: userHeaders(user1Jwt),
      body: JSON.stringify({
        hostServerId: 'srv-1',
        hostSessionKey: 'deck_cd_brain',
        targetServerId: 'srv-offline',
        targetSessionKey: 'deck_bak_brain',
        customAlias: 'bak',
      }),
    });
    framesByServer.clear();

    // --- P0 #1: Durable Fan-In single-wakeup across simulated restart & concurrent pod sweeps ---
    const fiSend = await app.request(`${QUICK_COLLAB_API_PATH}/send?serverId=srv-1`, {
      method: 'POST',
      headers: userHeaders(user1Jwt),
      body: JSON.stringify({
        hostServerId: 'srv-1',
        hostSessionKey: 'deck_cd_brain',
        body: 'check fan-in recovery',
        all: true,
        wakeHostOnReply: true,
      }),
    });
    expect(fiSend.status).toBe(200);
    const fiJson = (await fiSend.json()) as any;
    // Only rev replies; qa & bak stay silent
    const revTarget = fiJson.results.find((r: any) => r.alias === 'rev');
    await app.request(`${QUICK_COLLAB_API_PATH}/mirror-reply`, {
      method: 'POST',
      headers: daemonHeaders('srv-1', 'tok-srv-1'),
      body: JSON.stringify({
        messageId: revTarget.messageId,
        correlationId: fiJson.correlationId,
        originServerId: 'srv-1',
        originSessionKey: 'deck_cd_brain',
        fromServerId: 'srv-1',
        fromSessionKey: 'deck_sub_sub1',
        replyText: 'partial reply before crash',
        hopCount: 1,
      }),
    });
    // Simulate pod restart: wipe in-memory timers & flushed Set, then run two concurrent sweeps past deadline
    __clearQuickCollabFanInTimersForTests();
    const afterDeadline = now + QUICK_COLLAB_LIMITS.FAN_IN_TIMEOUT_MS + 5_000;
    const [sweptA, sweptB] = await Promise.all([
      sweepDueQuickCollabFanInBatches(fake.db, afterDeadline),
      sweepDueQuickCollabFanInBatches(fake.db, afterDeadline),
    ]);
    expect(sweptA + sweptB).toBe(1);
    const fanInRows = fake.messages.filter((m) => m.batch_id === `fanin:${fiJson.batchId}`);
    expect(fanInRows).toHaveLength(1);
    expect(fanInRows[0]!.body).toContain('partial reply before crash');
    // Re-running sweep again creates zero duplicates
    expect(await sweepDueQuickCollabFanInBatches(fake.db, afterDeadline + 10_000)).toBe(0);

    // --- P0 #2: Closing a thread expires queued offline deliveries so /pending returns empty ---
    const offSend = await app.request(`${QUICK_COLLAB_API_PATH}/send?serverId=srv-1`, {
      method: 'POST',
      headers: userHeaders(user1Jwt),
      body: JSON.stringify({
        hostServerId: 'srv-1',
        hostSessionKey: 'deck_cd_brain',
        body: 'queued before close',
        targets: [{ serverId: 'srv-offline', sessionKey: 'deck_bak_brain', alias: 'bak' }],
      }),
    });
    const offJson = (await offSend.json()) as any;
    expect(offJson.results[0].status).toBe('queued');

    // --- P0 #4: Daemon close endpoint enforces host server, hostSessionKey, and participant isolation ---
    // Another server belonging to the SAME owner -> 403
    const wrongSrvClose = await app.request(`${QUICK_COLLAB_API_PATH}/threads/${offJson.threadId}/close`, {
      method: 'POST',
      headers: daemonHeaders('srv-2', 'tok-srv-2'),
      body: JSON.stringify({ closedReason: 'hijack' }),
    });
    expect(wrongSrvClose.status).toBe(403);

    // Right server, wrong hostSessionKey -> 403
    const wrongSessClose = await app.request(`${QUICK_COLLAB_API_PATH}/threads/${offJson.threadId}/close`, {
      method: 'POST',
      headers: daemonHeaders('srv-1', 'tok-srv-1'),
      body: JSON.stringify({ hostSessionKey: 'deck_ops_brain', closedReason: 'wrong_sess' }),
    });
    expect(wrongSessClose.status).toBe(403);

    // Restricted participant token scoped to deck_ops_brain trying to close a deck_cd_brain thread (same actingUserId) -> 403
    fake.sessionShares.push({
      id: 'ss-part-1',
      server_id: 'srv-1',
      session_name: 'deck_ops_brain',
      target_user_id: 'u2',
      role: 'participant',
      created_by: 'u1',
      created_at: now,
      updated_at: now,
      expires_at: null,
      revoked_at: null,
    });
    const partToken = await issueSharedMachineAuthorityForSession(fake.db, {
      actorUserId: 'u2',
      sourceServerId: 'srv-1',
      sessionName: 'deck_ops_brain',
      shareTarget: { kind: 'main', serverId: 'srv-1', sessionName: 'deck_ops_brain' },
      actionId: 'act-qc-close-deny',
    });
    expect(partToken).toBeTruthy();
    const partClose = await app.request(`${QUICK_COLLAB_API_PATH}/threads/${offJson.threadId}/close`, {
      method: 'POST',
      headers: {
        ...daemonHeaders('srv-1', 'tok-srv-1'),
        [SHARED_MACHINE_AUTHORITY_HEADER]: partToken!,
      },
      body: JSON.stringify({ hostSessionKey: 'deck_cd_brain' }),
    });
    expect([403, 404]).toContain(partClose.status);
    // Participant trying to close a thread owned by u2 itself on a DIFFERENT session (deck_cd_brain vs deck_ops_brain) -> strictly 403
    const u2OtherThreadId = 'qct_u2_other_win';
    await fake.db.query(
      `INSERT INTO quick_collab_threads (thread_id, user_id, host_server_id, host_session_key, status, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [u2OtherThreadId, 'u2', 'srv-1', 'deck_cd_brain', 'active', now],
    );
    const partCloseSameOwnerOtherWin = await app.request(`${QUICK_COLLAB_API_PATH}/threads/${u2OtherThreadId}/close`, {
      method: 'POST',
      headers: {
        ...daemonHeaders('srv-1', 'tok-srv-1'),
        [SHARED_MACHINE_AUTHORITY_HEADER]: partToken!,
      },
      body: JSON.stringify({ hostSessionKey: 'deck_cd_brain' }),
    });
    expect(partCloseSameOwnerOtherWin.status).toBe(403);

    // True host daemon -> 200 and expires queued offline message!
    const hostClose = await app.request(`${QUICK_COLLAB_API_PATH}/threads/${offJson.threadId}/close`, {
      method: 'POST',
      headers: daemonHeaders('srv-1', 'tok-srv-1'),
      body: JSON.stringify({ hostSessionKey: 'deck_cd_brain', closedReason: 'user_stop' }),
    });
    expect(hostClose.status).toBe(200);

    // Offline target reconnects AFTER close -> receives 0 queued messages from the closed thread!
    const drainAfterClose = await app.request(`${QUICK_COLLAB_API_PATH}/pending`, {
      headers: daemonHeaders('srv-offline', 'tok-srv-off'),
    });
    expect(drainAfterClose.status).toBe(200);
    expect(((await drainAfterClose.json()) as any).messages.filter((m: any) => m.threadId === offJson.threadId)).toEqual([]);

    // --- P0 #3: Cross-server peer relay (srv-1:rev -> srv-2:qa) mirrors qa's reply directly to host window (srv-1:deck_cd_brain) ---
    framesByServer.clear();
    const relayStart = await app.request(`${QUICK_COLLAB_API_PATH}/send?serverId=srv-1`, {
      method: 'POST',
      headers: userHeaders(user1Jwt),
      body: JSON.stringify({
        hostServerId: 'srv-1',
        hostSessionKey: 'deck_cd_brain',
        body: 'rev please ask qa',
        targets: [{ serverId: 'srv-1', sessionKey: 'deck_sub_sub1', alias: 'rev' }],
      }),
    });
    const relayStartJson = (await relayStart.json()) as any;
    const revReply = await app.request(`${QUICK_COLLAB_API_PATH}/mirror-reply`, {
      method: 'POST',
      headers: daemonHeaders('srv-1', 'tok-srv-1'),
      body: JSON.stringify({
        messageId: relayStartJson.results[0].messageId,
        correlationId: relayStartJson.correlationId,
        originServerId: 'srv-1',
        originSessionKey: 'deck_cd_brain',
        fromServerId: 'srv-1',
        fromSessionKey: 'deck_sub_sub1',
        replyText: 'Handing off to @qa for cross-host check',
        hopCount: 1,
      }),
    });
    expect(revReply.status).toBe(200);
    const qaDeliver = (framesByServer.get('srv-2') ?? []).find((f) => f.type === QUICK_COLLAB_WS_MSG.DELIVER) as any;
    expect(qaDeliver).toBeTruthy();
    expect(qaDeliver.message.originServerId).toBe('srv-1');
    expect(qaDeliver.message.originSessionKey).toBe('deck_cd_brain');
    expect(qaDeliver.message.originAlias).toBe('rev');

    framesByServer.clear();
    const qaReply = await app.request(`${QUICK_COLLAB_API_PATH}/mirror-reply`, {
      method: 'POST',
      headers: daemonHeaders('srv-2', 'tok-srv-2'),
      body: JSON.stringify({
        messageId: qaDeliver.message.messageId,
        correlationId: qaDeliver.message.correlationId,
        originServerId: qaDeliver.message.originServerId,
        originSessionKey: qaDeliver.message.originSessionKey,
        fromServerId: 'srv-2',
        fromSessionKey: 'deck_sub_subrem',
        replyText: 'Cross-host QA passed 100%',
        hopCount: 1,
      }),
    });
    expect(qaReply.status).toBe(200);
    // Host window on srv-1 receives MIRROR_REPLY attributed to @qa on srv-2!
    const hostMirror = (framesByServer.get('srv-1') ?? []).find((f) => f.type === QUICK_COLLAB_WS_MSG.MIRROR_REPLY) as any;
    expect(hostMirror).toBeTruthy();
    expect(hostMirror.payload).toMatchObject({
      originServerId: 'srv-1',
      originSessionKey: 'deck_cd_brain',
      fromServerId: 'srv-2',
      fromSessionKey: 'deck_sub_subrem',
      fromAlias: 'qa',
      replyText: 'Cross-host QA passed 100%',
    });
  });

  it('Round 2 REWORK guards: commits ALL >concurrency batch rows before first dispatch, and rejects claim after thread close even for already-fetched frames', async () => {
    // Seed 10 targets (> DISPATCH_CONCURRENCY=8) on srv-1
    for (let i = 1; i <= 10; i += 1) {
      fake.subSessions.push({
        id: `w${i}`,
        server_id: 'srv-1',
        type: 'codex-sdk',
        label: `Wave${i}`,
        parent_session: 'deck_cd_brain',
        closed_at: null,
        created_at: 200 + i,
      });
      await app.request(`${QUICK_COLLAB_API_PATH}/agents`, {
        method: 'POST',
        headers: userHeaders(user1Jwt),
        body: JSON.stringify({
          hostServerId: 'srv-1',
          hostSessionKey: 'deck_cd_brain',
          targetServerId: 'srv-1',
          targetSessionKey: `deck_sub_w${i}`,
          customAlias: `wave${i}`,
        }),
      });
    }

    // Observe DB batch row count AT the instant the very first DELIVER frame leaves the server
    let rowCountOnFirstDeliver = -1;
    let firstBatchId = '';
    __setQuickCollabRuntimeDepsForTests({
      getBridge: (serverId) => ({
        isDaemonConnected: () => connectedServers.has(serverId),
        trySendQuickCollabFrame: (frame: Record<string, unknown>) => {
          if (!connectedServers.has(serverId)) return false;
          if (frame.type === QUICK_COLLAB_WS_MSG.DELIVER && rowCountOnFirstDeliver === -1) {
            const msg = frame.message as { batchId?: string };
            firstBatchId = msg.batchId ?? '';
            rowCountOnFirstDeliver = fake.messages.filter((m) => m.batch_id === firstBatchId).length;
          }
          const list = framesByServer.get(serverId) ?? [];
          list.push(frame);
          framesByServer.set(serverId, list);
          return true;
        },
        tryBroadcastToBrowsers: (payload: Record<string, unknown>) => {
          const list = broadcastsByServer.get(serverId) ?? [];
          list.push(payload);
          broadcastsByServer.set(serverId, list);
          return true;
        },
      }) as any,
      publishNotify: async () => true,
      now: () => now,
    });

    const batchRes = await app.request(`${QUICK_COLLAB_API_PATH}/send?serverId=srv-1`, {
      method: 'POST',
      headers: userHeaders(user1Jwt),
      body: JSON.stringify({
        hostServerId: 'srv-1',
        hostSessionKey: 'deck_cd_brain',
        body: 'wave fan-in test',
        all: true,
        wakeHostOnReply: true,
      }),
    });
    expect(batchRes.status).toBe(200);
    const batchJson = (await batchRes.json()) as any;
    expect(batchJson.results).toHaveLength(10);
    // ALL 10 rows MUST already be committed before the very first frame is dispatched!
    expect(firstBatchId).toBe(batchJson.batchId);
    expect(rowCountOnFirstDeliver).toBe(10);

    // --- P0 #2: Frame fetched via /pending while active -> thread closes -> daemon claim MUST reject ---
    const raceSend = await app.request(`${QUICK_COLLAB_API_PATH}/send?serverId=srv-1`, {
      method: 'POST',
      headers: userHeaders(user1Jwt),
      body: JSON.stringify({
        hostServerId: 'srv-1',
        hostSessionKey: 'deck_cd_brain',
        body: 'in-flight fetch race',
        targets: [{ serverId: 'srv-offline', sessionKey: 'deck_bak_brain', alias: 'bak' }],
      }),
    });
    const raceJson = (await raceSend.json()) as any;
    const raceMsgId = raceJson.results[0].messageId;

    // Offline daemon fetches the frame BEFORE thread closes
    const fetchedWhileActive = await app.request(`${QUICK_COLLAB_API_PATH}/pending`, {
      headers: daemonHeaders('srv-offline', 'tok-srv-off'),
    });
    expect(((await fetchedWhileActive.json()) as any).messages.some((m: any) => m.messageId === raceMsgId)).toBe(true);

    // Thread closes while daemon is holding the already-fetched frame
    const closeRaceRes = await app.request(`${QUICK_COLLAB_API_PATH}/threads/${raceJson.threadId}/close?serverId=srv-1`, {
      method: 'POST',
      headers: userHeaders(user1Jwt),
      body: JSON.stringify({ closedReason: 'race_close' }),
    });
    expect(closeRaceRes.status).toBe(200);

    // Daemon attempts atomic admission claim BEFORE dispatching -> REJECTED!
    const lateClaim = await app.request(`${QUICK_COLLAB_API_PATH}/ack`, {
      method: 'POST',
      headers: daemonHeaders('srv-offline', 'tok-srv-off'),
      body: JSON.stringify({ messageId: raceMsgId, mode: 'claim' }),
    });
    expect(lateClaim.status).toBe(200);
    expect(await lateClaim.json()).toMatchObject({
      ok: true,
      accepted: false,
      closedIds: [raceMsgId],
      claimedIds: [],
    });

    // Active thread leased claim keeps status='pending', blocks concurrent claim/pending while active,
    // recovers after lease expiry, rejects stale release, and confirms delivered on final /ack!
    let mockNow = now;
    __setQuickCollabRuntimeDepsForTests({
      getBridge: (serverId) => ({
        isDaemonConnected: () => connectedServers.has(serverId),
        trySendQuickCollabFrame: (frame: Record<string, unknown>) => {
          if (!connectedServers.has(serverId)) return false;
          const list = framesByServer.get(serverId) ?? [];
          list.push(frame);
          framesByServer.set(serverId, list);
          return true;
        },
        tryBroadcastToBrowsers: (payload: Record<string, unknown>) => {
          const list = broadcastsByServer.get(serverId) ?? [];
          list.push(payload);
          broadcastsByServer.set(serverId, list);
          return true;
        },
      }) as any,
      publishNotify: async () => true,
      now: () => mockNow,
    });

    const activeSend = await app.request(`${QUICK_COLLAB_API_PATH}/send?serverId=srv-1`, {
      method: 'POST',
      headers: userHeaders(user1Jwt),
      body: JSON.stringify({
        hostServerId: 'srv-1',
        hostSessionKey: 'deck_cd_brain',
        body: 'active claim lease test',
        targets: [{ serverId: 'srv-offline', sessionKey: 'deck_bak_brain', alias: 'bak' }],
      }),
    });
    const activeJson = (await activeSend.json()) as any;
    const activeMsgId = activeJson.results[0].messageId;
    const okClaim = await app.request(`${QUICK_COLLAB_API_PATH}/ack`, {
      method: 'POST',
      headers: daemonHeaders('srv-offline', 'tok-srv-off'),
      body: JSON.stringify({ messageId: activeMsgId, mode: 'claim', claimToken: 'lease-1' }),
    });
    expect(await okClaim.json()).toMatchObject({
      ok: true,
      accepted: true,
      claimedIds: [activeMsgId],
      closedIds: [],
      busyIds: [],
      claimTokens: { [activeMsgId]: 'lease-1' },
    });
    // MUST still be pending (NOT prematurely delivered!)
    expect(fake.messages.find((m) => m.id === activeMsgId)?.status).toBe('pending');
    expect(fake.messages.find((m) => m.id === activeMsgId)?.claim_token).toBe('lease-1');

    // Concurrent claim with a different token while lease is live -> busy!
    const busyClaim = await app.request(`${QUICK_COLLAB_API_PATH}/ack`, {
      method: 'POST',
      headers: daemonHeaders('srv-offline', 'tok-srv-off'),
      body: JSON.stringify({ messageId: activeMsgId, mode: 'claim', claimToken: 'lease-2' }),
    });
    expect(await busyClaim.json()).toMatchObject({ accepted: false, busyIds: [activeMsgId], claimedIds: [] });

    // Stale token release MUST NOT clear lease-1
    await app.request(`${QUICK_COLLAB_API_PATH}/ack`, {
      method: 'POST',
      headers: daemonHeaders('srv-offline', 'tok-srv-off'),
      body: JSON.stringify({ messageId: activeMsgId, mode: 'release', claimToken: 'wrong-lease' }),
    });
    expect(fake.messages.find((m) => m.id === activeMsgId)?.claim_token).toBe('lease-1');

    // While lease is live, /pending does not re-emit the leased row
    const pendingWhileLeased = await app.request(`${QUICK_COLLAB_API_PATH}/pending`, {
      headers: daemonHeaders('srv-offline', 'tok-srv-off'),
    });
    expect(((await pendingWhileLeased.json()) as any).messages.some((m: any) => m.messageId === activeMsgId)).toBe(false);

    // Simulate dropped claim response / crash before dispatch: advance past CLAIM_LEASE_MS -> /pending RECOVERS IT!
    mockNow += QUICK_COLLAB_LIMITS.CLAIM_LEASE_MS + 1_000;
    const pendingAfterExpiry = await app.request(`${QUICK_COLLAB_API_PATH}/pending`, {
      headers: daemonHeaders('srv-offline', 'tok-srv-off'),
    });
    expect(((await pendingAfterExpiry.json()) as any).messages.some((m: any) => m.messageId === activeMsgId)).toBe(true);

    // Re-claim with lease-2, then final runtime-accepted /ack transitions pending -> delivered!
    const reClaim = await app.request(`${QUICK_COLLAB_API_PATH}/ack`, {
      method: 'POST',
      headers: daemonHeaders('srv-offline', 'tok-srv-off'),
      body: JSON.stringify({ messageId: activeMsgId, mode: 'claim', claimToken: 'lease-2' }),
    });
    expect(await reClaim.json()).toMatchObject({ accepted: true, claimedIds: [activeMsgId] });
    const finalAck = await app.request(`${QUICK_COLLAB_API_PATH}/ack`, {
      method: 'POST',
      headers: daemonHeaders('srv-offline', 'tok-srv-off'),
      body: JSON.stringify({ messageId: activeMsgId, claimToken: 'lease-2' }),
    });
    expect(finalAck.status).toBe(200);
    expect(fake.messages.find((m) => m.id === activeMsgId)?.status).toBe('delivered');
    expect(fake.messages.find((m) => m.id === activeMsgId)?.claim_token).toBeNull();

    // Closing a thread while a message holds an active lease expires it and rejects subsequent final /ack!
    const leaseCloseSend = await app.request(`${QUICK_COLLAB_API_PATH}/send?serverId=srv-1`, {
      method: 'POST',
      headers: userHeaders(user1Jwt),
      body: JSON.stringify({
        hostServerId: 'srv-1',
        hostSessionKey: 'deck_cd_brain',
        body: 'close mid-lease',
        targets: [{ serverId: 'srv-offline', sessionKey: 'deck_bak_brain', alias: 'bak' }],
      }),
    });
    const leaseCloseJson = (await leaseCloseSend.json()) as any;
    const lcMsgId = leaseCloseJson.results[0].messageId;
    await app.request(`${QUICK_COLLAB_API_PATH}/ack`, {
      method: 'POST',
      headers: daemonHeaders('srv-offline', 'tok-srv-off'),
      body: JSON.stringify({ messageId: lcMsgId, mode: 'claim', claimToken: 'lease-x' }),
    });
    await app.request(`${QUICK_COLLAB_API_PATH}/threads/${leaseCloseJson.threadId}/close?serverId=srv-1`, {
      method: 'POST',
      headers: userHeaders(user1Jwt),
      body: JSON.stringify({ closedReason: 'mid_lease_close' }),
    });
    expect(fake.messages.find((m) => m.id === lcMsgId)?.status).toBe('expired');
    const ackAfterMidLeaseClose = await app.request(`${QUICK_COLLAB_API_PATH}/ack`, {
      method: 'POST',
      headers: daemonHeaders('srv-offline', 'tok-srv-off'),
      body: JSON.stringify({ messageId: lcMsgId, claimToken: 'lease-x' }),
    });
    expect(await ackAfterMidLeaseClose.json()).toMatchObject({ ok: true, count: 0, closedIds: [lcMsgId] });
    expect(fake.messages.find((m) => m.id === lcMsgId)?.status).toBe('expired');

    // --- Round 4 REWORK P0 #1: Two concurrent claims race -> strictly ONE wins, other gets busyIds ---
    const raceClaimSend = await app.request(`${QUICK_COLLAB_API_PATH}/send?serverId=srv-1`, {
      method: 'POST',
      headers: userHeaders(user1Jwt),
      body: JSON.stringify({
        hostServerId: 'srv-1',
        hostSessionKey: 'deck_cd_brain',
        body: 'concurrent claim race',
        targets: [{ serverId: 'srv-1', sessionKey: 'deck_sub_sub1', alias: 'rev' }],
      }),
    });
    const raceClaimMsgId = ((await raceClaimSend.json()) as any).results[0].messageId;
    const [claimA, claimB] = await Promise.all([
      app.request(`${QUICK_COLLAB_API_PATH}/ack`, {
        method: 'POST',
        headers: daemonHeaders('srv-1', 'tok-srv-1'),
        body: JSON.stringify({ messageId: raceClaimMsgId, mode: 'claim', claimToken: 'tok-A' }),
      }).then((r) => r.json() as Promise<any>),
      app.request(`${QUICK_COLLAB_API_PATH}/ack`, {
        method: 'POST',
        headers: daemonHeaders('srv-1', 'tok-srv-1'),
        body: JSON.stringify({ messageId: raceClaimMsgId, mode: 'claim', claimToken: 'tok-B' }),
      }).then((r) => r.json() as Promise<any>),
    ]);
    const winners = [claimA, claimB].filter((x) => x.accepted === true);
    const losers = [claimA, claimB].filter((x) => x.accepted === false && x.busyIds?.includes(raceClaimMsgId));
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(fake.messages.find((m) => m.id === raceClaimMsgId)?.claim_token).toBe(winners[0]!.claimTokens[raceClaimMsgId]);

    // --- Round 4/5 REWORK P0 #2: Online daemon recovers even when first sweep push fails OR after successful release ---
    framesByServer.clear();
    let failNextPush = true;
    __setQuickCollabRuntimeDepsForTests({
      getBridge: (serverId) => ({
        isDaemonConnected: () => connectedServers.has(serverId),
        trySendQuickCollabFrame: (frame: Record<string, unknown>) => {
          if (failNextPush || !connectedServers.has(serverId)) return false;
          const list = framesByServer.get(serverId) ?? [];
          list.push(frame);
          framesByServer.set(serverId, list);
          return true;
        },
        tryBroadcastToBrowsers: (payload: Record<string, unknown>) => {
          const list = broadcastsByServer.get(serverId) ?? [];
          list.push(payload);
          broadcastsByServer.set(serverId, list);
          return true;
        },
      }) as any,
      publishNotify: async () => false,
      now: () => mockNow,
    });

    // Pass 1: push fails transiently -> row MUST keep non-null claim_expires_at retry deadline (claim_token=null)
    const afterRaceLease = mockNow + QUICK_COLLAB_LIMITS.CLAIM_LEASE_MS + 2_000;
    expect(await sweepExpiredQuickCollabClaims(fake.db, afterRaceLease)).toBe(1);
    const afterFailRow = fake.messages.find((m) => m.id === raceClaimMsgId)!;
    expect(afterFailRow.claim_token).toBeNull();
    expect(afterFailRow.claim_expires_at).toBe(afterRaceLease + QUICK_COLLAB_LIMITS.CLAIM_LEASE_MS);
    expect((framesByServer.get('srv-1') ?? []).length).toBe(0);

    // Pass 2: after backoff window, sweeper automatically retries and succeeds!
    failNextPush = false;
    const secondSweepAt = afterFailRow.claim_expires_at! + 1_000;
    expect(await sweepExpiredQuickCollabClaims(fake.db, secondSweepAt)).toBe(1);
    const pushedFrame = (framesByServer.get('srv-1') ?? []).find(
      (f) => f.type === QUICK_COLLAB_WS_MSG.DELIVER && (f as any).message.messageId === raceClaimMsgId,
    );
    expect(pushedFrame).toBeTruthy();

    // Successful release clears claim_token while keeping non-null retry deadline
    await app.request(`${QUICK_COLLAB_API_PATH}/ack`, {
      method: 'POST',
      headers: daemonHeaders('srv-1', 'tok-srv-1'),
      body: JSON.stringify({ messageId: raceClaimMsgId, mode: 'claim', claimToken: 'rel-tok' }),
    });
    const relOk = await app.request(`${QUICK_COLLAB_API_PATH}/ack`, {
      method: 'POST',
      headers: daemonHeaders('srv-1', 'tok-srv-1'),
      body: JSON.stringify({ messageId: raceClaimMsgId, mode: 'release', claimToken: 'rel-tok' }),
    });
    expect(relOk.status).toBe(200);
    const releasedRow = fake.messages.find((m) => m.id === raceClaimMsgId)!;
    expect(releasedRow.status).toBe('pending');
    expect(releasedRow.claim_token).toBeNull();
    expect(releasedRow.claim_expires_at).not.toBeNull();
  });

  it('delivers ad-hoc unpinned same-project sub-session with target in roster, mirrors reply, and never pollutes quick_collab_agents or @all', async () => {
    fake.subSessions.push({
      id: 'auto_econ_1',
      server_id: 'srv-1',
      type: 'codex-sdk',
      label: 'Auto economy',
      parent_session: 'deck_cd_brain',
      closed_at: null,
      created_at: 300,
    });
    // Pin only deck_sub_sub1; leave deck_sub_auto_econ_1 UNPINNED
    expect((await app.request(`${QUICK_COLLAB_API_PATH}/agents`, {
      method: 'POST',
      headers: userHeaders(user1Jwt),
      body: JSON.stringify({
        hostServerId: 'srv-1',
        hostSessionKey: 'deck_cd_brain',
        targetServerId: 'srv-1',
        targetSessionKey: 'deck_sub_sub1',
        customAlias: 'rev',
      }),
    })).status).toBe(201);

    framesByServer.clear();
    const adHocSend = await app.request(`${QUICK_COLLAB_API_PATH}/send?serverId=srv-1`, {
      method: 'POST',
      headers: userHeaders(user1Jwt),
      body: JSON.stringify({
        hostServerId: 'srv-1',
        hostSessionKey: 'deck_cd_brain',
        body: 'check economy task',
        targets: [{ serverId: 'srv-1', sessionKey: 'deck_sub_auto_econ_1', alias: 'Auto-economy' }],
      }),
    });
    expect(adHocSend.status).toBe(200);
    const adHocDeliver = (framesByServer.get('srv-1') ?? []).find(
      (f) => f.type === QUICK_COLLAB_WS_MSG.DELIVER && (f as any).message.targetSessionKey === 'deck_sub_auto_econ_1',
    ) as any;
    expect(adHocDeliver).toBeTruthy();
    expect(adHocDeliver.message.roster).toEqual(expect.arrayContaining([
      expect.objectContaining({ serverId: 'srv-1', sessionKey: 'deck_cd_brain', isHost: true }),
      expect.objectContaining({ serverId: 'srv-1', sessionKey: 'deck_sub_sub1', alias: 'rev' }),
      expect.objectContaining({ serverId: 'srv-1', sessionKey: 'deck_sub_auto_econ_1', kind: 'sub', alias: 'Auto-economy' }),
    ]));
    // Must NOT auto-insert into quick_collab_agents
    expect(fake.agents.some((a) => a.target_session_key === 'deck_sub_auto_econ_1')).toBe(false);

    // Reply mirrors cleanly back to origin
    framesByServer.clear();
    const replyRes = await app.request(`${QUICK_COLLAB_API_PATH}/mirror-reply`, {
      method: 'POST',
      headers: daemonHeaders('srv-1', 'tok-srv-1'),
      body: JSON.stringify({
        messageId: adHocDeliver.message.messageId,
        correlationId: adHocDeliver.message.correlationId,
        originServerId: 'srv-1',
        originSessionKey: 'deck_cd_brain',
        fromServerId: 'srv-1',
        fromSessionKey: 'deck_sub_auto_econ_1',
        replyText: 'economy check done',
        hopCount: 1,
      }),
    });
    expect(replyRes.status).toBe(200);
    const mirror = (framesByServer.get('srv-1') ?? []).find((f) => f.type === QUICK_COLLAB_WS_MSG.MIRROR_REPLY) as any;
    expect(mirror).toBeTruthy();
    expect(mirror.payload).toMatchObject({
      originServerId: 'srv-1',
      originSessionKey: 'deck_cd_brain',
      fromSessionKey: 'deck_sub_auto_econ_1',
      fromAlias: 'Auto-economy',
      replyText: 'economy check done',
    });

    // @all broadcasts strictly to pinned quick_collab_agents only (NOT unpinned auto_econ_1)
    framesByServer.clear();
    const allRes = await app.request(`${QUICK_COLLAB_API_PATH}/send?serverId=srv-1`, {
      method: 'POST',
      headers: userHeaders(user1Jwt),
      body: JSON.stringify({
        hostServerId: 'srv-1',
        hostSessionKey: 'deck_cd_brain',
        body: 'status ping',
        all: true,
        targets: [],
      }),
    });
    expect(allRes.status).toBe(200);
    const deliveredKeys = (framesByServer.get('srv-1') ?? [])
      .filter((f) => f.type === QUICK_COLLAB_WS_MSG.DELIVER)
      .map((f) => (f as any).message.targetSessionKey);
    expect(deliveredKeys).toEqual(['deck_sub_sub1']);
  });

  it('defaults wakeHostOnReply to true on /send and /mcp/send, preserves full single-reply fan-in, relays peer replies to host without double-wake/loop, and honors explicit false', async () => {
    // Pin two peers: sub1 (alpha) and main2 on srv-2 (beta)
    expect((await app.request(`${QUICK_COLLAB_API_PATH}/agents`, {
      method: 'POST',
      headers: userHeaders(user1Jwt),
      body: JSON.stringify({
        hostServerId: 'srv-1',
        hostSessionKey: 'deck_cd_brain',
        targetServerId: 'srv-1',
        targetSessionKey: 'deck_sub_sub1',
        customAlias: 'alpha',
      }),
    })).status).toBe(201);
    expect((await app.request(`${QUICK_COLLAB_API_PATH}/agents`, {
      method: 'POST',
      headers: userHeaders(user1Jwt),
      body: JSON.stringify({
        hostServerId: 'srv-1',
        hostSessionKey: 'deck_cd_brain',
        targetServerId: 'srv-2',
        targetSessionKey: 'deck_web_brain',
        customAlias: 'beta',
      }),
    })).status).toBe(201);

    // 1. /send omitting wakeHostOnReply defaults to true; single-target >1200 char reply preserved
    framesByServer.clear();
    const longReply = `HEAD_${'x'.repeat(2_500)}_TAIL`;
    const defaultSend = await app.request(`${QUICK_COLLAB_API_PATH}/send?serverId=srv-1`, {
      method: 'POST',
      headers: userHeaders(user1Jwt),
      body: JSON.stringify({
        hostServerId: 'srv-1',
        hostSessionKey: 'deck_cd_brain',
        body: 'give full report',
        targets: [{ serverId: 'srv-1', sessionKey: 'deck_sub_sub1', alias: 'alpha' }],
      }),
    });
    expect(defaultSend.status).toBe(200);
    const defaultSendJson = (await defaultSend.json()) as any;
    expect(defaultSendJson.wakeHostOnReply).toBe(true);
    expect(defaultSendJson.batchId).toBeTruthy();

    framesByServer.clear();
    const singleReplyRes = await app.request(`${QUICK_COLLAB_API_PATH}/mirror-reply`, {
      method: 'POST',
      headers: daemonHeaders('srv-1', 'tok-srv-1'),
      body: JSON.stringify({
        messageId: defaultSendJson.results[0].messageId,
        correlationId: defaultSendJson.correlationId,
        originServerId: 'srv-1',
        originSessionKey: 'deck_cd_brain',
        fromServerId: 'srv-1',
        fromSessionKey: 'deck_sub_sub1',
        replyText: longReply,
        hopCount: 1,
      }),
    });
    expect(singleReplyRes.status).toBe(200);
    const fanInFrames = (framesByServer.get('srv-1') ?? []).filter(
      (f) => f.type === QUICK_COLLAB_WS_MSG.DELIVER && (f as any).message.batchId === `fanin:${defaultSendJson.batchId}`,
    ) as any[];
    expect(fanInFrames).toHaveLength(1);
    expect(fanInFrames[0].message.isWakeup).toBe(true);
    expect(fanInFrames[0].message.targetSessionKey).toBe('deck_cd_brain');
    expect(fanInFrames[0].message.body).toContain(longReply);

    // 2. /mcp/send omitting wakeHostOnReply defaults to true
    framesByServer.clear();
    const mcpDefaultSend = await app.request(`${QUICK_COLLAB_API_PATH}/mcp/send`, {
      method: 'POST',
      headers: daemonHeaders('srv-1', 'tok-srv-1'),
      body: JSON.stringify({
        hostSessionKey: 'deck_cd_brain',
        targetServerId: 'srv-1',
        targetSessionKey: 'deck_sub_sub1',
        message: 'mcp default fan-in',
      }),
    });
    expect(mcpDefaultSend.status).toBe(200);
    const mcpDefaultJson = (await mcpDefaultSend.json()) as any;
    expect(mcpDefaultJson.batchId).toBeTruthy();

    // 3. Explicit wakeHostOnReply: false on /send and /mcp/send is still honored
    framesByServer.clear();
    const optOutSend = await app.request(`${QUICK_COLLAB_API_PATH}/send?serverId=srv-1`, {
      method: 'POST',
      headers: userHeaders(user1Jwt),
      body: JSON.stringify({
        hostServerId: 'srv-1',
        hostSessionKey: 'deck_cd_brain',
        body: 'quiet send',
        wakeHostOnReply: false,
        targets: [{ serverId: 'srv-1', sessionKey: 'deck_sub_sub1', alias: 'alpha' }],
      }),
    });
    expect(optOutSend.status).toBe(200);
    const optOutJson = (await optOutSend.json()) as any;
    expect(optOutJson.batchId).toBeUndefined();
    expect(optOutJson.wakeHostOnReply).toBeUndefined();

    framesByServer.clear();
    const optOutReply = await app.request(`${QUICK_COLLAB_API_PATH}/mirror-reply`, {
      method: 'POST',
      headers: daemonHeaders('srv-1', 'tok-srv-1'),
      body: JSON.stringify({
        messageId: optOutJson.results[0].messageId,
        correlationId: optOutJson.correlationId,
        originServerId: 'srv-1',
        originSessionKey: 'deck_cd_brain',
        fromServerId: 'srv-1',
        fromSessionKey: 'deck_sub_sub1',
        replyText: 'quiet reply',
        hopCount: 1,
      }),
    });
    expect(optOutReply.status).toBe(200);
    const optOutHostDelivers = (framesByServer.get('srv-1') ?? []).filter(
      (f) => f.type === QUICK_COLLAB_WS_MSG.DELIVER && (f as any).message.targetSessionKey === 'deck_cd_brain',
    );
    expect(optOutHostDelivers).toHaveLength(0);

    const optOutMcp = await app.request(`${QUICK_COLLAB_API_PATH}/mcp/send`, {
      method: 'POST',
      headers: daemonHeaders('srv-1', 'tok-srv-1'),
      body: JSON.stringify({
        hostSessionKey: 'deck_cd_brain',
        targetServerId: 'srv-1',
        targetSessionKey: 'deck_sub_sub1',
        message: 'quiet mcp send',
        wakeHostOnReply: false,
      }),
    });
    expect(optOutMcp.status).toBe(200);
    expect(((await optOutMcp.json()) as any).batchId).toBeUndefined();

    // 4. Peer-to-peer wakeup: reply WITHOUT @host delivers ONCE to host via host-relay:
    framesByServer.clear();
    const p2pStart = await app.request(`${QUICK_COLLAB_API_PATH}/send?serverId=srv-1`, {
      method: 'POST',
      headers: userHeaders(user1Jwt),
      body: JSON.stringify({
        hostServerId: 'srv-1',
        hostSessionKey: 'deck_cd_brain',
        body: 'alpha talk to beta',
        targets: [{ serverId: 'srv-1', sessionKey: 'deck_sub_sub1', alias: 'alpha' }],
      }),
    });
    const p2pStartJson = (await p2pStart.json()) as any;
    framesByServer.clear();
    await app.request(`${QUICK_COLLAB_API_PATH}/mirror-reply`, {
      method: 'POST',
      headers: daemonHeaders('srv-1', 'tok-srv-1'),
      body: JSON.stringify({
        messageId: p2pStartJson.results[0].messageId,
        correlationId: p2pStartJson.correlationId,
        originServerId: 'srv-1',
        originSessionKey: 'deck_cd_brain',
        fromServerId: 'srv-1',
        fromSessionKey: 'deck_sub_sub1',
        replyText: '@beta please review this diff',
        hopCount: 1,
      }),
    });
    const betaWakeup = (framesByServer.get('srv-2') ?? []).find(
      (f) => f.type === QUICK_COLLAB_WS_MSG.DELIVER && String((f as any).message.batchId ?? '').startsWith('wakeup:'),
    ) as any;
    expect(betaWakeup).toBeTruthy();

    // Beta replies WITHOUT mentioning Host -> Host receives host-relay: ONCE (isWakeup=true)
    framesByServer.clear();
    const betaReplyRes = await app.request(`${QUICK_COLLAB_API_PATH}/mirror-reply`, {
      method: 'POST',
      headers: daemonHeaders('srv-2', 'tok-srv-2'),
      body: JSON.stringify({
        messageId: betaWakeup.message.messageId,
        correlationId: betaWakeup.message.correlationId,
        originServerId: 'srv-1',
        originSessionKey: 'deck_cd_brain',
        fromServerId: 'srv-2',
        fromSessionKey: 'deck_web_brain',
        replyText: 'diff looks great, no blockers',
        hopCount: 1,
      }),
    });
    expect(betaReplyRes.status).toBe(200);
    const hostRelayDelivers = (framesByServer.get('srv-1') ?? []).filter(
      (f) => f.type === QUICK_COLLAB_WS_MSG.DELIVER && (f as any).message.targetSessionKey === 'deck_cd_brain',
    ) as any[];
    expect(hostRelayDelivers).toHaveLength(1);
    expect(hostRelayDelivers[0].message.batchId).toBe(`host-relay:${betaWakeup.message.messageId}`);
    expect(hostRelayDelivers[0].message.isWakeup).toBe(true);
    expect(hostRelayDelivers[0].message.body).toBe('Relay from @beta (linux):\ndiff looks great, no blockers');

    // Host responding to host-relay: does NOT emit another host-relay (zero loop)
    framesByServer.clear();
    await app.request(`${QUICK_COLLAB_API_PATH}/mirror-reply`, {
      method: 'POST',
      headers: daemonHeaders('srv-1', 'tok-srv-1'),
      body: JSON.stringify({
        messageId: hostRelayDelivers[0].message.messageId,
        correlationId: hostRelayDelivers[0].message.correlationId,
        originServerId: 'srv-1',
        originSessionKey: 'deck_cd_brain',
        fromServerId: 'srv-1',
        fromSessionKey: 'deck_cd_brain',
        replyText: 'Thanks both, noted.',
        hopCount: 1,
      }),
    });
    const hostLoopDelivers = (framesByServer.get('srv-1') ?? []).filter(
      (f) => f.type === QUICK_COLLAB_WS_MSG.DELIVER && (f as any).message.targetSessionKey === 'deck_cd_brain',
    );
    expect(hostLoopDelivers).toHaveLength(0);

    // 5. Peer-to-peer wakeup reply WITH explicit @host does NOT double-wake Host
    framesByServer.clear();
    await app.request(`${QUICK_COLLAB_API_PATH}/mirror-reply`, {
      method: 'POST',
      headers: daemonHeaders('srv-1', 'tok-srv-1'),
      body: JSON.stringify({
        messageId: mcpDefaultJson.messageId,
        correlationId: mcpDefaultJson.correlationId,
        originServerId: 'srv-1',
        originSessionKey: 'deck_cd_brain',
        fromServerId: 'srv-1',
        fromSessionKey: 'deck_sub_sub1',
        replyText: '@beta check this too',
        hopCount: 1,
      }),
    });
    const betaWakeup2 = (framesByServer.get('srv-2') ?? []).find(
      (f) => f.type === QUICK_COLLAB_WS_MSG.DELIVER && String((f as any).message.batchId ?? '').startsWith('wakeup:'),
    ) as any;
    expect(betaWakeup2).toBeTruthy();

    framesByServer.clear();
    await app.request(`${QUICK_COLLAB_API_PATH}/mirror-reply`, {
      method: 'POST',
      headers: daemonHeaders('srv-2', 'tok-srv-2'),
      body: JSON.stringify({
        messageId: betaWakeup2.message.messageId,
        correlationId: betaWakeup2.message.correlationId,
        originServerId: 'srv-1',
        originSessionKey: 'deck_cd_brain',
        fromServerId: 'srv-2',
        fromSessionKey: 'deck_web_brain',
        replyText: '@mini:CD-Brain all clear here',
        hopCount: 1,
      }),
    });
    const hostMentionDelivers = (framesByServer.get('srv-1') ?? []).filter(
      (f) => f.type === QUICK_COLLAB_WS_MSG.DELIVER && (f as any).message.targetSessionKey === 'deck_cd_brain',
    ) as any[];
    expect(hostMentionDelivers).toHaveLength(1);
    expect(hostMentionDelivers[0].message.batchId).toBe(`wakeup:${betaWakeup2.message.messageId}`);

    // 6. Closed thread dispatches no host-relay
    const closeRes = await app.request(`${QUICK_COLLAB_API_PATH}/threads/${p2pStartJson.threadId}/close?serverId=srv-1`, {
      method: 'POST',
      headers: userHeaders(user1Jwt),
      body: JSON.stringify({ closedReason: 'done' }),
    });
    expect(closeRes.status).toBe(200);
    // Insert a pending peer wakeup in the closed thread indirectly by closing before reply:
    const p2pClosed = await app.request(`${QUICK_COLLAB_API_PATH}/send?serverId=srv-1`, {
      method: 'POST',
      headers: userHeaders(user1Jwt),
      body: JSON.stringify({
        hostServerId: 'srv-1',
        hostSessionKey: 'deck_cd_brain',
        body: 'closed test',
        targets: [{ serverId: 'srv-1', sessionKey: 'deck_sub_sub1', alias: 'alpha' }],
      }),
    });
    const p2pClosedJson = (await p2pClosed.json()) as any;
    await app.request(`${QUICK_COLLAB_API_PATH}/threads/${p2pClosedJson.threadId}/close?serverId=srv-1`, {
      method: 'POST',
      headers: userHeaders(user1Jwt),
      body: JSON.stringify({ closedReason: 'done' }),
    });
    framesByServer.clear();
    await app.request(`${QUICK_COLLAB_API_PATH}/mirror-reply`, {
      method: 'POST',
      headers: daemonHeaders('srv-1', 'tok-srv-1'),
      body: JSON.stringify({
        messageId: p2pClosedJson.results[0].messageId,
        correlationId: p2pClosedJson.correlationId,
        originServerId: 'srv-1',
        originSessionKey: 'deck_cd_brain',
        fromServerId: 'srv-1',
        fromSessionKey: 'deck_sub_sub1',
        replyText: 'late reply after close',
        hopCount: 1,
      }),
    });
    const closedDelivers = (framesByServer.get('srv-1') ?? []).filter(
      (f) => f.type === QUICK_COLLAB_WS_MSG.DELIVER && (f as any).message.targetSessionKey === 'deck_cd_brain',
    );
    expect(closedDelivers).toHaveLength(0);
  });

  it('delivers late replies after 90s fan-in timeout exactly once via host-relay: and preserves full 8,000-char single reply', async () => {
    expect((await app.request(`${QUICK_COLLAB_API_PATH}/agents`, {
      method: 'POST',
      headers: userHeaders(user1Jwt),
      body: JSON.stringify({
        hostServerId: 'srv-1',
        hostSessionKey: 'deck_cd_brain',
        targetServerId: 'srv-1',
        targetSessionKey: 'deck_sub_sub1',
        customAlias: 'alpha',
      }),
    })).status).toBe(201);
    expect((await app.request(`${QUICK_COLLAB_API_PATH}/agents`, {
      method: 'POST',
      headers: userHeaders(user1Jwt),
      body: JSON.stringify({
        hostServerId: 'srv-1',
        hostSessionKey: 'deck_cd_brain',
        targetServerId: 'srv-2',
        targetSessionKey: 'deck_web_brain',
        customAlias: 'beta',
      }),
    })).status).toBe(201);

    // 1. Single-target 8,000-char reply keeps full tail marker + originAlias attribution
    const tail = '_TAIL_8000';
    const full8000 = `${'M'.repeat(QUICK_COLLAB_LIMITS.MAX_REPLY_CHARS - tail.length)}${tail}`;
    const fullSend = await app.request(`${QUICK_COLLAB_API_PATH}/send?serverId=srv-1`, {
      method: 'POST',
      headers: userHeaders(user1Jwt),
      body: JSON.stringify({
        hostServerId: 'srv-1',
        hostSessionKey: 'deck_cd_brain',
        body: 'send 8000 chars',
        targets: [{ serverId: 'srv-1', sessionKey: 'deck_sub_sub1', alias: 'alpha' }],
      }),
    });
    const fullSendJson = (await fullSend.json()) as any;
    framesByServer.clear();
    await app.request(`${QUICK_COLLAB_API_PATH}/mirror-reply`, {
      method: 'POST',
      headers: daemonHeaders('srv-1', 'tok-srv-1'),
      body: JSON.stringify({
        messageId: fullSendJson.results[0].messageId,
        correlationId: fullSendJson.correlationId,
        originServerId: 'srv-1',
        originSessionKey: 'deck_cd_brain',
        fromServerId: 'srv-1',
        fromSessionKey: 'deck_sub_sub1',
        replyText: full8000,
        hopCount: 1,
      }),
    });
    const fullFanIn = (framesByServer.get('srv-1') ?? []).filter(
      (f) => f.type === QUICK_COLLAB_WS_MSG.DELIVER && (f as any).message.batchId === `fanin:${fullSendJson.batchId}`,
    ) as any[];
    expect(fullFanIn).toHaveLength(1);
    expect(fullFanIn[0].message.originAlias).toBe('alpha');
    expect(fullFanIn[0].message.coveredReplyMessageIds).toEqual([fullSendJson.results[0].messageId]);
    expect(fullFanIn[0].message.coveredOutboundCorrelationIds).toEqual([fullSendJson.correlationId]);
    expect([...fullFanIn[0].message.body].length).toBeLessThanOrEqual(QUICK_COLLAB_LIMITS.MAX_REPLY_CHARS);
    expect(fullFanIn[0].message.body).toContain('Original message to @alpha: send 8000 chars');
    expect(fullFanIn[0].message.body).toContain('Reply from @alpha: MMM');

    // 2. Single-target zero-reply timeout (90s) -> late reply at 91s still delivers ONCE via host-relay:
    const singleTimeout = await app.request(`${QUICK_COLLAB_API_PATH}/send?serverId=srv-1`, {
      method: 'POST',
      headers: userHeaders(user1Jwt),
      body: JSON.stringify({
        hostServerId: 'srv-1',
        hostSessionKey: 'deck_cd_brain',
        body: 'slow single target',
        targets: [{ serverId: 'srv-1', sessionKey: 'deck_sub_sub1', alias: 'alpha' }],
      }),
    });
    const singleTimeoutJson = (await singleTimeout.json()) as any;
    for (const m of fake.messages) {
      if (m.batch_id === singleTimeoutJson.batchId) {
        m.fan_in_flushed_at = 5_000;
      }
    }
    framesByServer.clear();
    await app.request(`${QUICK_COLLAB_API_PATH}/mirror-reply`, {
      method: 'POST',
      headers: daemonHeaders('srv-1', 'tok-srv-1'),
      body: JSON.stringify({
        messageId: singleTimeoutJson.results[0].messageId,
        correlationId: singleTimeoutJson.correlationId,
        originServerId: 'srv-1',
        originSessionKey: 'deck_cd_brain',
        fromServerId: 'srv-1',
        fromSessionKey: 'deck_sub_sub1',
        replyText: 'late reply after 90s timeout',
        hopCount: 1,
      }),
    });
    const lateSingle = (framesByServer.get('srv-1') ?? []).filter(
      (f) => f.type === QUICK_COLLAB_WS_MSG.DELIVER && (f as any).message.targetSessionKey === 'deck_cd_brain',
    ) as any[];
    expect(lateSingle).toHaveLength(1);
    expect(lateSingle[0].message.batchId).toBe(`host-relay:${singleTimeoutJson.results[0].messageId}`);
    expect(lateSingle[0].message.isWakeup).toBe(true);
    expect(lateSingle[0].message.coveredReplyMessageIds).toEqual([singleTimeoutJson.results[0].messageId]);
    expect(lateSingle[0].message.coveredOutboundCorrelationIds).toBeUndefined();
    expect(lateSingle[0].message.body).toBe('Relay from @alpha (mini):\nlate reply after 90s timeout');

    // 3. Multi-target partial timeout: alpha replied in fan-in, beta arrives late -> only beta delivered via host-relay:
    const multiTimeout = await app.request(`${QUICK_COLLAB_API_PATH}/send?serverId=srv-1`, {
      method: 'POST',
      headers: userHeaders(user1Jwt),
      body: JSON.stringify({
        hostServerId: 'srv-1',
        hostSessionKey: 'deck_cd_brain',
        body: 'two target partial timeout',
        targets: [
          { serverId: 'srv-1', sessionKey: 'deck_sub_sub1', alias: 'alpha' },
          { serverId: 'srv-2', sessionKey: 'deck_web_brain', alias: 'beta' },
        ],
      }),
    });
    const multiTimeoutJson = (await multiTimeout.json()) as any;
    const alphaMsg = multiTimeoutJson.results.find((r: any) => r.alias === 'alpha');
    const betaMsg = multiTimeoutJson.results.find((r: any) => r.alias === 'beta');
    // Alpha replied before timeout, then timeout flush stamped fan_in_flushed_at on both rows
    await app.request(`${QUICK_COLLAB_API_PATH}/mirror-reply`, {
      method: 'POST',
      headers: daemonHeaders('srv-1', 'tok-srv-1'),
      body: JSON.stringify({
        messageId: alphaMsg.messageId,
        correlationId: multiTimeoutJson.correlationId,
        originServerId: 'srv-1',
        originSessionKey: 'deck_cd_brain',
        fromServerId: 'srv-1',
        fromSessionKey: 'deck_sub_sub1',
        replyText: 'alpha on time',
        hopCount: 1,
      }),
    });
    for (const m of fake.messages) {
      if (m.batch_id === multiTimeoutJson.batchId) {
        m.fan_in_flushed_at = 5_000;
      }
    }
    framesByServer.clear();
    await app.request(`${QUICK_COLLAB_API_PATH}/mirror-reply`, {
      method: 'POST',
      headers: daemonHeaders('srv-2', 'tok-srv-2'),
      body: JSON.stringify({
        messageId: betaMsg.messageId,
        correlationId: multiTimeoutJson.correlationId,
        originServerId: 'srv-1',
        originSessionKey: 'deck_cd_brain',
        fromServerId: 'srv-2',
        fromSessionKey: 'deck_web_brain',
        replyText: 'beta late after partial timeout',
        hopCount: 1,
      }),
    });
    const lateBeta = (framesByServer.get('srv-1') ?? []).filter(
      (f) => f.type === QUICK_COLLAB_WS_MSG.DELIVER && (f as any).message.targetSessionKey === 'deck_cd_brain',
    ) as any[];
    expect(lateBeta).toHaveLength(1);
    expect(lateBeta[0].message.batchId).toBe(`host-relay:${betaMsg.messageId}`);
    expect(lateBeta[0].message.coveredReplyMessageIds).toEqual([betaMsg.messageId]);
    expect(lateBeta[0].message.coveredOutboundCorrelationIds).toBeUndefined();
    expect(lateBeta[0].message.body).toBe('Relay from @beta (linux):\nbeta late after partial timeout');

    // 3b. Real timeout flush + late reply + reconnect /pending redelivery MUST NOT include
    //     a reply that arrived AFTER flushFanInBatch rendered the wakeup body.
    const realTimeout = await app.request(`${QUICK_COLLAB_API_PATH}/send?serverId=srv-1`, {
      method: 'POST',
      headers: userHeaders(user1Jwt),
      body: JSON.stringify({
        hostServerId: 'srv-1',
        hostSessionKey: 'deck_cd_brain',
        body: 'real partial timeout coverage check',
        targets: [
          { serverId: 'srv-1', sessionKey: 'deck_sub_sub1', alias: 'alpha' },
          { serverId: 'srv-2', sessionKey: 'deck_web_brain', alias: 'beta' },
        ],
      }),
    });
    const realTimeoutJson = (await realTimeout.json()) as any;
    const rtAlpha = realTimeoutJson.results.find((r: any) => r.alias === 'alpha');
    const rtBeta = realTimeoutJson.results.find((r: any) => r.alias === 'beta');
    await app.request(`${QUICK_COLLAB_API_PATH}/mirror-reply`, {
      method: 'POST',
      headers: daemonHeaders('srv-1', 'tok-srv-1'),
      body: JSON.stringify({
        messageId: rtAlpha.messageId,
        correlationId: realTimeoutJson.correlationId,
        originServerId: 'srv-1',
        originSessionKey: 'deck_cd_brain',
        fromServerId: 'srv-1',
        fromSessionKey: 'deck_sub_sub1',
        replyText: 'alpha included in fanin',
        hopCount: 1,
      }),
    });
    // Force deadline due and run the real timeout sweeper.
    for (const m of fake.messages) {
      if (m.batch_id === realTimeoutJson.batchId) {
        m.fan_in_deadline_at = 1;
      }
    }
    expect(await sweepDueQuickCollabFanInBatches(fake.db, 10_000)).toBe(1);
    const firstFanInRow = fake.messages.find((m) => m.batch_id === `fanin:${realTimeoutJson.batchId}`);
    expect(firstFanInRow).toBeTruthy();
    expect(firstFanInRow!.body).toContain('alpha included in fanin');
    expect(firstFanInRow!.body).toContain('Pending/no reply: @beta');

    // Beta replies LATE after timeout flush.
    await app.request(`${QUICK_COLLAB_API_PATH}/mirror-reply`, {
      method: 'POST',
      headers: daemonHeaders('srv-2', 'tok-srv-2'),
      body: JSON.stringify({
        messageId: rtBeta.messageId,
        correlationId: realTimeoutJson.correlationId,
        originServerId: 'srv-1',
        originSessionKey: 'deck_cd_brain',
        fromServerId: 'srv-2',
        fromSessionKey: 'deck_web_brain',
        replyText: 'beta arrived after timeout',
        hopCount: 1,
      }),
    });

    // Reconnect /pending redelivery of the FIRST fan-in row MUST cover ONLY alpha, never beta.
    firstFanInRow!.status = QUICK_COLLAB_MESSAGE_STATUS.PENDING;
    firstFanInRow!.claim_token = null;
    firstFanInRow!.claim_expires_at = null;
    const pendingRes = await app.request(`${QUICK_COLLAB_API_PATH}/pending?limit=50`, {
      method: 'GET',
      headers: daemonHeaders('srv-1', 'tok-srv-1'),
    });
    expect(pendingRes.status).toBe(200);
    const pendingJson = (await pendingRes.json()) as any;
    const redeliveredFanIn = pendingJson.messages.find((m: any) => m.messageId === firstFanInRow!.id);
    expect(redeliveredFanIn).toBeTruthy();
    expect(redeliveredFanIn.coveredReplyMessageIds).toEqual([rtAlpha.messageId]);
    expect(redeliveredFanIn.coveredReplyMessageIds).not.toContain(rtBeta.messageId);
    expect(redeliveredFanIn.coveredOutboundCorrelationIds).toEqual([realTimeoutJson.correlationId]);

    // Legacy fanin: row with NULL covered_reply_ids omits coverage fields safely.
    firstFanInRow!.covered_reply_ids = null;
    const legacyPendingRes = await app.request(`${QUICK_COLLAB_API_PATH}/pending?limit=50`, {
      method: 'GET',
      headers: daemonHeaders('srv-1', 'tok-srv-1'),
    });
    const legacyPendingJson = (await legacyPendingRes.json()) as any;
    const legacyFanIn = legacyPendingJson.messages.find((m: any) => m.messageId === firstFanInRow!.id);
    expect(legacyFanIn.coveredReplyMessageIds).toBeUndefined();
    expect(legacyFanIn.coveredOutboundCorrelationIds).toBeUndefined();

    // 4. Fault injection: if inserting the host-relay row fails inside /mirror-reply, the entire
    //    transaction rolls back (source row stays un-mirrored) so retry creates exactly ONE host relay row.
    const faultSend = await app.request(`${QUICK_COLLAB_API_PATH}/send?serverId=srv-1`, {
      method: 'POST',
      headers: userHeaders(user1Jwt),
      body: JSON.stringify({
        hostServerId: 'srv-1',
        hostSessionKey: 'deck_cd_brain',
        body: 'fault injection late reply',
        targets: [{ serverId: 'srv-1', sessionKey: 'deck_sub_sub1', alias: 'alpha' }],
      }),
    });
    const faultJson = (await faultSend.json()) as any;
    const faultMsgId = faultJson.results[0].messageId;
    for (const m of fake.messages) {
      if (m.batch_id === faultJson.batchId) {
        m.fan_in_flushed_at = 5_000;
      }
    }

    const origTransaction = fake.db.transaction;
    const origQueryOne = fake.db.queryOne;
    let shouldFailHostRelayInsert = true;
    (fake.db as any).transaction = async (fn: (tx: any) => Promise<any>) => {
      const snapshot = fake.messages.map((m) => ({ ...m }));
      try {
        return await fn(fake.db);
      } catch (err) {
        fake.messages.splice(0, fake.messages.length, ...snapshot);
        throw err;
      }
    };
    (fake.db as any).queryOne = async (sql: string, params: unknown[] = []) => {
      if (
        shouldFailHostRelayInsert
        && sql.includes('INSERT INTO quick_collab_messages')
        && params[3] === `host-relay:${faultMsgId}`
      ) {
        shouldFailHostRelayInsert = false;
        throw new Error('simulated host-relay insert failure');
      }
      return origQueryOne.call(fake.db, sql, params);
    };

    try {
      framesByServer.clear();
      __resetQuickCollabDaemonStateForTests();
      const targetRec = {
        name: 'deck_sub_sub1',
        projectName: 'cd',
        role: 'sub',
        agentType: 'claude-code',
        projectDir: '/tmp/cd',
        state: 'idle',
        restarts: 0,
        createdAt: 1,
        updatedAt: 1,
      };
      const daemonStatuses: number[] = [];
      const daemonDeps = {
        getSession: (name: string) => (name === 'deck_sub_sub1' ? (targetRec as any) : null),
        dispatchMessage: async () => 'sent' as const,
        loadCredential: async () => ({ serverId: 'srv-1', serverUrl: 'http://local.test', token: 'tok-srv-1' }),
        mirrorRetryDelaysMs: [10, 20],
        now: () => now,
        fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
          const urlStr = String(url);
          const reqPath = urlStr.replace('http://local.test', '');
          const res = await app.request(reqPath, {
            method: init?.method ?? 'POST',
            headers: daemonHeaders('srv-1', 'tok-srv-1'),
            body: typeof init?.body === 'string' ? init.body : undefined,
          });
          if (reqPath.endsWith('/mirror-reply')) daemonStatuses.push(res.status);
          return res;
        }) as typeof fetch,
      };

      // Deliver through real daemon, let target complete turn -> daemon hits 500 rollback
      // and AUTOMATICALLY retries with the same messageId until 200 succeeds (exact 1 host-relay).
      expect(await deliverQuickCollabPayload({
        messageId: faultMsgId,
        correlationId: faultJson.correlationId,
        threadId: faultJson.threadId,
        batchId: faultJson.batchId,
        wakeHostOnReply: true,
        originServerId: 'srv-1',
        originServerName: 'mini',
        originSessionKey: 'deck_cd_brain',
        originAlias: 'cd',
        targetServerId: 'srv-1',
        targetSessionKey: 'deck_sub_sub1',
        targetKind: 'sub',
        targetAlias: 'alpha',
        body: 'fault injection late reply',
        hopCount: 1,
        expiresAt: now + 60_000,
        createdAt: now,
      }, daemonDeps)).toBe('delivered');

      handleQuickCollabTimelineEvent({
        sessionId: 'deck_sub_sub1',
        type: 'user.message',
        payload: { clientMessageId: quickCollabDispatchMessageId(faultMsgId) },
      } as any, daemonDeps);
      handleQuickCollabTimelineEvent({
        sessionId: 'deck_sub_sub1',
        type: 'assistant.text',
        payload: { text: 'late reply surviving tx rollback', streaming: false },
      } as any, daemonDeps);
      handleQuickCollabTimelineEvent({
        sessionId: 'deck_sub_sub1',
        type: 'session.state',
        payload: { state: 'idle' },
      } as any, daemonDeps);

      await new Promise((r) => setTimeout(r, 80));
      expect(daemonStatuses).toEqual([500, 200]);
      expect(getPendingMirrorReplyRetryCount()).toBe(0);
      expect(fake.messages.filter((m) => m.batch_id === `host-relay:${faultMsgId}`)).toHaveLength(1);
      const retriedDelivers = (framesByServer.get('srv-1') ?? []).filter(
        (f) => f.type === QUICK_COLLAB_WS_MSG.DELIVER && (f as any).message.batchId === `host-relay:${faultMsgId}`,
      );
      expect(retriedDelivers).toHaveLength(1);
      __resetQuickCollabDaemonStateForTests();
    } finally {
      (fake.db as any).transaction = origTransaction;
      (fake.db as any).queryOne = origQueryOne;
    }
  });
});
