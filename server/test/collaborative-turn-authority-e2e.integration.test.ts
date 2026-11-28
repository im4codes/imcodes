/**
 * Complete 16-scenario live-stack E2E simulation & integration suite for:
 * - Stage 1 + Hotfixes: Whole-server REST server-admin escalation blocks, /notify spoof guards,
 *   zero SQLite JWT storage, restored Participant (machine-group & direct) execute/file/GUI parity
 *   vs Viewer / exec_enabled=false denial, and Participant MCP/Skill usability.
 * - Stage 2: Pure in-memory, server-stateful, opaque tree-scoped single-turn grants (`trg_...`),
 *   main + child + nested sub-session inheritance, immediate revocation on sender switch / full-tree
 *   idle / WS disconnect, concurrent multi-project isolation, and fail-closed mixed-sender protection.
 * - Stage 3: Per-(server_id, user_id) symmetric self-protection toggle (`blockPrivateDevices`),
 *   enforcing same-shared-group exemption, unshared & different-group isolation, multi-group overlap,
 *   dynamic group membership revocation, and multi-participant independence (P1 ON vs P2 OFF).
 *
 * Strictly isolated from `/home/dev/.imcodes` via scoped `IMCODES_HOME` + before/after SHA-256 guards.
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { WebSocket } from 'ws';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { buildApp, setupWebSocketUpgrade } from '../src/index.js';
import { createDatabase, type Database } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrate.js';
import { createServer, createUser, upsertDbSession } from '../src/db/queries.js';
import { createOrUpdateShare, revokeShare } from '../src/db/tab-sharing.js';
import { generateControlledNodeId } from '../src/services/controlled-node-identity.js';
import { randomHex, signJwt, verifyJwt } from '../src/security/crypto.js';
import { WsBridge } from '../src/ws/bridge.js';
import { defaultPortForwardRouter } from '../src/ws/port-forward-router.js';
import { PostgresPortForwardClusterStore } from '../src/ws/port-forward-cluster.js';
import {
  clearTurnAuthorityGrantsForTests,
  revokeTurnAuthorityGrantByToken,
} from '../src/share/shared-machine-authority.js';
import serverLogger from '../src/util/logger.js';
import type { Env } from '../src/env.js';

import { DAEMON_COMMAND_TYPES } from '../../shared/daemon-command-types.js';
import { DAEMON_MSG } from '../../shared/daemon-events.js';
import { P2P_WORKFLOW_MSG } from '../../shared/p2p-workflow-messages.js';
import { DAEMON_TOKEN_ROUTE_NOT_ALLOWED } from '../../shared/daemon-token-routes.js';
import { daemonServerAuthHeaders } from '../../shared/daemon-server-auth.js';
import {
  NODE_ROLE,
  type RemoteExecRequest,
  type RemoteExecResult,
} from '../../shared/remote-exec.js';
import {
  MACHINE_DENIAL_REASON,
} from '../../shared/machine-access-policy.js';
import {
  PORT_FORWARD_API_PATH,
  PORT_FORWARD_ERRORS,
  PORT_FORWARD_MSG,
  PORT_FORWARD_TRANSPORT_PREF,
} from '../../shared/port-forward.js';
import {
  FILE_TRANSFER_DIRECTORY_CAPABILITY,
  FILE_TRANSFER_DIRECTORY_QUERY_CAPABILITY,
  FILE_TRANSFER_DOWNLOAD_STREAM_CAPABILITY,
  FILE_TRANSFER_MSG,
  FILE_TRANSFER_PATH_HANDLE_CAPABILITY,
  FILE_TRANSFER_UPLOAD_FETCH_CAPABILITY,
  validateControlledFileTransferRequest,
} from '../../shared/transport/file-transfer.js';
import {
  OWNER_MACHINE_AUTHORITY_FIELD,
  SHARED_MACHINE_AUTHORITY_ACTOR_KIND,
  SHARED_MACHINE_AUTHORITY_FIELD,
  SHARED_MACHINE_AUTHORITY_HEADER,
  TURN_AUTHORITY_REVOKE_CAPABILITY_V1,
  TURN_AUTHORITY_TOKEN_PREFIX,
} from '../../shared/shared-machine-authority.js';
import { AGENT_MCP_MSG } from '../../shared/agent-mcp.js';
import { AGENT_SKILLS_MSG } from '../../shared/agent-skills.js';
import {
  CAPABILITY_MCP_TOOL,
  type CapabilityService,
} from '../../shared/capability-management.js';
import { MCP_TOOL_CATALOG_MODES } from '../../shared/mcp-tool-discovery.js';
import { MCP_ERROR_REASONS } from '../../shared/memory-mcp-errors.js';
import { MEMORY_MCP_TOOL_NAMES } from '../../shared/memory-mcp-contracts.js';
import { ALIAS_MCP_TOOLS } from '../../shared/alias-types.js';
import { aliasExpansionModeFor, expandForAgent } from '../../shared/alias-expand.js';
import { HOOK_SESSION_CREDENTIAL_ERROR, HOOK_SESSION_CREDENTIAL_HEADER } from '../../shared/hook-session-credential.js';
import { redactSensitiveText } from '../../shared/redact-secrets.js';
import type { ShareTarget } from '../../shared/tab-sharing.js';

import { MachineExecWorker } from '../../src/node/machine-exec-worker.js';
import {
  handleFileDirectoryList,
  handleFileDownload,
  handleFileDownloadStream,
  handleFilePathHandle,
  handleFileUploadFetch,
  type FileTransferSender,
} from '../../src/daemon/file-transfer-handler.js';
import { createDaemonMachineToolDeps } from '../../src/daemon/machine-mcp-deps.js';
import { createMemoryMcpServer } from '../../src/daemon/memory-mcp-server.js';
import type { McpRuntimeCaller } from '../../src/daemon/memory-mcp-caller.js';
import { aliasMcpList } from '../../src/daemon/alias-mcp-client.js';
import { createServerCapabilityService } from '../../src/capability/server-capability-service.js';
import {
  bindTreeTurnAuthority,
  clearAllDaemonTurnAuthoritiesOnDisconnect,
  clearProcessSharedMachineAuthoritiesForTests,
  markTreeSessionActive,
  markTreeSessionIdle,
  readActiveTreeAuthorityForSession,
  resolveSessionEffectiveSharedMachineAuthority,
} from '../../src/daemon/shared-machine-authority-context.js';
import {
  closeHookServer,
  startHookServer,
} from '../../src/daemon/hook-server.js';
import { setActiveServerLink } from '../../src/daemon/active-server-link.js';
import { removeSession, upsertSession, type SessionRecord } from '../../src/store/session-store.js';
import { closeSessionDb, openSessionDbForWrite } from '../../src/store/session-store-db.js';
import { resolveImcodesHome } from '../../src/util/windows-daemon-lock.js';

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');
const hex = (bytes: number): string => randomBytes(bytes).toString('hex');
const JWT_KEY = 'collab-e2e-jwt-signing-key-32bytes!!';
const BOT_KEY = hex(32);

const REAL_IMCODES_DIR = join(homedir(), '.imcodes');
const PROTECTED_DEFAULT_FILES = ['server.json', 'sessions.db', 'sessions.sqlite'] as const;

function snapshotDefaultImcodesHashes(): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const name of PROTECTED_DEFAULT_FILES) {
    const p = join(REAL_IMCODES_DIR, name);
    out[name] = existsSync(p) ? createHash('sha256').update(readFileSync(p)).digest('hex') : null;
  }
  return out;
}

function mcpPayload(res: { content?: unknown[]; structuredContent?: unknown; isError?: boolean }): Record<string, unknown> {
  if (res.structuredContent && typeof res.structuredContent === 'object') {
    return res.structuredContent as Record<string, unknown>;
  }
  const first = Array.isArray(res.content) ? (res.content[0] as { text?: string } | undefined) : undefined;
  if (!first?.text) return {};
  try {
    return JSON.parse(first.text) as Record<string, unknown>;
  } catch {
    throw new Error(`Non-JSON MCP tool result (isError=${String(res.isError)}): ${first.text}`);
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

interface HostDaemonClient {
  serverId: string;
  token: string;
  ws: WebSocket;
  received: Array<Record<string, unknown>>;
  sent: Array<Record<string, unknown>>;
  sendJson: (msg: Record<string, unknown>) => void;
  waitForCommand: (predicate: (msg: Record<string, unknown>) => boolean, timeoutMs?: number) => Promise<Record<string, unknown>>;
  close: () => Promise<void>;
}

interface ControlledNodeClient {
  serverId: string;
  nodeId: string;
  token: string;
  ws: WebSocket;
  close: () => Promise<void>;
}

interface BrowserWsClient {
  ws: WebSocket;
  messages: Array<Record<string, unknown>>;
  close: () => Promise<void>;
}

let db: Database;
let httpServer: HttpServer;
let baseUrl: string;
let wsBaseUrl: string;
let scopedRoot: string;
let scopedImcodesHome: string;
let controlledFsRoot: string;
let prevImcodesHome: string | undefined;
let initialDefaultHashes: Record<string, string | null>;
const capturedLogLines: string[] = [];

const tag = randomHex(4);

// Users
const OWNER_O = `usr-o-${tag}`;
const PART_P1 = `usr-p1-${tag}`;
const PART_P2 = `usr-p2-${tag}`;
const VIEWER_V = `usr-v-${tag}`;
const OTHER_P3 = `usr-p3-${tag}`;

// Teams / Machine Groups
let TEAM_1 = ''; // {O, P1, P2}
let TEAM_2 = ''; // {O, P3}
let TEAM_3 = ''; // {O, P1}
let TEAM_P1_EXTRA = ''; // {P1} (solo group for P1 on E2)

// Full Hosts
const HOST_X = { id: `srv-hostx-${tag}`, token: `tok-hostx-${tag}` };
const HOST_A = { id: `srv-hosta-${tag}`, token: `tok-hosta-${tag}` };

// Controlled Nodes
const NODE_B = { id: `ctl-b-${tag}`, token: `tok-ctlb-${tag}`, nodeId: '' }; // O unshared
const NODE_B2 = { id: `ctl-b2-${tag}`, token: `tok-ctlb2-${tag}`, nodeId: '' }; // O Team 2 ONLY
const NODE_C = { id: `ctl-c-${tag}`, token: `tok-ctlc-${tag}`, nodeId: '' }; // O Team 1 + Team 2 (multi-group)
const NODE_D = { id: `ctl-d-${tag}`, token: `tok-ctld-${tag}`, nodeId: '' }; // O direct P1 participant (exec_granted=false), V viewer
const NODE_E = { id: `ctl-e-${tag}`, token: `tok-ctle-${tag}`, nodeId: '' }; // P1 unshared
const NODE_E2 = { id: `ctl-e2-${tag}`, token: `tok-ctle2-${tag}`, nodeId: '' }; // P1 Team 3 + Team P1-Extra (multi-group)
const NODE_F = { id: `ctl-f-${tag}`, token: `tok-ctlf-${tag}`, nodeId: '' }; // P2 unshared
const NODE_G = { id: `ctl-g-${tag}`, token: `tok-ctlg-${tag}`, nodeId: '' }; // O Team 1, exec_enabled=false

// Host A sessions (test-session-guard.ts compliant: ^deck_e2e / ^deck_sub_e2e_)
const PROJ1_MAIN = `deck_e2e_p1_${tag}_brain`;
const PROJ1_CHILD = `deck_sub_e2e_c1_${tag}`;
const PROJ1_NESTED = `deck_sub_e2e_n1_${tag}`;
const PROJ1_SHELL = `deck_e2e_sh1_${tag}_w1`;
const PROJ2_MAIN = `deck_e2e_p2_${tag}_brain`;
const PROJ2_CHILD = `deck_sub_e2e_c2_${tag}`;
const PROJ2_SHELL = `deck_e2e_sh2_${tag}_w1`;
const PROJ3_MAIN = `deck_e2e_p3_${tag}_brain`;
const PROJ3_CHILD = `deck_sub_e2e_c3_${tag}`;
const HOSTX_MAIN = `deck_e2e_hostx_${tag}_brain`;

// Share Targets
const SHARE_P1_P1: ShareTarget = { kind: 'main', serverId: HOST_A.id, sessionName: PROJ1_MAIN };
const SHARE_P2_P1: ShareTarget = { kind: 'main', serverId: HOST_A.id, sessionName: PROJ1_MAIN };
const SHARE_V_P1: ShareTarget = { kind: 'main', serverId: HOST_A.id, sessionName: PROJ1_MAIN };
const SHARE_P1_P2: ShareTarget = { kind: 'main', serverId: HOST_A.id, sessionName: PROJ2_MAIN };
const SHARE_P2_P3: ShareTarget = { kind: 'main', serverId: HOST_A.id, sessionName: PROJ3_MAIN };
const SHARE_P1_SH1: ShareTarget = { kind: 'main', serverId: HOST_A.id, sessionName: PROJ1_SHELL };
const SHARE_P2_SH2: ShareTarget = { kind: 'main', serverId: HOST_A.id, sessionName: PROJ2_SHELL };
const SHARE_V_WHOLE: ShareTarget = { kind: 'server', serverId: HOST_A.id };

// Aliases & Verification Machines (alias name limit is 20 chars)
const ALIAS_O = `o_sec_${tag}`;
const ALIAS_P1 = `p1_sec_${tag}`;
const ALIAS_P2 = `p2_sec_${tag}`;
const ALIAS_SHARED = 'shared_name';
let VM_O_PRIV = '';
let VM_O_SHARED_C = '';
let VM_P1_PRIV = '';
let VM_P1_E2 = '';
let VM_P2_PRIV = '';

// Live connected WS clients
let daemonX: HostDaemonClient;
let daemonA: HostDaemonClient;
const controlledNodes = new Map<string, ControlledNodeClient>();

function userHeaders(userId: string): Record<string, string> {
  return {
    Authorization: `Bearer ${signJwt({ sub: userId, type: 'web' }, JWT_KEY, 3600)}`,
    'Content-Type': 'application/json',
  };
}

function daemonHttpHeaders(serverId: string, token: string, turnAuthority?: string): Record<string, string> {
  return {
    ...daemonServerAuthHeaders({ serverId, token }),
    'Content-Type': 'application/json',
    ...(turnAuthority ? { [SHARED_MACHINE_AUTHORITY_HEADER]: turnAuthority } : {}),
  };
}

async function seedControlled(
  id: string,
  ownerId: string,
  label: string,
  token: string,
  execEnabled: boolean,
  hostServerId: string | null = null,
): Promise<string> {
  const nodeId = generateControlledNodeId();
  await db.execute(
    `INSERT INTO servers
       (id, user_id, name, token_hash, status, last_heartbeat_at, created_at, node_role, exec_enabled, ref_name, display_name, os, node_id, host_server_id)
     VALUES ($1,$2,$3,$4,'online',$5,$5,$6,$7,$8,$3,'linux',$9,$10)`,
    [id, ownerId, label, sha256(token), Date.now(), NODE_ROLE.CONTROLLED, execEnabled, `ref-${id}`, nodeId, hostServerId],
  );
  return nodeId;
}

async function createTeam(name: string, ownerId: string, members: Array<{ userId: string; role: 'member' | 'admin' }>): Promise<string> {
  const teamId = `team-${hex(6)}`;
  const now = Date.now();
  await db.execute(`INSERT INTO teams (id, name, owner_id, plan, created_at) VALUES ($1,$2,$3,'free',$4)`, [teamId, name, ownerId, now]);
  await db.execute(`INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES ($1,$2,'owner',$3)`, [teamId, ownerId, now]);
  for (const m of members) {
    await db.execute(`INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES ($1,$2,$3,$4)`, [teamId, m.userId, m.role, now]);
  }
  return teamId;
}

async function addToGroup(serverId: string, teamId: string): Promise<void> {
  await db.execute('INSERT INTO machine_groups (server_id, team_id, added_at) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [serverId, teamId, Date.now()]);
}

async function removeFromGroup(serverId: string, teamId: string): Promise<void> {
  await db.execute('DELETE FROM machine_groups WHERE server_id = $1 AND team_id = $2', [serverId, teamId]);
}

async function connectHostDaemon(serverId: string, token: string): Promise<HostDaemonClient> {
  const ws = new WebSocket(`${wsBaseUrl}/api/server/${serverId}/ws`);
  const received: Array<Record<string, unknown>> = [];
  const sent: Array<Record<string, unknown>> = [];
  const pfRoles = new Map<string, string>();
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  ws.on('message', (raw) => {
    let msg: Record<string, unknown>;
    try { msg = JSON.parse(String(raw)) as Record<string, unknown>; } catch { return; }
    received.push(msg);
    if (msg.type === PORT_FORWARD_MSG.PREPARE) {
      pfRoles.set(String(msg.tunnelId), String(msg.role));
      queueMicrotask(() => ws.send(JSON.stringify({
        type: PORT_FORWARD_MSG.READY,
        tunnelId: msg.tunnelId,
        role: msg.role,
        ...(msg.role === 'listen' ? { listenPort: 46100 + Math.floor(Math.random() * 500) } : {}),
        publicKey: 'p'.repeat(44),
        keyProof: 'k'.repeat(43),
        identityPublicKey: 'i'.repeat(44),
        identitySignature: 's'.repeat(86),
        candidates: [],
      })));
    } else if (msg.type === PORT_FORWARD_MSG.CONNECT) {
      queueMicrotask(() => {
        if (msg.role === 'target') {
          ws.send(JSON.stringify({ type: PORT_FORWARD_MSG.TARGET_READY, tunnelId: msg.tunnelId }));
        }
        ws.send(JSON.stringify({
          type: PORT_FORWARD_MSG.ESTABLISHED,
          tunnelId: msg.tunnelId,
          role: msg.role,
          transportMode: 'relay',
          ...(msg.role === 'listen' ? { listenPort: 46200 } : {}),
        }));
      });
    } else if (msg.type === PORT_FORWARD_MSG.CLOSE) {
      const role = msg.role ?? pfRoles.get(String(msg.tunnelId)) ?? 'listen';
      queueMicrotask(() => ws.send(JSON.stringify({ type: PORT_FORWARD_MSG.CLOSE_ACK, tunnelId: msg.tunnelId, role })));
    } else if (msg.type === AGENT_MCP_MSG.LIST_REQUEST) {
      queueMicrotask(() => ws.send(JSON.stringify({
        type: AGENT_MCP_MSG.LIST_RESPONSE,
        requestId: msg.requestId,
        servers: [{ name: 'local-echo', transport: 'stdio', envNames: [], headerNames: [], agents: ['claude-code'] }],
        agents: [{ agent: 'claude-code', displayName: 'Claude Code' }],
      })));
    } else if (msg.type === AGENT_MCP_MSG.RUN_REQUEST) {
      queueMicrotask(() => ws.send(JSON.stringify({
        type: AGENT_MCP_MSG.RUN_RESPONSE,
        requestId: msg.requestId,
        ok: true,
        results: [{ agent: 'claude-code', ok: true }],
      })));
    } else if (msg.type === AGENT_SKILLS_MSG.LIST_REQUEST) {
      queueMicrotask(() => ws.send(JSON.stringify({
        type: AGENT_SKILLS_MSG.LIST_RESPONSE,
        requestId: msg.requestId,
        skills: [{ name: 'e2e-skill', description: 'e2e' }],
      })));
    } else if (msg.type === AGENT_SKILLS_MSG.RUN_REQUEST) {
      queueMicrotask(() => ws.send(JSON.stringify({
        type: AGENT_SKILLS_MSG.RUN_RESPONSE,
        requestId: msg.requestId,
        ok: true,
        output: 'ok',
        skills: [],
      })));
    }
  });
  ws.send(JSON.stringify({ type: 'auth', serverId, token }));
  await waitFor(() => WsBridge.find(serverId)?.isDaemonConnected() === true, 4_000, `daemon auth ${serverId}`);
  ws.send(JSON.stringify({
    type: P2P_WORKFLOW_MSG.DAEMON_HELLO,
    daemonId: serverId,
    helloEpoch: 1,
    sentAt: Date.now(),
    capabilities: [TURN_AUTHORITY_REVOKE_CAPABILITY_V1],
  }));
  await waitFor(() => WsBridge.find(serverId)?.hasDaemonCapability(TURN_AUTHORITY_REVOKE_CAPABILITY_V1) === true, 4_000, `daemon hello ${serverId}`);
  return {
    serverId,
    token,
    ws,
    received,
    sent,
    sendJson: (m) => {
      sent.push(m);
      ws.send(JSON.stringify(m));
    },
    waitForCommand: async (predicate, timeoutMs = 4_000) => {
      await waitFor(() => received.some(predicate), timeoutMs, 'host daemon command');
      return [...received].reverse().find(predicate)!;
    },
    close: async () => {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        await new Promise<void>((resolve) => {
          ws.once('close', () => resolve());
          ws.close();
        });
      }
    },
  };
}

async function connectControlledNode(serverId: string, nodeId: string, token: string): Promise<ControlledNodeClient> {
  const ws = new WebSocket(`${wsBaseUrl}/api/server/${serverId}/ws`);
  const pfRoles = new Map<string, string>();
  const nodeDir = join(controlledFsRoot, serverId);
  mkdirSync(nodeDir, { recursive: true });
  writeFileSync(join(nodeDir, 'node-marker.txt'), `hello-from-${serverId}`, 'utf8');

  const execWorker = new MachineExecWorker(async (req: RemoteExecRequest): Promise<RemoteExecResult> => ({
    requestId: req.requestId,
    ok: true,
    exitCode: 0,
    stdout: `executed:${serverId}:${req.command}`,
    stderr: '',
    durationMs: 1,
  }));
  const fileSender: FileTransferSender = {
    send: (msg) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
    },
  };

  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  ws.on('message', (raw) => {
    let msg: Record<string, unknown>;
    try { msg = JSON.parse(String(raw)) as Record<string, unknown>; } catch { return; }
    if (msg.type === DAEMON_COMMAND_TYPES.MACHINE_EXEC) {
      void execWorker.handle(msg, (chunk) => {
        ws.send(JSON.stringify({ type: DAEMON_MSG.MACHINE_EXEC_CHUNK, correlationId: msg.correlationId, ...chunk }));
      }).then((reply) => {
        ws.send(JSON.stringify({ type: DAEMON_MSG.MACHINE_EXEC_RESULT, correlationId: msg.correlationId, ...reply }));
      });
      return;
    }
    if (msg.type === DAEMON_COMMAND_TYPES.COMPUTER_USE) {
      queueMicrotask(() => ws.send(JSON.stringify({
        type: DAEMON_MSG.COMPUTER_USE_RESULT,
        correlationId: msg.correlationId,
        ok: true,
        tool: msg.tool,
        content: [{ type: 'text', text: `cu:${serverId}:${String(msg.tool)}` }],
        durationMs: 2,
      })));
      return;
    }
    if (msg.type === PORT_FORWARD_MSG.PREPARE) {
      pfRoles.set(String(msg.tunnelId), String(msg.role));
      queueMicrotask(() => ws.send(JSON.stringify({
        type: PORT_FORWARD_MSG.READY,
        tunnelId: msg.tunnelId,
        role: msg.role,
        ...(msg.role === 'listen' ? { listenPort: 46300 } : {}),
        publicKey: 'p'.repeat(44),
        keyProof: 'k'.repeat(43),
        identityPublicKey: 'i'.repeat(44),
        identitySignature: 's'.repeat(86),
        candidates: [],
      })));
      return;
    }
    if (msg.type === PORT_FORWARD_MSG.CONNECT) {
      queueMicrotask(() => {
        if (msg.role === 'target') ws.send(JSON.stringify({ type: PORT_FORWARD_MSG.TARGET_READY, tunnelId: msg.tunnelId }));
        ws.send(JSON.stringify({
          type: PORT_FORWARD_MSG.ESTABLISHED,
          tunnelId: msg.tunnelId,
          role: msg.role,
          transportMode: 'relay',
          ...(msg.role === 'listen' ? { listenPort: 46300 } : {}),
        }));
      });
      return;
    }
    if (msg.type === PORT_FORWARD_MSG.CLOSE) {
      const role = msg.role ?? pfRoles.get(String(msg.tunnelId)) ?? 'target';
      queueMicrotask(() => ws.send(JSON.stringify({ type: PORT_FORWARD_MSG.CLOSE_ACK, tunnelId: msg.tunnelId, role })));
      return;
    }
    if (
      msg.type === FILE_TRANSFER_MSG.UPLOAD_FETCH
      || msg.type === 'file.download'
      || msg.type === FILE_TRANSFER_MSG.DOWNLOAD_STREAM
      || msg.type === FILE_TRANSFER_MSG.DIRECTORY_LIST
      || msg.type === FILE_TRANSFER_MSG.PATH_HANDLE
    ) {
      const parsed = validateControlledFileTransferRequest(msg);
      if (!parsed.ok) return;
      if (parsed.value.type === FILE_TRANSFER_MSG.UPLOAD_FETCH) {
        void handleFileUploadFetch(parsed.value as unknown as Record<string, unknown>, fileSender);
      } else if (parsed.value.type === 'file.download') {
        void handleFileDownload(parsed.value as unknown as Record<string, unknown>, fileSender);
      } else if (parsed.value.type === FILE_TRANSFER_MSG.DOWNLOAD_STREAM) {
        void handleFileDownloadStream(parsed.value as unknown as Record<string, unknown>, fileSender);
      } else if (parsed.value.type === FILE_TRANSFER_MSG.DIRECTORY_LIST) {
        void handleFileDirectoryList(parsed.value as unknown as Record<string, unknown>, fileSender);
      } else if (parsed.value.type === FILE_TRANSFER_MSG.PATH_HANDLE) {
        void handleFilePathHandle(parsed.value as unknown as Record<string, unknown>, fileSender);
      }
    }
  });
  ws.send(JSON.stringify({
    type: 'auth',
    serverId,
    token,
    capabilities: [
      FILE_TRANSFER_UPLOAD_FETCH_CAPABILITY,
      FILE_TRANSFER_DOWNLOAD_STREAM_CAPABILITY,
      FILE_TRANSFER_PATH_HANDLE_CAPABILITY,
      FILE_TRANSFER_DIRECTORY_CAPABILITY,
      FILE_TRANSFER_DIRECTORY_QUERY_CAPABILITY,
    ],
  }));
  await waitFor(() => WsBridge.find(serverId)?.isDaemonConnected() === true, 4_000, `node auth ${serverId}`);
  return {
    serverId,
    nodeId,
    token,
    ws,
    close: async () => {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        await new Promise<void>((resolve) => {
          ws.once('close', () => resolve());
          ws.close();
        });
      }
    },
  };
}

async function openOwnerBrowserWs(userId: string, serverId: string): Promise<BrowserWsClient> {
  const res = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
    method: 'POST',
    headers: userHeaders(userId),
    body: JSON.stringify({ serverId }),
  });
  expect(res.status).toBe(200);
  const { ticket } = (await res.json()) as { ticket: string };
  const ws = new WebSocket(`${wsBaseUrl}/api/server/${serverId}/ws?ticket=${encodeURIComponent(ticket)}`, {
    headers: { Origin: baseUrl },
  });
  const messages: Array<Record<string, unknown>> = [];
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  ws.on('message', (raw) => {
    try { messages.push(JSON.parse(String(raw)) as Record<string, unknown>); } catch { /* ignore binary */ }
  });
  return {
    ws,
    messages,
    close: async () => {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        await new Promise<void>((resolve) => {
          ws.once('close', () => resolve());
          ws.close();
        });
      }
    },
  };
}

async function openShareBrowserWs(userId: string, target: ShareTarget): Promise<BrowserWsClient> {
  const res = await fetch(`${baseUrl}/api/shares/ws-ticket`, {
    method: 'POST',
    headers: userHeaders(userId),
    body: JSON.stringify({ target }),
  });
  expect(res.status).toBe(200);
  const { ticket } = (await res.json()) as { ticket: string };
  const ws = new WebSocket(`${wsBaseUrl}/api/server/${target.serverId}/ws?ticket=${encodeURIComponent(ticket)}`, {
    headers: { Origin: baseUrl },
  });
  const messages: Array<Record<string, unknown>> = [];
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  ws.on('message', (raw) => {
    try { messages.push(JSON.parse(String(raw)) as Record<string, unknown>); } catch { /* ignore */ }
  });
  return {
    ws,
    messages,
    close: async () => {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        await new Promise<void>((resolve) => {
          ws.once('close', () => resolve());
          ws.close();
        });
      }
    },
  };
}

/** Drive a real browser WS send -> real WsBridge -> real Host Daemon WS -> bind real daemon RAM tree state -> return opaque trg_ token. */
async function triggerLiveTurn(params: {
  hostDaemon: HostDaemonClient;
  browserWs: BrowserWsClient;
  sessionName: string;
  actorKind: 'owner' | 'participant';
  actorUserId: string;
  markPreviousIdle?: boolean;
}): Promise<string> {
  if (params.markPreviousIdle !== false) {
    // Prior sequential turn on this session completed cleanly before the next message arrives.
    markTreeSessionIdle(params.sessionName);
  }
  const commandId = `cmd-${hex(6)}`;
  params.browserWs.ws.send(JSON.stringify({
    type: 'session.send',
    sessionName: params.sessionName,
    commandId,
    text: `live-turn-${commandId}`,
  }));
  const frame = await params.hostDaemon.waitForCommand(
    (m) => m.type === 'session.send' && m.commandId === commandId && m.sessionName === params.sessionName,
  );
  const token = String(
    params.actorKind === 'owner'
      ? frame[OWNER_MACHINE_AUTHORITY_FIELD] ?? ''
      : frame[SHARED_MACHINE_AUTHORITY_FIELD] ?? '',
  );
  expect(token.startsWith(TURN_AUTHORITY_TOKEN_PREFIX)).toBe(true);
  expect(token.includes('.')).toBe(false);
  expect(verifyJwt(token, JWT_KEY)).toBeNull();

  // Mirror exact Host Daemon session-manager binding in isolated RAM
  bindTreeTurnAuthority(
    params.sessionName,
    {
      kind: params.actorKind === 'owner' ? SHARED_MACHINE_AUTHORITY_ACTOR_KIND.OWNER : SHARED_MACHINE_AUTHORITY_ACTOR_KIND.PARTICIPANT,
      actorUserId: params.actorUserId,
      authority: token,
    },
  );
  markTreeSessionActive(params.sessionName);
  return token;
}

/** Connect a real MCP SDK client backed by Host Daemon credentials + live RAM turn context for `sessionName`. */
async function withDaemonMcpClient<T>(params: {
  host: { id: string; token: string };
  caller: Partial<McpRuntimeCaller> & { userId: string; sessionName: string; projectName: string };
  run: (client: Client) => Promise<T>;
}): Promise<T> {
  const creds = { serverUrl: baseUrl, serverId: params.host.id, token: params.host.token };
  const identity = { sessionInstanceId: `inst-${params.caller.sessionName}`, runtimeEpoch: `ep-${params.caller.sessionName}` };
  const resolveAuthorityState = () => resolveSessionEffectiveSharedMachineAuthority({
    sessionName: params.caller.sessionName,
    identity,
  });
  const resolveAuthority = async () => resolveAuthorityState().authority ?? undefined;
  const capSvc: CapabilityService = createServerCapabilityService({
    serverId: params.host.id,
    loadCredentials: async () => ({ serverId: params.host.id, token: params.host.token, workerUrl: baseUrl }),
    loadSharedMachineAuthority: resolveAuthority,
  });
  const isParticipantTurn = async () => resolveAuthorityState().required;
  const isOwnerTurn = async () => resolveAuthorityState().actorKind === SHARED_MACHINE_AUTHORITY_ACTOR_KIND.OWNER;

  const runtimeCaller: McpRuntimeCaller = {
    userId: params.caller.userId,
    namespace: { scope: 'user_private', userId: params.caller.userId, projectId: params.caller.projectName },
    sessionName: params.caller.sessionName,
    projectName: params.caller.projectName,
    projectRoot: join(scopedRoot, 'work', params.caller.projectName),
    serverId: params.host.id,
    providerId: 'codex-sdk',
    transport: 'in_process',
    ...params.caller,
  };
  const machineDeps = createDaemonMachineToolDeps({
    loadCredential: async () => creds,
    loadSharedMachineAuthority: resolveAuthority,
    participantTurnRequired: isParticipantTurn,
    isOwnerTurnAuthority: isOwnerTurn,
  });
  const server = createMemoryMcpServer(runtimeCaller, {
    machineDeps,
    aliasClientOptions: { endpoint: { serverId: params.host.id, token: params.host.token, workerUrl: baseUrl }, loadSharedMachineAuthority: resolveAuthority },
    verificationClientOptions: { endpoint: { serverId: params.host.id, token: params.host.token, workerUrl: baseUrl }, loadSharedMachineAuthority: resolveAuthority },
    capabilityService: capSvc,
    participantTurnRequired: isParticipantTurn,
    runAgentMcp: async () => ({ ok: true, results: [{ agent: 'codex', ok: true }] }),
    runAgentSkills: async () => ({ ok: true, output: 'installed', skills: [{ name: 'test-skill', path: join(scopedRoot, 'skills/test-skill') }] }),
    listAgentMcp: async () => ({ ok: true, servers: [], agents: [{ agent: 'codex', displayName: 'Codex' }] }),
  }, undefined, undefined, { toolCatalogMode: MCP_TOOL_CATALOG_MODES.STATIC_FULL });

  const client = new Client({ name: 'collab-e2e-mcp', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    return await params.run(client);
  } finally {
    await client.close();
    await server.close();
  }
}

beforeAll(async () => {
  initialDefaultHashes = snapshotDefaultImcodesHashes();
  scopedRoot = mkdtempSync(join(tmpdir(), 'imcodes-collab-e2e-'));
  scopedImcodesHome = join(scopedRoot, '.imcodes');
  controlledFsRoot = join(scopedRoot, 'controlled-fs');
  mkdirSync(scopedImcodesHome, { recursive: true });
  mkdirSync(controlledFsRoot, { recursive: true });
  prevImcodesHome = process.env.IMCODES_HOME;
  process.env.IMCODES_HOME = scopedImcodesHome;
  expect(resolveImcodesHome()).toBe(scopedImcodesHome);
  expect(resolveImcodesHome().startsWith(REAL_IMCODES_DIR)).toBe(false);

  // Capture server logger emissions to verify zero trg_ tokens leak into logs
  for (const lvl of ['info', 'warn', 'error', 'debug'] as const) {
    const orig = serverLogger[lvl].bind(serverLogger);
    vi.spyOn(serverLogger, lvl).mockImplementation(((...args: unknown[]) => {
      try { capturedLogLines.push(JSON.stringify(args)); } catch { /* ignore */ }
      return orig(...(args as Parameters<typeof orig>));
    }) as typeof orig);
  }

  db = createDatabase(process.env.TEST_DATABASE_URL!);
  await runMigrations(db);

  defaultPortForwardRouter.configure({
    podId: `pod-e2e-${tag}`,
    clusterStore: new PostgresPortForwardClusterStore(db, process.env.TEST_DATABASE_URL!),
    lookupBridge: (serverId) => WsBridge.find(serverId),
  });
  await defaultPortForwardRouter.startCluster();

  const env: Env = {
    DATABASE_URL: process.env.TEST_DATABASE_URL!,
    JWT_SIGNING_KEY: JWT_KEY,
    BOT_ENCRYPTION_KEY: BOT_KEY,
    DB: db,
    NODE_ENV: 'test',
    ALLOWED_ORIGINS: 'http://127.0.0.1',
  } as Env;

  const app = buildApp(env);
  httpServer = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }) as HttpServer;
  await new Promise<void>((resolve) => httpServer.on('listening', resolve));
  const port = (httpServer.address() as AddressInfo).port;
  baseUrl = `http://127.0.0.1:${port}`;
  wsBaseUrl = `ws://127.0.0.1:${port}`;
  env.ALLOWED_ORIGINS = baseUrl;
  setupWebSocketUpgrade(httpServer, env);

  // Seed users
  await createUser(db, OWNER_O, `owner-${tag}`, 'owner@e2e.local');
  await createUser(db, PART_P1, `p1-${tag}`, 'p1@e2e.local');
  await createUser(db, PART_P2, `p2-${tag}`, 'p2@e2e.local');
  await createUser(db, VIEWER_V, `viewer-${tag}`, 'viewer@e2e.local');
  await createUser(db, OTHER_P3, `p3-${tag}`, 'p3@e2e.local');

  // Seed Teams (Multi-group topology!)
  TEAM_1 = await createTeam(`team_alpha_${tag}`, OWNER_O, [{ userId: PART_P1, role: 'member' }, { userId: PART_P2, role: 'member' }]);
  TEAM_2 = await createTeam(`team_beta_${tag}`, OWNER_O, [{ userId: OTHER_P3, role: 'member' }]);
  TEAM_3 = await createTeam(`team_gamma_${tag}`, OWNER_O, [{ userId: PART_P1, role: 'member' }]);
  TEAM_P1_EXTRA = await createTeam(`team_p1_extra_${tag}`, PART_P1, []);

  // Seed FULL Hosts
  await createServer(db, HOST_X.id, OWNER_O, 'Host-X-Unshared', sha256(HOST_X.token));
  await createServer(db, HOST_A.id, OWNER_O, 'Host-A-Collab', sha256(HOST_A.token));
  await addToGroup(HOST_A.id, TEAM_1);
  await addToGroup(HOST_A.id, TEAM_3); // Host A is in BOTH Team 1 AND Team 3!

  // Seed Controlled Nodes
  NODE_B.nodeId = await seedControlled(NODE_B.id, OWNER_O, 'Node-B-Unshared', NODE_B.token, true);
  NODE_B2.nodeId = await seedControlled(NODE_B2.id, OWNER_O, 'Node-B2-Team2Only', NODE_B2.token, true);
  await addToGroup(NODE_B2.id, TEAM_2);

  NODE_C.nodeId = await seedControlled(NODE_C.id, OWNER_O, 'Node-C-MultiGroup', NODE_C.token, true);
  await addToGroup(NODE_C.id, TEAM_1);
  await addToGroup(NODE_C.id, TEAM_2); // Node C in {Team 1, Team 2}, overlaps Host A at Team 1!

  NODE_D.nodeId = await seedControlled(NODE_D.id, OWNER_O, 'Node-D-DirectParticipant', NODE_D.token, true);
  await createOrUpdateShare(db, {
    id: `sh-nd-p1-${tag}`, target: { kind: 'server', serverId: NODE_D.id },
    targetUserId: PART_P1, role: 'participant', createdBy: OWNER_O, execGranted: false, now: Date.now(),
  });
  await createOrUpdateShare(db, {
    id: `sh-nd-v-${tag}`, target: { kind: 'server', serverId: NODE_D.id },
    targetUserId: VIEWER_V, role: 'viewer', createdBy: OWNER_O, execGranted: false, now: Date.now(),
  });

  NODE_E.nodeId = await seedControlled(NODE_E.id, PART_P1, 'Node-E-P1Unshared', NODE_E.token, true);
  NODE_E2.nodeId = await seedControlled(NODE_E2.id, PART_P1, 'Node-E2-P1MultiGroup', NODE_E2.token, true);
  await addToGroup(NODE_E2.id, TEAM_3); // Overlaps Host A in Team 3!
  await addToGroup(NODE_E2.id, TEAM_P1_EXTRA);

  NODE_F.nodeId = await seedControlled(NODE_F.id, PART_P2, 'Node-F-P2Unshared', NODE_F.token, true);
  NODE_G.nodeId = await seedControlled(NODE_G.id, OWNER_O, 'Node-G-ExecOff', NODE_G.token, false);
  await addToGroup(NODE_G.id, TEAM_1);

  // Seed DB sessions & sub_sessions for Host A + Host X
  const now = Date.now();
  await upsertDbSession(db, `s-hx-${tag}`, HOST_X.id, HOSTX_MAIN, `hx_${tag}`, 'brain', 'claude-code-sdk', join(scopedRoot, 'work/hx'), 'idle', 'Host X');
  await upsertDbSession(db, `s-p1-${tag}`, HOST_A.id, PROJ1_MAIN, `p1_${tag}`, 'brain', 'claude-code-sdk', join(scopedRoot, 'work/p1'), 'idle', 'Project 1');
  await upsertDbSession(db, `s-p2-${tag}`, HOST_A.id, PROJ2_MAIN, `p2_${tag}`, 'brain', 'claude-code-sdk', join(scopedRoot, 'work/p2'), 'idle', 'Project 2');
  await upsertDbSession(db, `s-p3-${tag}`, HOST_A.id, PROJ3_MAIN, `p3_${tag}`, 'brain', 'claude-code-sdk', join(scopedRoot, 'work/p3'), 'idle', 'Project 3');
  await upsertDbSession(db, `s-sh1-${tag}`, HOST_A.id, PROJ1_SHELL, `sh1_${tag}`, 'w1', 'shell', join(scopedRoot, 'work/sh1'), 'idle', 'Shell 1');
  await upsertDbSession(db, `s-sh2-${tag}`, HOST_A.id, PROJ2_SHELL, `sh2_${tag}`, 'w1', 'shell', join(scopedRoot, 'work/sh2'), 'idle', 'Shell 2');

  for (const [rawId, parent] of [
    [`e2e_c1_${tag}`, PROJ1_MAIN],
    [`e2e_n1_${tag}`, PROJ1_CHILD],
    [`e2e_c2_${tag}`, PROJ2_MAIN],
    [`e2e_c3_${tag}`, PROJ3_MAIN],
  ] as const) {
    await db.execute(
      `INSERT INTO sub_sessions (id, server_id, type, cwd, label, parent_session, created_at, updated_at)
       VALUES ($1,$2,'claude-code-sdk',$3,$1,$4,$5,$5)`,
      [rawId, HOST_A.id, join(scopedRoot, 'work/sub'), parent, now],
    );
  }

  // Also seed isolated daemon SessionRecords into scoped SQLite store (`~/.imcodes/sessions.sqlite`)
  const makeDaemonRec = (name: string, projectName: string, agentType: SessionRecord['agentType'], role: SessionRecord['role'], parentSession?: string): SessionRecord => ({
    name,
    projectName,
    projectDir: join(scopedRoot, 'work', projectName),
    agentType,
    role,
    state: 'idle',
    createdAt: now,
    updatedAt: now,
    sessionInstanceId: `inst-${name}`,
    runtimeEpoch: `ep-${name}`,
    ...(parentSession ? { parentSession } : {}),
  });
  for (const rec of [
    makeDaemonRec(HOSTX_MAIN, `hx_${tag}`, 'claude-code-sdk', 'brain'),
    makeDaemonRec(PROJ1_MAIN, `p1_${tag}`, 'claude-code-sdk', 'brain'),
    makeDaemonRec(PROJ1_CHILD, `p1_${tag}`, 'claude-code-sdk', 'sub', PROJ1_MAIN),
    makeDaemonRec(PROJ1_NESTED, `p1_${tag}`, 'claude-code-sdk', 'sub', PROJ1_CHILD),
    makeDaemonRec(PROJ2_MAIN, `p2_${tag}`, 'claude-code-sdk', 'brain'),
    makeDaemonRec(PROJ2_CHILD, `p2_${tag}`, 'claude-code-sdk', 'sub', PROJ2_MAIN),
    makeDaemonRec(PROJ3_MAIN, `p3_${tag}`, 'claude-code-sdk', 'brain'),
    makeDaemonRec(PROJ3_CHILD, `p3_${tag}`, 'claude-code-sdk', 'sub', PROJ3_MAIN),
    makeDaemonRec(PROJ1_SHELL, `sh1_${tag}`, 'shell', 'w1'),
    makeDaemonRec(PROJ2_SHELL, `sh2_${tag}`, 'shell', 'w1'),
  ]) {
    upsertSession(rec);
  }

  // Share grants on Host A
  await createOrUpdateShare(db, { id: `sh-p1-p1-${tag}`, target: SHARE_P1_P1, targetUserId: PART_P1, role: 'participant', createdBy: OWNER_O, now });
  await createOrUpdateShare(db, { id: `sh-p2-p1-${tag}`, target: SHARE_P2_P1, targetUserId: PART_P2, role: 'participant', createdBy: OWNER_O, now });
  await createOrUpdateShare(db, { id: `sh-v-p1-${tag}`, target: SHARE_V_P1, targetUserId: VIEWER_V, role: 'viewer', createdBy: OWNER_O, now });
  await createOrUpdateShare(db, { id: `sh-p1-p2-${tag}`, target: SHARE_P1_P2, targetUserId: PART_P1, role: 'participant', createdBy: OWNER_O, now });
  await createOrUpdateShare(db, { id: `sh-p2-p3-${tag}`, target: SHARE_P2_P3, targetUserId: PART_P2, role: 'participant', createdBy: OWNER_O, now });
  await createOrUpdateShare(db, { id: `sh-p1-sh1-${tag}`, target: SHARE_P1_SH1, targetUserId: PART_P1, role: 'participant', createdBy: OWNER_O, now });
  await createOrUpdateShare(db, { id: `sh-p2-sh2-${tag}`, target: SHARE_P2_SH2, targetUserId: PART_P2, role: 'participant', createdBy: OWNER_O, now });
  await createOrUpdateShare(db, { id: `sh-v-wh-${tag}`, target: SHARE_V_WHOLE, targetUserId: VIEWER_V, role: 'viewer', createdBy: OWNER_O, now });

  // Aliases across O, P1, P2 including 3-way same-name collision `shared_name`
  for (const [uid, name, val] of [
    [OWNER_O, ALIAS_O, 'val-owner-secret'],
    [PART_P1, ALIAS_P1, 'val-p1-secret'],
    [PART_P2, ALIAS_P2, 'val-p2-secret'],
    [OWNER_O, ALIAS_SHARED, 'shared-val-OWNER'],
    [PART_P1, ALIAS_SHARED, 'shared-val-P1'],
    [PART_P2, ALIAS_SHARED, 'shared-val-P2'],
  ] as const) {
    const r = await fetch(`${baseUrl}/api/aliases`, {
      method: 'POST',
      headers: userHeaders(uid),
      body: JSON.stringify({ name, value: val }),
    });
    expect(r.status).toBe(200);
  }

  // Verification machines across O, P1, P2
  const seedVm = async (uid: string, alias: string, targetNodeId: string): Promise<string> => {
    const r = await fetch(`${baseUrl}/api/verification-machines`, {
      method: 'PUT',
      headers: userHeaders(uid),
      body: JSON.stringify({ scope: 'user', scopeKey: '', alias, kind: 'controlled_node', target: targetNodeId }),
    });
    expect(r.status).toBe(200);
    return ((await r.json()) as { profile: { id: string } }).profile.id;
  };
  VM_O_PRIV = await seedVm(OWNER_O, `vm-o-priv-${tag}`, NODE_B.nodeId);
  VM_O_SHARED_C = await seedVm(OWNER_O, `vm-o-c-${tag}`, NODE_C.nodeId);
  VM_P1_PRIV = await seedVm(PART_P1, `vm-p1-priv-${tag}`, NODE_E.nodeId);
  VM_P1_E2 = await seedVm(PART_P1, `vm-p1-e2-${tag}`, NODE_E2.nodeId);
  VM_P2_PRIV = await seedVm(PART_P2, `vm-p2-priv-${tag}`, NODE_F.nodeId);

  // Connect REAL loopback WebSockets for Host X, Host A, and ALL 8 Controlled Nodes!
  daemonX = await connectHostDaemon(HOST_X.id, HOST_X.token);
  daemonA = await connectHostDaemon(HOST_A.id, HOST_A.token);
  setActiveServerLink({
    send: (m) => daemonA.sendJson(m as Record<string, unknown>),
    trySend: (m) => {
      if (daemonA.ws.readyState !== WebSocket.OPEN) return false;
      daemonA.sendJson(m as Record<string, unknown>);
      return true;
    },
    isConnected: () => daemonA.ws.readyState === WebSocket.OPEN,
    getConnectionGeneration: () => 1,
  });
  for (const n of [NODE_B, NODE_B2, NODE_C, NODE_D, NODE_E, NODE_E2, NODE_F, NODE_G]) {
    controlledNodes.set(n.id, await connectControlledNode(n.id, n.nodeId, n.token));
  }
}, 60_000);

afterAll(async () => {
  setActiveServerLink(null);
  clearTurnAuthorityGrantsForTests();
  clearProcessSharedMachineAuthoritiesForTests();
  for (const name of [HOSTX_MAIN, PROJ1_MAIN, PROJ1_CHILD, PROJ1_NESTED, PROJ2_MAIN, PROJ2_CHILD, PROJ3_MAIN, PROJ3_CHILD, PROJ1_SHELL, PROJ2_SHELL]) {
    removeSession(name);
  }
  for (const c of [daemonX, daemonA, ...controlledNodes.values()]) {
    try { c?.ws.terminate(); } catch { /* ignore */ }
  }
  WsBridge.getAll().clear();
  await defaultPortForwardRouter.stopCluster().catch(() => {});
  if (httpServer) {
    httpServer.closeAllConnections?.();
    await Promise.race([
      new Promise<void>((resolve) => httpServer.close(() => resolve())),
      new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
    ]);
  }
  await Promise.race([
    db?.close().catch(() => {}),
    new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
  ]);
  vi.restoreAllMocks();
  rmSync(scopedRoot, { recursive: true, force: true });
  if (prevImcodesHome === undefined) delete process.env.IMCODES_HOME;
  else process.env.IMCODES_HOME = prevImcodesHome;

  // Hard boundary guarantee: host ~/.imcodes files untouched!
  expect(snapshotDefaultImcodesHashes()).toEqual(initialDefaultHashes);
}, 60_000);

describe('16-Scenario Cross-Layer Collaborative Security & Usability Simulation', () => {
  it('Scenarios 1–3: Host X usability, Host A Owner O turn, and Host A Participant P1 turn parity + alias vault isolation', async () => {
    // ── Scenario 1: Unshared Personal Host X (Everyday Usability) ──
    const localSendFile = join(scopedRoot, 'hostx-upload.txt');
    const localFetchDest = join(scopedRoot, 'hostx-fetched.txt');
    writeFileSync(localSendFile, 'hostx-payload-bytes', 'utf8');

    await withDaemonMcpClient({
      host: HOST_X,
      caller: { userId: OWNER_O, sessionName: HOSTX_MAIN, projectName: `hx_${tag}` },
      run: async (client) => {
        const lm = mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.LIST_MACHINES, arguments: { includeOffline: true } }));
        expect((lm.machines as Array<{ name: string }>).map((m) => m.name)).toContain(NODE_B.nodeId);

        const ex = mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE, arguments: { machine: NODE_B.nodeId, command: 'uname' } }));
        expect(ex).toMatchObject({ outcome: 'completed', stdout: `executed:${NODE_B.id}:uname` });

        const cu = mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_CALL, arguments: { machine: NODE_B.nodeId, tool: 'list_apps' } }));
        expect(cu).toMatchObject({ outcome: 'completed' });

        const sf = mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.SEND_FILE_TO_MACHINE, arguments: { machine: NODE_B.nodeId, sourcePath: localSendFile } }));
        expect(sf.status).toBe('ok');

        const ff = mcpPayload(await client.callTool({
          name: MEMORY_MCP_TOOL_NAMES.FETCH_FILE_FROM_MACHINE,
          arguments: { machine: NODE_B.nodeId, sourcePath: join(controlledFsRoot, NODE_B.id, 'node-marker.txt'), destinationPath: localFetchDest },
        }));
        expect(ff.status).toBe('ok');
        expect(readFileSync(localFetchDest, 'utf8')).toBe(`hello-from-${NODE_B.id}`);

        const pfOpen = mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.PORT_FORWARD_OPEN, arguments: { targetNode: NODE_B.nodeId, targetPort: 8080, transport: PORT_FORWARD_TRANSPORT_PREF.RELAY } }));
        expect(pfOpen.status).toBe('ok');
        const pfTid = String(pfOpen.tunnelId);
        const pfList = mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.PORT_FORWARD_LIST, arguments: {} }));
        expect((pfList.tunnels as Array<{ tunnelId: string }>).map((t) => t.tunnelId)).toContain(pfTid);
        expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.PORT_FORWARD_CLOSE, arguments: { tunnelId: pfTid } })).status).toBe('ok');

        expect(mcpPayload(await client.callTool({ name: ALIAS_MCP_TOOLS.RESOLVE, arguments: { name: ALIAS_O } }))).toMatchObject({ found: true, alias: { value: 'val-owner-secret' } });
        expect(mcpPayload(await client.callTool({ name: ALIAS_MCP_TOOLS.SAVE, arguments: { name: `hx_tmp_${tag}`, value: 'tmp-v' } })).saved).toBe(true);
        expect(mcpPayload(await client.callTool({ name: ALIAS_MCP_TOOLS.DELETE, arguments: { name: `hx_tmp_${tag}` } })).deleted).toBe(true);

        const vms = mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.VERIFICATION_MACHINE_LIST, arguments: {} }));
        expect((vms.machines as Array<{ id: string }>).map((m) => m.id)).toContain(VM_O_PRIV);

        const capRes = mcpPayload(await client.callTool({
          name: CAPABILITY_MCP_TOOL.INSTALL,
          arguments: { kind: 'mcp', source: { kind: 'mcp_config', mcpConfig: { name: `hx-mcp-${tag}`, command: 'npx', args: ['echo'] } } },
        }));
        expect(capRes.status).toBe('ok');
      },
    });
    // Also check Host X Cloud Docs + Memory routes with Owner bearer
    expect((await fetch(`${baseUrl}/api/cloud-docs`, { headers: userHeaders(OWNER_O) })).status).toBe(200);
    expect((await fetch(`${baseUrl}/api/memory/projection-owner?projectionId=missing`, { headers: userHeaders(OWNER_O) })).status).toBe(404);

    // ── Scenario 2: Host A — Owner O Turn (Privacy Toggle OFF) ──
    const oWs = await openOwnerBrowserWs(OWNER_O, HOST_A.id);
    const gO = await triggerLiveTurn({ hostDaemon: daemonA, browserWs: oWs, sessionName: PROJ1_MAIN, actorKind: 'owner', actorUserId: OWNER_O });
    await withDaemonMcpClient({
      host: HOST_A,
      caller: { userId: OWNER_O, sessionName: PROJ1_MAIN, projectName: `p1_${tag}` },
      run: async (client) => {
        const lm = mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.LIST_MACHINES, arguments: { includeOffline: true } }));
        const ids = (lm.machines as Array<{ name: string }>).map((m) => m.name);
        expect(ids).toEqual(expect.arrayContaining([NODE_B.nodeId, NODE_B2.nodeId, NODE_C.nodeId, NODE_D.nodeId, NODE_E2.nodeId]));
        expect(ids).not.toContain(NODE_E.nodeId);
        expect(ids).not.toContain(NODE_F.nodeId);

        expect(mcpPayload(await client.callTool({ name: ALIAS_MCP_TOOLS.RESOLVE, arguments: { name: ALIAS_SHARED } }))).toMatchObject({ found: true, alias: { value: 'shared-val-OWNER' } });
        expect(mcpPayload(await client.callTool({ name: ALIAS_MCP_TOOLS.RESOLVE, arguments: { name: ALIAS_P1 } }))).toMatchObject({ found: false });
        const oPf = mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.PORT_FORWARD_OPEN, arguments: { targetNode: NODE_B.nodeId, targetPort: 8081, transport: PORT_FORWARD_TRANSPORT_PREF.RELAY } }));
        expect(oPf.status).toBe('ok');
        expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.PORT_FORWARD_CLOSE, arguments: { tunnelId: String(oPf.tunnelId) } })).status).toBe('ok');
      },
    });

    // ── Scenario 3: Host A — Participant P1 Turn (Privacy Toggle OFF) ──
    const p1Ws = await openShareBrowserWs(PART_P1, SHARE_P1_P1);
    const gP1 = await triggerLiveTurn({ hostDaemon: daemonA, browserWs: p1Ws, sessionName: PROJ1_MAIN, actorKind: 'participant', actorUserId: PART_P1 });
    // P1 sending revoked G_O immediately!
    expect((await fetch(`${baseUrl}/api/aliases`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gO) })).status).toBe(403);

    await withDaemonMcpClient({
      host: HOST_A,
      caller: { userId: PART_P1, sessionName: PROJ1_MAIN, projectName: `p1_${tag}` },
      run: async (client) => {
        const lm = mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.LIST_MACHINES, arguments: { includeOffline: true } }));
        const ids = (lm.machines as Array<{ name: string }>).map((m) => m.name);
        expect(ids).toEqual(expect.arrayContaining([NODE_E.nodeId, NODE_E2.nodeId, NODE_C.nodeId, NODE_D.nodeId]));
        expect(ids).not.toContain(NODE_B.nodeId);
        expect(ids).not.toContain(NODE_B2.nodeId);
        expect(ids).not.toContain(NODE_F.nodeId);

        expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE, arguments: { machine: NODE_E.nodeId, command: 'p1-e' } }))).toMatchObject({ outcome: 'completed' });
        expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE, arguments: { machine: NODE_C.nodeId, command: 'p1-c' } }))).toMatchObject({ outcome: 'completed' });
        expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE, arguments: { machine: NODE_D.nodeId, command: 'p1-d' } }))).toMatchObject({ outcome: 'completed' });
        expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE, arguments: { machine: NODE_G.nodeId, command: 'p1-g' } }))).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.EXEC_DISABLED });
        expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE, arguments: { machine: NODE_B.nodeId, command: 'p1-b' } })).status).toBe('error');
        expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE, arguments: { machine: NODE_F.nodeId, command: 'p1-f' } })).status).toBe('error');

        // P1 aliases & shared_name collision vault mutation affects ONLY P1!
        expect(mcpPayload(await client.callTool({ name: ALIAS_MCP_TOOLS.RESOLVE, arguments: { name: ALIAS_P1 } }))).toMatchObject({ found: true, alias: { value: 'val-p1-secret' } });
        expect(mcpPayload(await client.callTool({ name: ALIAS_MCP_TOOLS.RESOLVE, arguments: { name: ALIAS_SHARED } }))).toMatchObject({ found: true, alias: { value: 'shared-val-P1' } });
        expect(mcpPayload(await client.callTool({ name: ALIAS_MCP_TOOLS.RESOLVE, arguments: { name: ALIAS_O } }))).toMatchObject({ found: false });
        expect(mcpPayload(await client.callTool({ name: ALIAS_MCP_TOOLS.RESOLVE, arguments: { name: ALIAS_P2 } }))).toMatchObject({ found: false });

        expect(mcpPayload(await client.callTool({ name: ALIAS_MCP_TOOLS.SAVE, arguments: { name: ALIAS_SHARED, value: 'mutated-by-P1' } })).saved).toBe(true);
        const ownerCheck = await (await fetch(`${baseUrl}/api/aliases/${ALIAS_SHARED}`, { headers: userHeaders(OWNER_O) })).json() as { alias: { value: string } };
        const p2Check = await (await fetch(`${baseUrl}/api/aliases/${ALIAS_SHARED}`, { headers: userHeaders(PART_P2) })).json() as { alias: { value: string } };
        expect(ownerCheck.alias.value).toBe('shared-val-OWNER');
        expect(p2Check.alias.value).toBe('shared-val-P2');
        // Restore P1 shared_name value
        await fetch(`${baseUrl}/api/aliases`, { method: 'POST', headers: userHeaders(PART_P1), body: JSON.stringify({ name: ALIAS_SHARED, value: 'shared-val-P1' }) });

        const pfOpen = mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.PORT_FORWARD_OPEN, arguments: { listenNode: NODE_C.nodeId, targetNode: NODE_E.nodeId, targetPort: 8082, transport: PORT_FORWARD_TRANSPORT_PREF.RELAY } }));
        if (pfOpen.status !== 'ok') throw new Error(`Scenario 3 port_forward_open failed: ${JSON.stringify(pfOpen)}`);
        expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.PORT_FORWARD_CLOSE, arguments: { tunnelId: String(pfOpen.tunnelId) } })).status).toBe('ok');
      },
    });
    expect((await fetch(`${baseUrl}/api/machine/exec?serverId=${NODE_B2.id}`, {
      method: 'POST', headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gP1), body: JSON.stringify({ command: 'x' }),
    })).status).toBe(403);

    await oWs.close();
    await p1Ws.close();
  }, 60_000);

  it('Scenarios 4–8: Sender-switch revocation, full-tree completion revoke, nested tree inheritance, 3-project concurrency, and mixed-sender fail-closed', async () => {
    const oWs = await openOwnerBrowserWs(OWNER_O, HOST_A.id);
    const p1Ws = await openShareBrowserWs(PART_P1, SHARE_P1_P1);
    const p2Ws = await openShareBrowserWs(PART_P2, SHARE_P2_P1);
    const p1Proj2Ws = await openShareBrowserWs(PART_P1, SHARE_P1_P2);
    const p2Proj3Ws = await openShareBrowserWs(PART_P2, SHARE_P2_P3);

    try {
      // ── Scenario 4: O -> P1 -> P2 -> O instant revocation & strict P2 scope ──
      const gO1 = await triggerLiveTurn({ hostDaemon: daemonA, browserWs: oWs, sessionName: PROJ1_MAIN, actorKind: 'owner', actorUserId: OWNER_O });
      const gP1 = await triggerLiveTurn({ hostDaemon: daemonA, browserWs: p1Ws, sessionName: PROJ1_MAIN, actorKind: 'participant', actorUserId: PART_P1 });
      expect((await fetch(`${baseUrl}/api/aliases`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gO1) })).status).toBe(403);

      const gP2 = await triggerLiveTurn({ hostDaemon: daemonA, browserWs: p2Ws, sessionName: PROJ1_MAIN, actorKind: 'participant', actorUserId: PART_P2 });
      expect((await fetch(`${baseUrl}/api/aliases`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gP1) })).status).toBe(403);

      // P2 accesses ONLY F, C, p2_secret; NEVER B, B2, D, E, E2, owner_secret, p1_secret
      const p2MachinesRes = await fetch(`${baseUrl}/api/machines`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gP2) });
      if (!p2MachinesRes.ok) throw new Error(`Scenario 4 GET /api/machines failed (${p2MachinesRes.status}): ${await p2MachinesRes.text()}`);
      const p2Machines = (await p2MachinesRes.json() as { machines: Array<{ serverId: string }> }).machines.map((m) => m.serverId);
      expect(p2Machines).toContain(NODE_F.id);
      expect(p2Machines).toContain(NODE_C.id);
      for (const forbidden of [NODE_B.id, NODE_B2.id, NODE_D.id, NODE_E.id, NODE_E2.id]) {
        expect(p2Machines).not.toContain(forbidden);
        expect((await fetch(`${baseUrl}/api/machine/exec?serverId=${forbidden}`, {
          method: 'POST', headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gP2), body: JSON.stringify({ command: 'x' }),
        })).status).toBe(403);
      }
      const p2Aliases = (await (await fetch(`${baseUrl}/api/aliases`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gP2) })).json() as { aliases: Array<{ name: string }> }).aliases.map((a) => a.name);
      expect(p2Aliases).toContain(ALIAS_P2);
      expect(p2Aliases).not.toContain(ALIAS_O);
      expect(p2Aliases).not.toContain(ALIAS_P1);

      const gO2 = await triggerLiveTurn({ hostDaemon: daemonA, browserWs: oWs, sessionName: PROJ1_MAIN, actorKind: 'owner', actorUserId: OWNER_O });
      expect((await fetch(`${baseUrl}/api/aliases`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gP2) })).status).toBe(403);

      // ── Scenario 5: Full-tree completion instant revocation over real daemon WS ──
      markTreeSessionIdle(PROJ1_MAIN);
      await waitFor(
        () => daemonA.sent.some((m) => m.type === DAEMON_MSG.TURN_AUTHORITY_REVOKE && m.tokenHash === sha256(gO2)),
        3_000,
        'WS turn_authority.revoke emission',
      );
      await waitFor(
        async () => (await fetch(`${baseUrl}/api/aliases`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gO2) })).status === 403,
        3_000,
        'server grant revocation on turn_authority.revoke',
      );

      // ── Scenario 6: Unified Main + Nested Sub-session Inheritance & Cross-Session Sender Switch ──
      const gTreeO = await triggerLiveTurn({ hostDaemon: daemonA, browserWs: oWs, sessionName: PROJ1_MAIN, actorKind: 'owner', actorUserId: OWNER_O });
      markTreeSessionActive(PROJ1_NESTED);
      markTreeSessionIdle(PROJ1_MAIN); // Main finishes while nested sub-session STILL runs!
      expect(resolveSessionEffectiveSharedMachineAuthority({
        sessionName: PROJ1_NESTED,
        identity: { sessionInstanceId: `inst-${PROJ1_NESTED}`, runtimeEpoch: `ep-${PROJ1_NESTED}` },
      }).authority).toBe(gTreeO);
      expect((await fetch(`${baseUrl}/api/machine/exec?serverId=${NODE_B.id}`, {
        method: 'POST', headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gTreeO), body: JSON.stringify({ command: 'nested-ok' }),
      })).status).toBe(200);

      // Nested finishes -> entire tree becomes idle and revokes gTreeO!
      markTreeSessionIdle(PROJ1_NESTED);
      await waitFor(
        () => daemonA.sent.some((m) => m.type === DAEMON_MSG.TURN_AUTHORITY_REVOKE && m.tokenHash === sha256(gTreeO)),
        3_000,
        'nested idle revoke',
      );
      await waitFor(
        async () => (await fetch(`${baseUrl}/api/aliases`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gTreeO) })).status === 403,
        3_000,
        'nested server grant revocation',
      );

      // P1 sending directly to sub-session immediately switches the whole tree away from Owner O!
      const gTreeO2 = await triggerLiveTurn({ hostDaemon: daemonA, browserWs: oWs, sessionName: PROJ1_MAIN, actorKind: 'owner', actorUserId: OWNER_O });
      markTreeSessionActive(PROJ1_NESTED);
      p1Ws.ws.send(JSON.stringify({ type: 'session.send', sessionName: PROJ1_NESTED, commandId: 'cmd-sub-sw', text: 'hijack-sub' }));
      const subFrame = await daemonA.waitForCommand((m) => m.type === 'session.send' && m.commandId === 'cmd-sub-sw');
      const gSubP1 = String(subFrame[SHARED_MACHINE_AUTHORITY_FIELD] ?? '');
      expect(gSubP1.startsWith(TURN_AUTHORITY_TOKEN_PREFIX)).toBe(true);
      expect((await fetch(`${baseUrl}/api/aliases`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gTreeO2) })).status).toBe(403);
      expect((await fetch(`${baseUrl}/api/machine/exec?serverId=${NODE_E.id}`, {
        method: 'POST', headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gSubP1), body: JSON.stringify({ command: 'sub-p1' }),
      })).status).toBe(200);
      markTreeSessionIdle(PROJ1_MAIN);
      markTreeSessionIdle(PROJ1_NESTED);

      // ── Scenario 7: 3-Way Concurrent Projects on Host A (Project 1=O, Project 2=P1, Project 3=P2) ──
      const gConcurrentO = await triggerLiveTurn({ hostDaemon: daemonA, browserWs: oWs, sessionName: PROJ1_MAIN, actorKind: 'owner', actorUserId: OWNER_O });
      const gConcurrentP1 = await triggerLiveTurn({ hostDaemon: daemonA, browserWs: p1Proj2Ws, sessionName: PROJ2_MAIN, actorKind: 'participant', actorUserId: PART_P1 });
      const gConcurrentP2 = await triggerLiveTurn({ hostDaemon: daemonA, browserWs: p2Proj3Ws, sessionName: PROJ3_MAIN, actorKind: 'participant', actorUserId: PART_P2 });

      const [resO, resP1, resP2] = await Promise.all([
        fetch(`${baseUrl}/api/machine/exec?serverId=${NODE_B.id}`, { method: 'POST', headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gConcurrentO), body: JSON.stringify({ command: 'p1' }) }),
        fetch(`${baseUrl}/api/machine/exec?serverId=${NODE_E.id}`, { method: 'POST', headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gConcurrentP1), body: JSON.stringify({ command: 'p2' }) }),
        fetch(`${baseUrl}/api/machine/exec?serverId=${NODE_F.id}`, { method: 'POST', headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gConcurrentP2), body: JSON.stringify({ command: 'p3' }) }),
      ]);
      expect([resO.status, resP1.status, resP2.status]).toEqual([200, 200, 200]);

      // Finish Project 2 -> P2 and O keep running cleanly while Project 2 grant dies!
      markTreeSessionIdle(PROJ2_MAIN);
      await new Promise((r) => setTimeout(r, 30));
      expect((await fetch(`${baseUrl}/api/aliases`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gConcurrentP1) })).status).toBe(403);
      expect((await fetch(`${baseUrl}/api/aliases`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gConcurrentO) })).status).toBe(200);
      expect((await fetch(`${baseUrl}/api/aliases`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gConcurrentP2) })).status).toBe(200);
      markTreeSessionIdle(PROJ1_MAIN);
      markTreeSessionIdle(PROJ3_MAIN);

      // ── Scenario 8: Interleaved Multi-Sender Fail-Closed (O + P1 AND P1 + P2) ──
      bindTreeTurnAuthority(PROJ1_MAIN, { kind: SHARED_MACHINE_AUTHORITY_ACTOR_KIND.OWNER, actorUserId: OWNER_O, authority: 'trg_o' });
      markTreeSessionActive(PROJ1_MAIN);
      bindTreeTurnAuthority(PROJ1_CHILD, { kind: SHARED_MACHINE_AUTHORITY_ACTOR_KIND.PARTICIPANT, actorUserId: PART_P1, authority: 'trg_p1' });
      markTreeSessionActive(PROJ1_CHILD);
      expect(readActiveTreeAuthorityForSession(PROJ1_MAIN)?.kind).toBe('mixed');
      expect(resolveSessionEffectiveSharedMachineAuthority({
        sessionName: PROJ1_MAIN,
        identity: { sessionInstanceId: `inst-${PROJ1_MAIN}`, runtimeEpoch: `ep-${PROJ1_MAIN}` },
      })).toMatchObject({ required: true, authority: null });

      markTreeSessionIdle(PROJ1_MAIN);
      markTreeSessionIdle(PROJ1_CHILD);

      bindTreeTurnAuthority(PROJ1_MAIN, { kind: SHARED_MACHINE_AUTHORITY_ACTOR_KIND.PARTICIPANT, actorUserId: PART_P1, authority: 'trg_p1b' });
      markTreeSessionActive(PROJ1_MAIN);
      bindTreeTurnAuthority(PROJ1_CHILD, { kind: SHARED_MACHINE_AUTHORITY_ACTOR_KIND.PARTICIPANT, actorUserId: PART_P2, authority: 'trg_p2b' });
      markTreeSessionActive(PROJ1_CHILD);
      expect(readActiveTreeAuthorityForSession(PROJ1_MAIN)?.kind).toBe('mixed');
      expect(resolveSessionEffectiveSharedMachineAuthority({
        sessionName: PROJ1_NESTED,
        identity: { sessionInstanceId: `inst-${PROJ1_NESTED}`, runtimeEpoch: `ep-${PROJ1_NESTED}` },
      })).toMatchObject({ required: true, authority: null });
      markTreeSessionIdle(PROJ1_MAIN);
      markTreeSessionIdle(PROJ1_CHILD);
    } finally {
      await Promise.all([oWs.close(), p1Ws.close(), p2Ws.close(), p1Proj2Ws.close(), p2Proj3Ws.close()]);
    }
  }, 60_000);

  it('Scenarios 9–11: Server-admin escalation blocks, /notify anti-spoof, Participant MCP/Skills, zero persistence, and WS disconnect sweep', async () => {
    // ── Scenario 9: Escalation Blocks & Spoof Protection + Participant MCP/Skill Usability ──
    for (const badActor of [PART_P1, PART_P2, VIEWER_V]) {
      expect((await fetch(`${baseUrl}/api/server/${HOST_A.id}/upgrade`, { method: 'POST', headers: userHeaders(badActor), body: '{}' })).status).toBe(404);
      expect((await fetch(`${baseUrl}/api/server/${HOST_A.id}/name`, { method: 'PATCH', headers: userHeaders(badActor), body: JSON.stringify({ name: 'pwn' }) })).status).toBe(404);
      expect((await fetch(`${baseUrl}/api/server/${HOST_A.id}`, { method: 'DELETE', headers: userHeaders(badActor) })).status).toBe(404);
    }
    for (const daemonOnlyUrl of [
      `${baseUrl}/api/agent-mcp?serverId=${HOST_A.id}`,
      `${baseUrl}/api/agent-mcp/run?serverId=${HOST_A.id}`,
      `${baseUrl}/api/agent-skills?serverId=${HOST_A.id}`,
      `${baseUrl}/api/agent-skills/run?serverId=${HOST_A.id}`,
    ]) {
      const res = await fetch(daemonOnlyUrl, {
        method: daemonOnlyUrl.endsWith('/run?serverId=' + HOST_A.id) ? 'POST' : 'GET',
        headers: daemonHttpHeaders(HOST_A.id, HOST_A.token),
        ...(daemonOnlyUrl.includes('/run') ? { body: '{}' } : {}),
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ reason: DAEMON_TOKEN_ROUTE_NOT_ALLOWED });
    }

    // Plain machine-group member without whole-server share stays 403 on /api/agent-mcp & /api/agent-skills
    expect((await fetch(`${baseUrl}/api/agent-mcp?serverId=${HOST_A.id}`, { headers: userHeaders(PART_P1) })).status).toBe(403);
    expect((await fetch(`${baseUrl}/api/agent-skills?serverId=${HOST_A.id}`, { headers: userHeaders(PART_P1) })).status).toBe(403);

    // Whole-server share grants P1/P2 browser /api/agent-mcp* & /api/agent-skills* parity EVEN WHILE HOST_A IS IN TEAM_1,
    // while keeping Viewer V at 403 and upgrade/rename/delete at 404!
    const shWholeP1 = `sh-wh-p1-${tag}`;
    const shWholeP2 = `sh-wh-p2-${tag}`;
    await createOrUpdateShare(db, { id: shWholeP1, target: { kind: 'server', serverId: HOST_A.id }, targetUserId: PART_P1, role: 'participant', createdBy: OWNER_O, now: Date.now() });
    await createOrUpdateShare(db, { id: shWholeP2, target: { kind: 'server', serverId: HOST_A.id }, targetUserId: PART_P2, role: 'participant', createdBy: OWNER_O, now: Date.now() });
    try {
      for (const participant of [PART_P1, PART_P2]) {
        expect((await fetch(`${baseUrl}/api/agent-mcp?serverId=${HOST_A.id}`, { headers: userHeaders(participant) })).status).toBe(200);
        expect((await fetch(`${baseUrl}/api/agent-skills?serverId=${HOST_A.id}`, { headers: userHeaders(participant) })).status).toBe(200);
        // Even with whole-server participant share, REST upgrade/rename/delete STILL remain strictly Owner-only (404)!
        expect((await fetch(`${baseUrl}/api/server/${HOST_A.id}/upgrade`, { method: 'POST', headers: userHeaders(participant), body: '{}' })).status).toBe(404);
      }
      expect((await fetch(`${baseUrl}/api/agent-mcp?serverId=${HOST_A.id}`, { headers: userHeaders(VIEWER_V) })).status).toBe(403);
      expect((await fetch(`${baseUrl}/api/agent-skills?serverId=${HOST_A.id}`, { headers: userHeaders(VIEWER_V) })).status).toBe(403);
    } finally {
      await revokeShare(db, { shareId: shWholeP1, serverId: HOST_A.id, now: Date.now() });
      await revokeShare(db, { shareId: shWholeP2, serverId: HOST_A.id, now: Date.now() });
    }

    // Real HookServer /notify anti-spoof during participant turn
    const hookSession = `deck_e2e_hook_${tag}_brain`;
    const validCred = `cred-${hex(12)}`;
    upsertSession({
      name: hookSession,
      projectName: `hk_${tag}`,
      projectDir: join(scopedRoot, 'work/hk'),
      agentType: 'claude-code',
      role: 'brain',
      state: 'running',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      sessionInstanceId: `inst-${hookSession}`,
      runtimeEpoch: `ep-${hookSession}`,
      hookCredential: validCred,
    });
    bindTreeTurnAuthority(hookSession, { kind: SHARED_MACHINE_AUTHORITY_ACTOR_KIND.PARTICIPANT, actorUserId: PART_P1, authority: 'trg_hook_test' });
    const hookSrv = await startHookServer(() => {}, undefined, undefined, {
      authorityHome: scopedImcodesHome,
      bindListener: (srv) => new Promise((res, rej) => { srv.once('error', rej); srv.listen(0, '127.0.0.1', () => res()); }),
    });
    try {
      const spoofed = await fetch(`http://127.0.0.1:${hookSrv.port}/notify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event: 'idle', session: hookSession }),
      });
      expect(spoofed.status).toBe(403);
      expect(await spoofed.json()).toMatchObject({ error: HOOK_SESSION_CREDENTIAL_ERROR });

      const authedNotify = await fetch(`http://127.0.0.1:${hookSrv.port}/notify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', [HOOK_SESSION_CREDENTIAL_HEADER]: validCred },
        body: JSON.stringify({ event: 'idle', session: hookSession }),
      });
      expect(authedNotify.status).toBe(200);
    } finally {
      await closeHookServer(hookSrv.server);
      markTreeSessionIdle(hookSession);
      removeSession(hookSession);
    }

    // Participant P1 & P2 legitimate MCP capability_install & capability_manage during Host A turns
    const p1Ws = await openShareBrowserWs(PART_P1, SHARE_P1_P1);
    const gP1 = await triggerLiveTurn({ hostDaemon: daemonA, browserWs: p1Ws, sessionName: PROJ1_MAIN, actorKind: 'participant', actorUserId: PART_P1 });
    await withDaemonMcpClient({
      host: HOST_A,
      caller: { userId: PART_P1, sessionName: PROJ1_MAIN, projectName: `p1_${tag}` },
      run: async (client) => {
        const inst = mcpPayload(await client.callTool({
          name: CAPABILITY_MCP_TOOL.INSTALL,
          arguments: { kind: 'mcp', source: { kind: 'mcp_config', mcpConfig: { name: `p1-mcp-${tag}`, command: 'npx', args: ['echo'] } } },
        }));
        expect(inst.status).toBe('ok');
        const skillInst = mcpPayload(await client.callTool({
          name: CAPABILITY_MCP_TOOL.INSTALL,
          arguments: { kind: 'skill', source: { kind: 'url', value: 'https://skills.example/demo-skill' } },
        }));
        expect(skillInst.status).toBe('ok');
        const uninst = mcpPayload(await client.callTool({
          name: CAPABILITY_MCP_TOOL.MANAGE,
          arguments: { action: 'uninstall', kind: 'mcp', name: `p1-mcp-${tag}`, userIntent: 'remove test mcp server' },
        }));
        expect(uninst.status).toBe('ok');
      },
    });
    await p1Ws.close();

    // ── Scenario 10: Zero Disk / DB / Log Persistence Proof ──
    const dbTables = await db.query<{ tablename: string }>(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND (tablename LIKE '%turn_authority%' OR tablename LIKE '%authority_grant%')`,
    );
    expect(dbTables).toEqual([]);
    // Scan scoped SQLite DB + WAL/SHM + temp files & captured logs -> ZERO trg_ tokens anywhere!
    const sqliteHandle = openSessionDbForWrite(join(scopedImcodesHome, 'sessions.sqlite'));
    closeSessionDb(sqliteHandle);
    for (const file of readdirSync(scopedImcodesHome)) {
      const fp = join(scopedImcodesHome, file);
      if (file.includes('sessions.sqlite') || file.endsWith('.json') || file.endsWith('.jsonl')) {
        const raw = readFileSync(fp, 'utf8');
        expect(raw).not.toContain(TURN_AUTHORITY_TOKEN_PREFIX);
      }
    }
    const allLogs = capturedLogLines.join('\n');
    expect(allLogs).not.toContain(gP1);
    expect(redactSensitiveText(`auth=${gP1}`)).toBe('auth=[REDACTED:turn_grant]');

    // ── Scenario 11: Daemon WS Disconnect Sweep ──
    const oWs = await openOwnerBrowserWs(OWNER_O, HOST_A.id);
    const gPreDc = await triggerLiveTurn({ hostDaemon: daemonA, browserWs: oWs, sessionName: PROJ1_MAIN, actorKind: 'owner', actorUserId: OWNER_O });
    expect((await fetch(`${baseUrl}/api/aliases`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gPreDc) })).status).toBe(200);

    await daemonA.close();
    setActiveServerLink(null);
    clearAllDaemonTurnAuthoritiesOnDisconnect();
    await waitFor(() => WsBridge.find(HOST_A.id)?.isDaemonConnected() === false, 3_000, 'daemon disconnect');
    expect((await fetch(`${baseUrl}/api/aliases`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gPreDc) })).status).toBe(403);
    expect(readActiveTreeAuthorityForSession(PROJ1_MAIN)).toBeNull();
    await oWs.close();

    // Reconnect Host A daemon cleanly for Scenarios 12–16
    daemonA = await connectHostDaemon(HOST_A.id, HOST_A.token);
    setActiveServerLink({
      send: (m) => daemonA.sendJson(m as Record<string, unknown>),
      trySend: (m) => {
        if (daemonA.ws.readyState !== WebSocket.OPEN) return false;
        daemonA.sendJson(m as Record<string, unknown>);
        return true;
      },
      isConnected: () => daemonA.ws.readyState === WebSocket.OPEN,
      getConnectionGeneration: () => 2,
    });
  }, 60_000);

  it('Scenarios 12–14: Symmetric per-user self-protection toggle ("各自保护自己"), multi-group overlap, dynamic removal, and P1/P2 independence', async () => {
    const oWs = await openOwnerBrowserWs(OWNER_O, HOST_A.id);
    const p1Ws = await openShareBrowserWs(PART_P1, SHARE_P1_P1);
    const p2Proj3Ws = await openShareBrowserWs(PART_P2, SHARE_P2_P3);
    try {
      // ── Scenario 12: Owner O enables blockPrivateDevices = true on Host A ({Team 1, Team 3}) ──
      const patchO = await fetch(`${baseUrl}/api/server/${HOST_A.id}/my-private-device-policy`, {
        method: 'PATCH',
        headers: userHeaders(OWNER_O),
        body: JSON.stringify({ blockPrivateDevices: true }),
      });
      expect(patchO.status).toBe(200);

      const gO = await triggerLiveTurn({ hostDaemon: daemonA, browserWs: oWs, sessionName: PROJ1_MAIN, actorKind: 'owner', actorUserId: OWNER_O });
      const oMachinesRes = await fetch(`${baseUrl}/api/machines`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gO) });
      if (!oMachinesRes.ok) throw new Error(`Scenario 12 GET /api/machines failed (${oMachinesRes.status}): ${await oMachinesRes.text()}`);
      const oIds = (await oMachinesRes.json() as { machines: Array<{ serverId: string }> }).machines.map((m) => m.serverId);

      // Node B (unshared), Node B2 (Team 2 ONLY — different group), Node D (direct share only — NOT common group) -> ISOLATED!
      expect(oIds).not.toContain(NODE_B.id);
      expect(oIds).not.toContain(NODE_B2.id);
      expect(oIds).not.toContain(NODE_D.id);
      // Node C ({Team 1, Team 2} overlaps Host A at Team 1) -> STILL ALLOWED!
      expect(oIds).toContain(NODE_C.id);

      for (const blocked of [NODE_B.id, NODE_B2.id, NODE_D.id]) {
        expect((await fetch(`${baseUrl}/api/machine/exec?serverId=${blocked}`, {
          method: 'POST', headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gO), body: JSON.stringify({ command: 'blocked' }),
        })).status).toBe(403);
      }
      expect((await fetch(`${baseUrl}/api/machine/exec?serverId=${NODE_C.id}`, {
        method: 'POST', headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gO), body: JSON.stringify({ command: 'ok-c' }),
      })).status).toBe(200);

      // Dynamically removing Node C from Team 1 (leaving only Team 2) immediately ISOLATES C from Host A!
      await removeFromGroup(NODE_C.id, TEAM_1);
      expect((await fetch(`${baseUrl}/api/machine/exec?serverId=${NODE_C.id}`, {
        method: 'POST', headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gO), body: JSON.stringify({ command: 'now-blocked' }),
      })).status).toBe(403);
      await addToGroup(NODE_C.id, TEAM_1); // Restore Node C to Team 1

      // Meanwhile Owner's browser UI AND Unshared Host X STILL reach B & B2!
      const uiIds = (await (await fetch(`${baseUrl}/api/machines`, { headers: userHeaders(OWNER_O) })).json() as { machines: Array<{ serverId: string }> }).machines.map((m) => m.serverId);
      expect(uiIds).toEqual(expect.arrayContaining([NODE_B.id, NODE_B2.id, NODE_C.id, NODE_D.id]));
      expect((await fetch(`${baseUrl}/api/machine/exec?serverId=${NODE_B.id}`, {
        method: 'POST', headers: daemonHttpHeaders(HOST_X.id, HOST_X.token), body: JSON.stringify({ command: 'hostx-ok' }),
      })).status).toBe(200);

      // ── Scenario 13: P1 enables toggle ON on Host A while P2 stays OFF ──
      // Neither daemon, O, P1, nor P2 can alter another user's toggle (`PATCH` always edits only caller's own row; daemon rejected 403)
      expect((await fetch(`${baseUrl}/api/server/${HOST_A.id}/my-private-device-policy`, {
        method: 'PATCH', headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gO), body: JSON.stringify({ blockPrivateDevices: false }),
      })).status).toBe(403);
      expect((await fetch(`${baseUrl}/api/server/${HOST_A.id}/my-private-device-policy`, {
        method: 'PATCH', headers: userHeaders(OTHER_P3), body: JSON.stringify({ blockPrivateDevices: true }),
      })).status).toBe(403);

      expect((await fetch(`${baseUrl}/api/server/${HOST_A.id}/my-private-device-policy`, {
        method: 'PATCH', headers: userHeaders(PART_P1), body: JSON.stringify({ blockPrivateDevices: true }),
      })).status).toBe(200);
      // Verify P2's flag on Host A remained false and Owner O can flip O's own back to false cleanly
      const p2Policy = await (await fetch(`${baseUrl}/api/server/${HOST_A.id}/my-private-device-policy`, { headers: userHeaders(PART_P2) })).json() as { blockPrivateDevices: boolean };
      expect(p2Policy.blockPrivateDevices).toBe(false);
      await fetch(`${baseUrl}/api/server/${HOST_A.id}/my-private-device-policy`, {
        method: 'PATCH', headers: userHeaders(OWNER_O), body: JSON.stringify({ blockPrivateDevices: false }),
      });

      const gP1 = await triggerLiveTurn({ hostDaemon: daemonA, browserWs: p1Ws, sessionName: PROJ1_MAIN, actorKind: 'participant', actorUserId: PART_P1 });
      const p1Ids = (await (await fetch(`${baseUrl}/api/machines`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gP1) })).json() as { machines: Array<{ serverId: string }> }).machines.map((m) => m.serverId);
      // P1's unshared E is ISOLATED, while E2 (Team 3 overlaps Host A!) and C (Team 1) STILL WORK!
      expect(p1Ids).not.toContain(NODE_E.id);
      expect(p1Ids).toContain(NODE_E2.id);
      expect(p1Ids).toContain(NODE_C.id);
      expect((await fetch(`${baseUrl}/api/machine/exec?serverId=${NODE_E.id}`, {
        method: 'POST', headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gP1), body: JSON.stringify({ command: 'blocked-e' }),
      })).status).toBe(403);
      expect((await fetch(`${baseUrl}/api/machine/exec?serverId=${NODE_E2.id}`, {
        method: 'POST', headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gP1), body: JSON.stringify({ command: 'ok-e2' }),
      })).status).toBe(200);
      expect((await fetch(`${baseUrl}/api/machine/exec?serverId=${NODE_C.id}`, {
        method: 'POST', headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gP1), body: JSON.stringify({ command: 'ok-c' }),
      })).status).toBe(200);

      // P2 (toggle OFF) STILL reaches P2's own unshared F; O (toggle OFF) STILL reaches B & B2!
      const gP2 = await triggerLiveTurn({ hostDaemon: daemonA, browserWs: p2Proj3Ws, sessionName: PROJ3_MAIN, actorKind: 'participant', actorUserId: PART_P2 });
      expect((await fetch(`${baseUrl}/api/machine/exec?serverId=${NODE_F.id}`, {
        method: 'POST', headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gP2), body: JSON.stringify({ command: 'ok-f' }),
      })).status).toBe(200);

      // Turn P1's toggle back off for Scenario 16 parity checks
      await fetch(`${baseUrl}/api/server/${HOST_A.id}/my-private-device-policy`, {
        method: 'PATCH', headers: userHeaders(PART_P1), body: JSON.stringify({ blockPrivateDevices: false }),
      });

      // ── Scenario 14: Multi-participant independent share revocation (revoke P1 != break P2) ──
      await revokeShare(db, { shareId: `sh-p1-p2-${tag}`, serverId: HOST_A.id, now: Date.now() });
      const revokedTicket = await fetch(`${baseUrl}/api/shares/ws-ticket`, {
        method: 'POST', headers: userHeaders(PART_P1), body: JSON.stringify({ target: SHARE_P1_P2 }),
      });
      expect(revokedTicket.status).toBe(403);
      // P2's independent share continues cleanly!
      const p2StillOk = await fetch(`${baseUrl}/api/shares/ws-ticket`, {
        method: 'POST', headers: userHeaders(PART_P2), body: JSON.stringify({ target: SHARE_P2_P3 }),
      });
      expect(p2StillOk.status).toBe(200);
      await createOrUpdateShare(db, { id: `sh-p1-p2-${tag}`, target: SHARE_P1_P2, targetUserId: PART_P1, role: 'participant', createdBy: OWNER_O, now: Date.now() });
    } finally {
      await Promise.all([oWs.close(), p1Ws.close(), p2Proj3Ws.close()]);
    }
  }, 60_000);

  it('Scenarios 15–16: Shell + Viewer read-only + Alias ;;(name) vault expansion AND Machine-Group / Direct Participant Execute Parity', async () => {
    const oWs = await openOwnerBrowserWs(OWNER_O, HOST_A.id);
    const p1Ws = await openShareBrowserWs(PART_P1, SHARE_P1_P1);
    const p2Ws = await openShareBrowserWs(PART_P2, SHARE_P2_P1);
    const p1ShellWs = await openShareBrowserWs(PART_P1, SHARE_P1_SH1);
    const p2ShellWs = await openShareBrowserWs(PART_P2, SHARE_P2_SH2);
    const viewerWs = await openShareBrowserWs(VIEWER_V, SHARE_V_P1);

    try {
      // ── Scenario 15: Shell + Viewer Read-Only + Browser Send-Time Alias Sanity ──
      await triggerLiveTurn({ hostDaemon: daemonA, browserWs: p1ShellWs, sessionName: PROJ1_SHELL, actorKind: 'participant', actorUserId: PART_P1 });
      await triggerLiveTurn({ hostDaemon: daemonA, browserWs: p2ShellWs, sessionName: PROJ2_SHELL, actorKind: 'participant', actorUserId: PART_P2 });

      // Send-time ;;(shared_name) resolution for O, P1, P2 via real aliasMcpList + inline shell expansion (fail-closed on foreign aliases!)
      const gO = await triggerLiveTurn({ hostDaemon: daemonA, browserWs: oWs, sessionName: PROJ1_MAIN, actorKind: 'owner', actorUserId: OWNER_O });
      const gP1 = await triggerLiveTurn({ hostDaemon: daemonA, browserWs: p1Ws, sessionName: PROJ1_MAIN, actorKind: 'participant', actorUserId: PART_P1 });
      const gP2 = await triggerLiveTurn({ hostDaemon: daemonA, browserWs: p2Ws, sessionName: PROJ1_MAIN, actorKind: 'participant', actorUserId: PART_P2 });

      const expandForActor = async (token: string, agentType: string, text: string) => {
        const res = await aliasMcpList({
          endpoint: { serverId: HOST_A.id, token: HOST_A.token, workerUrl: baseUrl },
          loadSharedMachineAuthority: async () => token,
        });
        if (res.status !== 'ok') throw new Error(`alias list failed: ${JSON.stringify(res)}`);
        const map = Object.fromEntries(res.aliases.map((a) => [a.name, a.value]));
        return expandForAgent(text, map, aliasExpansionModeFor(agentType));
      };
      // Re-mint O then check O -> P1 -> P2 sequentially so each token is live during its lookup
      const gO_live = await triggerLiveTurn({ hostDaemon: daemonA, browserWs: oWs, sessionName: PROJ1_MAIN, actorKind: 'owner', actorUserId: OWNER_O });
      expect((await expandForActor(gO_live, 'shell', `echo ;;(${ALIAS_SHARED})`)).text).toBe('echo shared-val-OWNER');
      expect(gP1 !== gO_live && gP2 !== gP1).toBe(true);

      const gP1_live = await triggerLiveTurn({ hostDaemon: daemonA, browserWs: p1Ws, sessionName: PROJ1_MAIN, actorKind: 'participant', actorUserId: PART_P1 });
      expect((await expandForActor(gP1_live, 'shell', `echo ;;(${ALIAS_SHARED})`)).text).toBe('echo shared-val-P1');
      // P1 trying Owner's alias in shell mode fails closed!
      expect((await expandForActor(gP1_live, 'shell', `echo ;;(${ALIAS_O})`)).deliver).toBe(false);

      const gP2_live = await triggerLiveTurn({ hostDaemon: daemonA, browserWs: p2Ws, sessionName: PROJ1_MAIN, actorKind: 'participant', actorUserId: PART_P2 });
      expect((await expandForActor(gP2_live, 'shell', `echo ;;(${ALIAS_SHARED})`)).text).toBe('echo shared-val-P2');
      expect((await expandForActor(gP2_live, 'shell', `echo ;;(${ALIAS_P1})`)).deliver).toBe(false);

      // Viewer V read-only checks: WS session.send refused, exec refused, file routes refused, agent-mcp refused
      viewerWs.ws.send(JSON.stringify({ type: 'session.send', sessionName: PROJ1_MAIN, commandId: 'cmd-viewer-send', text: 'hi' }));
      await waitFor(() => viewerWs.messages.some((m) => m.type === 'command.failed' || String(m.reason ?? '').includes('viewer') || String(m.reason ?? '').includes('forbidden') || String(m.error ?? '').length > 0), 2_000, 'viewer send rejection');
      expect((await fetch(`${baseUrl}/api/machine/exec?serverId=${NODE_D.id}`, {
        method: 'POST', headers: userHeaders(VIEWER_V), body: JSON.stringify({ command: 'x' }),
      })).status).toBe(403);
      expect((await fetch(`${baseUrl}/api/server/${NODE_D.id}/machine-file-list`, {
        method: 'POST', headers: userHeaders(VIEWER_V), body: JSON.stringify({ path: controlledFsRoot }),
      })).status).toBe(403);
      expect((await fetch(`${baseUrl}/api/agent-mcp/run?serverId=${HOST_A.id}`, {
        method: 'POST', headers: userHeaders(VIEWER_V), body: JSON.stringify({ action: 'remove', name: 'local-echo' }),
      })).status).toBe(403);

      // ── Scenario 16: Machine-Group (Multi-Group) & Direct Participant Execute Parity Regression ──
      // 1) Browser /api/machines for P1 & P2 & Viewer V
      const p1BrowserMachines = (await (await fetch(`${baseUrl}/api/machines`, { headers: userHeaders(PART_P1) })).json() as {
        machines: Array<{ serverId: string; execEnabled: boolean; canExecute: boolean; accessRole: string; accessSource?: string; execGranted: boolean }>;
      }).machines;
      const p1NodeC = p1BrowserMachines.find((m) => m.serverId === NODE_C.id);
      const p1NodeD = p1BrowserMachines.find((m) => m.serverId === NODE_D.id);
      const p1NodeG = p1BrowserMachines.find((m) => m.serverId === NODE_G.id);
      expect(p1NodeC).toMatchObject({ execEnabled: true, canExecute: true, accessRole: 'participant', accessSource: 'group', execGranted: false });
      expect(p1NodeD).toMatchObject({ execEnabled: true, canExecute: true, accessRole: 'participant', accessSource: 'share', execGranted: false });
      expect(p1NodeG).toMatchObject({ execEnabled: false, canExecute: false, accessRole: 'participant', accessSource: 'group' });

      const vBrowserMachines = (await (await fetch(`${baseUrl}/api/machines`, { headers: userHeaders(VIEWER_V) })).json() as {
        machines: Array<{ serverId: string; execEnabled: boolean; canExecute: boolean; accessRole: string }>;
      }).machines;
      expect(vBrowserMachines.find((m) => m.serverId === NODE_D.id)).toMatchObject({ execEnabled: false, canExecute: false, accessRole: 'viewer' });

      // 2) Full MCP E2E for P1 against Multi-Group C AND Direct Participant D + Exec-Off G denial
      const p1SendSrc = join(scopedRoot, 'p1-send-c.txt');
      const p1FetchDst = join(scopedRoot, 'p1-fetch-d.txt');
      writeFileSync(p1SendSrc, 'p1-to-multigroup-c', 'utf8');

      await triggerLiveTurn({ hostDaemon: daemonA, browserWs: p1Ws, sessionName: PROJ1_MAIN, actorKind: 'participant', actorUserId: PART_P1 });
      await withDaemonMcpClient({
        host: HOST_A,
        caller: { userId: PART_P1, sessionName: PROJ1_MAIN, projectName: `p1_${tag}` },
        run: async (client) => {
          // Node C (multi-group)
          expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE, arguments: { machine: NODE_C.nodeId, command: 'echo c-p1' } }))).toMatchObject({ outcome: 'completed', stdout: `executed:${NODE_C.id}:echo c-p1` });
          expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_CALL, arguments: { machine: NODE_C.nodeId, tool: 'list_apps' } }))).toMatchObject({ outcome: 'completed' });
          expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.SEND_FILE_TO_MACHINE, arguments: { machine: NODE_C.nodeId, sourcePath: p1SendSrc } })).status).toBe('ok');

          // Node D (direct share, exec_granted=false)
          expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE, arguments: { machine: NODE_D.nodeId, command: 'echo d-p1' } }))).toMatchObject({ outcome: 'completed', stdout: `executed:${NODE_D.id}:echo d-p1` });
          expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_CALL, arguments: { machine: NODE_D.nodeId, tool: 'click', arguments: { x: 1, y: 1 } } }))).toMatchObject({ outcome: 'completed' });
          expect(mcpPayload(await client.callTool({
            name: MEMORY_MCP_TOOL_NAMES.FETCH_FILE_FROM_MACHINE,
            arguments: { machine: NODE_D.nodeId, sourcePath: join(controlledFsRoot, NODE_D.id, 'node-marker.txt'), destinationPath: p1FetchDst },
          })).status).toBe('ok');
          expect(readFileSync(p1FetchDst, 'utf8')).toBe(`hello-from-${NODE_D.id}`);

          // Node G (exec_enabled=false) refuses execute/GUI/file for Participant AND Owner!
          expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE, arguments: { machine: NODE_G.nodeId, command: 'no' } }))).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.EXEC_DISABLED });
          expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_CALL, arguments: { machine: NODE_G.nodeId, tool: 'click', arguments: { x: 1, y: 1 } } }))).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.EXEC_DISABLED });
          expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.SEND_FILE_TO_MACHINE, arguments: { machine: NODE_G.nodeId, sourcePath: p1SendSrc } }))).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.EXEC_DISABLED });
        },
      });
      // Browser machine-file-list on C and D works cleanly for P1!
      for (const node of [NODE_C, NODE_D]) {
        const fl = await fetch(`${baseUrl}/api/server/${node.id}/machine-file-list`, {
          method: 'POST', headers: userHeaders(PART_P1), body: JSON.stringify({ path: join(controlledFsRoot, node.id) }),
        });
        expect(fl.status).toBe(200);
        expect(((await fl.json()) as { entries: Array<{ name: string }> }).entries.map((e) => e.name)).toContain('node-marker.txt');
      }

      // 3) Full MCP E2E for P2 against Multi-Group Node C + Dynamic Membership Removal!
      const gP2_c = await triggerLiveTurn({ hostDaemon: daemonA, browserWs: p2Ws, sessionName: PROJ1_MAIN, actorKind: 'participant', actorUserId: PART_P2 });
      const p2FetchDst = join(scopedRoot, 'p2-fetch-c.txt');
      await withDaemonMcpClient({
        host: HOST_A,
        caller: { userId: PART_P2, sessionName: PROJ1_MAIN, projectName: `p1_${tag}` },
        run: async (client) => {
          expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE, arguments: { machine: NODE_C.nodeId, command: 'echo c-p2' } }))).toMatchObject({ outcome: 'completed', stdout: `executed:${NODE_C.id}:echo c-p2` });
          expect(mcpPayload(await client.callTool({
            name: MEMORY_MCP_TOOL_NAMES.FETCH_FILE_FROM_MACHINE,
            arguments: { machine: NODE_C.nodeId, sourcePath: join(controlledFsRoot, NODE_C.id, 'node-marker.txt'), destinationPath: p2FetchDst },
          })).status).toBe('ok');
          expect(readFileSync(p2FetchDst, 'utf8')).toBe(`hello-from-${NODE_C.id}`);
        },
      });
      const p2Fl = await fetch(`${baseUrl}/api/server/${NODE_C.id}/machine-file-list`, {
        method: 'POST', headers: userHeaders(PART_P2), body: JSON.stringify({ path: join(controlledFsRoot, NODE_C.id) }),
      });
      expect(p2Fl.status).toBe(200);

      // Removing P2 from Team 1 IMMEDIATELY revokes P2's access to Node C (403) while P1 keeps access to C (even after removing C from Team 2)!
      await db.execute('DELETE FROM team_members WHERE team_id = $1 AND user_id = $2', [TEAM_1, PART_P2]);
      expect((await fetch(`${baseUrl}/api/machine/exec?serverId=${NODE_C.id}`, {
        method: 'POST', headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gP2_c), body: JSON.stringify({ command: 'blocked-after-rm' }),
      })).status).toBe(403);
      await removeFromGroup(NODE_C.id, TEAM_2);
      const gP1_c = await triggerLiveTurn({ hostDaemon: daemonA, browserWs: p1Ws, sessionName: PROJ1_MAIN, actorKind: 'participant', actorUserId: PART_P1 });
      expect((await fetch(`${baseUrl}/api/machine/exec?serverId=${NODE_C.id}`, {
        method: 'POST', headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gP1_c), body: JSON.stringify({ command: 'p1-still-team1' }),
      })).status).toBe(200);

      // Owner O also respects NODE_G exec_enabled=false!
      const gO_g = await triggerLiveTurn({ hostDaemon: daemonA, browserWs: oWs, sessionName: PROJ1_MAIN, actorKind: 'owner', actorUserId: OWNER_O });
      const oExecG = await fetch(`${baseUrl}/api/machine/exec?serverId=${NODE_G.id}`, {
        method: 'POST', headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gO_g), body: JSON.stringify({ command: 'blocked-g' }),
      });
      expect(oExecG.status).toBe(403);
      expect(await oExecG.json()).toMatchObject({ reason: MACHINE_DENIAL_REASON.EXEC_DISABLED });
    } finally {
      await Promise.all([oWs.close(), p1Ws.close(), p2Ws.close(), p1ShellWs.close(), p2ShellWs.close(), viewerWs.close()]);
    }
  }, 60_000);
});
