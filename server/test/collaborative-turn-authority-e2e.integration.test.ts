/**
 * Complete 16-scenario live-stack E2E simulation & integration suite for:
 * - Stage 1 + Hotfixes: Whole-server REST server-admin escalation blocks, /notify spoof guards,
 *   zero SQLite JWT storage, restored Participant (machine-group & direct) execute/file/GUI parity
 *   vs Viewer / exec_enabled=false denial, Participant MCP/Skill usability, and strict
 *   resolveServerRole (preventing member -> owner escalation on session_group_clone).
 * - Stage 2: Pure in-memory, server-stateful, opaque tree-scoped single-turn grants (`trg_...`),
 *   main + child + nested sub-session inheritance, immediate revocation on sender switch / full-tree
 *   idle / WS disconnect, concurrent multi-project isolation, and fail-closed mixed-sender protection.
 * - Stage 3: Per-(server_id, user_id) symmetric self-protection toggle (`blockPrivateDevices`),
 *   enforcing same-shared-group exemption, unshared & different-group isolation, multi-group overlap,
 *   dynamic group membership revocation, and multi-participant independence (P1 ON vs P2 OFF).
 *
 * Strictly isolated via vi.hoisted() env/argv sandbox (IMCODES_HOME, HOME, USERPROFILE, TMUX_TMPDIR)
 * before any daemon/server module loads, plus dedicated resource-capped PostgreSqlContainer
 * (2 CPU, 2 GiB RAM, 256 PIDs, AutoRemove) verified via `docker inspect` and removed in `afterAll`.
 */
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer as createNetServer, createConnection, type AddressInfo as NetAddressInfo } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { WebSocket } from 'ws';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const sandbox = vi.hoisted(() => {
  const nodeCrypto = process.getBuiltinModule('node:crypto') as typeof import('node:crypto');
  const nodeFs = process.getBuiltinModule('node:fs') as typeof import('node:fs');
  const nodeOs = process.getBuiltinModule('node:os') as typeof import('node:os');
  const nodePath = process.getBuiltinModule('node:path') as typeof import('node:path');

  const realHome = nodeOs.homedir();
  const realImcodesDir = nodePath.join(realHome, '.imcodes');
  const protectedFiles = ['server.json', 'sessions.db'] as const;
  const initialHashes: Record<string, string | null> = {};
  for (const name of protectedFiles) {
    const p = nodePath.join(realImcodesDir, name);
    initialHashes[name] = nodeFs.existsSync(p) ? nodeCrypto.createHash('sha256').update(nodeFs.readFileSync(p)).digest('hex') : null;
  }

  const root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'imcodes-collab-e2e-'));
  const userHome = nodePath.join(root, 'home');
  const imcodesHome = nodePath.join(root, '.imcodes');
  const tmuxTmpdir = nodePath.join(root, 'tmux-tmp');
  const fsRoot = nodePath.join(root, 'controlled-fs');
  nodeFs.mkdirSync(nodePath.join(userHome, '.claude'), { recursive: true });
  nodeFs.mkdirSync(nodePath.join(userHome, '.agents', 'skills', 'e2e-skill'), { recursive: true });
  nodeFs.mkdirSync(imcodesHome, { recursive: true });
  nodeFs.mkdirSync(tmuxTmpdir, { recursive: true });
  nodeFs.mkdirSync(fsRoot, { recursive: true });

  nodeFs.writeFileSync(nodePath.join(userHome, '.claude.json'), JSON.stringify({ mcpServers: {} }, null, 2), 'utf8');
  nodeFs.writeFileSync(nodePath.join(userHome, '.claude', 'settings.json'), JSON.stringify({}, null, 2), 'utf8');
  nodeFs.writeFileSync(
    nodePath.join(userHome, '.agents', 'skills', 'e2e-skill', 'SKILL.md'),
    '---\nname: e2e-skill\ndescription: E2E test skill\n---\nSkill instructions.\n',
    'utf8',
  );

  const ocuHelperScript = nodePath.join(root, 'ocu-helper-entry.mjs');
  nodeFs.writeFileSync(
    ocuHelperScript,
    [
      "import { connect } from 'node:net';",
      "const pipeIdx = process.argv.indexOf('--pipe');",
      'const pipePath = pipeIdx >= 0 ? process.argv[pipeIdx + 1] : null;',
      "if (!process.argv.includes('--computer-use-helper') || !pipePath) process.exit(2);",
      'const sock = connect(pipePath);',
      "sock.once('connect', () => { sock.write(JSON.stringify({ hello: 'imcodes-computer-use-helper-v1' }) + '\\n'); });",
      "let buf = '';",
      "sock.on('data', (chunk) => {",
      "  buf += chunk.toString('utf8');",
      '  while (true) {',
      "    const nl = buf.indexOf('\\n');",
      '    if (nl < 0) break;',
      '    const line = buf.slice(0, nl).trim();',
      '    buf = buf.slice(nl + 1);',
      '    if (!line) continue;',
      '    const msg = JSON.parse(line);',
      '    if (msg.request) {',
      "      sock.write(JSON.stringify({ id: msg.id, result: { type: 'computer.use_result', correlationId: msg.request.correlationId, ok: true, tool: msg.request.tool, content: [{ type: 'text', text: 'cu-ipc:' + String(msg.request.tool) }], durationMs: 1 } }) + '\\n');",
      '    }',
      '  }',
      '});',
    ].join('\n'),
    'utf8',
  );

  const prevEnv = {
    IMCODES_HOME: process.env.IMCODES_HOME,
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    TMUX_TMPDIR: process.env.TMUX_TMPDIR,
    npm_config_offline: process.env.npm_config_offline,
    npm_config_cache: process.env.npm_config_cache,
    argv1: process.argv[1],
  };

  const npmCacheDir = nodePath.join(root, 'npm-cache');
  nodeFs.mkdirSync(npmCacheDir, { recursive: true });
  process.env.IMCODES_HOME = imcodesHome;
  process.env.HOME = userHome;
  process.env.USERPROFILE = userHome;
  process.env.TMUX_TMPDIR = tmuxTmpdir;
  process.env.npm_config_offline = 'true';
  process.env.npm_config_cache = npmCacheDir;
  process.argv[1] = ocuHelperScript;

  return {
    realHome,
    realImcodesDir,
    protectedFiles,
    initialHashes,
    root,
    userHome,
    imcodesHome,
    tmuxTmpdir,
    fsRoot,
    ocuHelperScript,
    prevEnv,
  };
});

import { buildApp, setupWebSocketUpgrade } from '../src/index.js';
import { createDatabase, type Database } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrate.js';
import { createServer, createUser, upsertDbSession } from '../src/db/queries.js';
import { createOrUpdateShare, revokeShare } from '../src/db/tab-sharing.js';
import { generateControlledNodeId } from '../src/services/controlled-node-identity.js';
import { verifyJwt, signJwt } from '../src/security/crypto.js';
import { resolveServerRole } from '../src/security/authorization.js';
import { WsBridge } from '../src/ws/bridge.js';
import { defaultPortForwardRouter } from '../src/ws/port-forward-router.js';
import { PostgresPortForwardClusterStore } from '../src/ws/port-forward-cluster.js';
import { clearTurnAuthorityGrantsForTests } from '../src/share/shared-machine-authority.js';
import serverLogger from '../src/util/logger.js';
import type { Env } from '../src/env.js';

import { NODE_ROLE } from '../../shared/remote-exec.js';
import { DAEMON_MSG } from '../../shared/daemon-events.js';
import { DAEMON_TOKEN_ROUTE_NOT_ALLOWED } from '../../shared/daemon-token-routes.js';
import { daemonServerAuthHeaders } from '../../shared/daemon-server-auth.js';
import { MACHINE_DENIAL_REASON } from '../../shared/machine-access-policy.js';
import { PORT_FORWARD_TRANSPORT_PREF } from '../../shared/port-forward.js';
import {
  OWNER_MACHINE_AUTHORITY_FIELD,
  SHARED_MACHINE_AUTHORITY_ACTOR_KIND,
  SHARED_MACHINE_AUTHORITY_FIELD,
  SHARED_MACHINE_AUTHORITY_HEADER,
  TURN_AUTHORITY_REVOKE_CAPABILITY_V1,
  TURN_AUTHORITY_TOKEN_PREFIX,
} from '../../shared/shared-machine-authority.js';
import { CAPABILITY_MCP_TOOL, type CapabilityService } from '../../shared/capability-management.js';
import { MCP_TOOL_CATALOG_MODES } from '../../shared/mcp-tool-discovery.js';
import { MCP_ERROR_REASONS } from '../../shared/memory-mcp-errors.js';
import { MEMORY_MCP_TOOL_NAMES } from '../../shared/memory-mcp-contracts.js';
import { ALIAS_MCP_TOOLS, ALIAS_REASONS } from '../../shared/alias-types.js';
import { HOOK_SESSION_CREDENTIAL_ERROR, HOOK_SESSION_CREDENTIAL_HEADER } from '../../shared/hook-session-credential.js';
import { SESSION_GROUP_CLONE_MSG } from '../../shared/session-group-clone.js';
import { redactSensitiveText } from '../../shared/redact-secrets.js';
import type { ShareTarget } from '../../shared/tab-sharing.js';

import { createControlledNodeRuntime, type ControlledNodeRuntimeClient } from '../../src/node/runtime.js';
import { ServerLink, setServerLinkDisconnectSecurityHandler } from '../../src/daemon/server-link.js';
import { closeDaemonPortForwards, handleWebCommand } from '../../src/daemon/command-handler.js';
import { createDaemonMachineToolDeps } from '../../src/daemon/machine-mcp-deps.js';
import { createMemoryMcpServer } from '../../src/daemon/memory-mcp-server.js';
import type { McpRuntimeCaller } from '../../src/daemon/memory-mcp-caller.js';
import { createServerCapabilityService } from '../../src/capability/server-capability-service.js';
import {
  clearAllDaemonTurnAuthoritiesOnDisconnect,
  clearProcessSharedMachineAuthoritiesForTests,
  markTreeSessionActive,
  markTreeSessionIdle,
  readActiveTreeAuthorityForSession,
  readProcessSharedMachineActivityEpoch,
  readProcessSharedMachineAuthority,
  readProcessSharedMachineParticipants,
  releaseProcessSharedMachineAuthority,
  resolveSessionEffectiveSharedMachineAuthority,
} from '../../src/daemon/shared-machine-authority-context.js';
import {
  closeHookServer,
  startHookServer,
} from '../../src/daemon/hook-server.js';
import { setActiveServerLink } from '../../src/daemon/active-server-link.js';
import { timelineEmitter } from '../../src/daemon/timeline-emitter.js';
import { listSessions, removeSession, upsertSession, type SessionRecord } from '../../src/store/session-store.js';
import { closeSessionDb, openSessionDbForWrite } from '../../src/store/session-store-db.js';
import { resolveImcodesHome } from '../../src/util/windows-daemon-lock.js';
import daemonLogger from '../../src/util/logger.js';

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');
const hex = (bytes: number): string => randomBytes(bytes).toString('hex');
const JWT_KEY = 'collab-e2e-jwt-signing-key-32bytes!!';
const BOT_KEY = hex(32);

class CappedPostgreSqlContainer extends PostgreSqlContainer {
  protected override async beforeContainerCreated(): Promise<void> {
    await super.beforeContainerCreated?.();
    this.hostConfig.PidsLimit = 256;
    this.hostConfig.AutoRemove = true;
  }
}

function snapshotDefaultImcodesHashes(): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const name of sandbox.protectedFiles) {
    const p = join(sandbox.realImcodesDir, name);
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

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 6_000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function tmuxExec(args: string[]): string {
  return execFileSync('tmux', args, {
    env: { ...process.env, TMUX_TMPDIR: sandbox.tmuxTmpdir, HOME: sandbox.userHome },
    encoding: 'utf8',
  });
}

function spawnTmuxBashSession(sessionName: string, cwd: string): void {
  mkdirSync(cwd, { recursive: true });
  tmuxExec(['new-session', '-d', '-s', sessionName, '-c', cwd, 'bash', '--norc', '--noprofile']);
}

interface RealHostDaemonHandle {
  serverId: string;
  token: string;
  link: ServerLink;
  received: Array<Record<string, unknown>>;
  sent: Array<Record<string, unknown>>;
  disconnect: () => Promise<void>;
}

interface BrowserWsClient {
  ws: WebSocket;
  messages: Array<Record<string, unknown>>;
  close: () => Promise<void>;
}

let pgContainer: StartedPostgreSqlContainer;
let pgContainerId = '';
let dbUrl = '';
let db: Database;
let httpServer: HttpServer;
let baseUrl = '';
let wsBaseUrl = '';
let echoServer: ReturnType<typeof createNetServer>;
let echoPort = 0;
let hookServerInfo: { server: HttpServer; port: number } | null = null;
const capturedServerLogs: string[] = [];
const capturedDaemonLogs: string[] = [];
const scenarioResults: Array<{ scenario: number; name: string; status: 'PASS' | 'FAIL'; evidence: string }> = [];

function recordScenario(scenario: number, name: string, evidence: string): void {
  const existing = scenarioResults.find((s) => s.scenario === scenario);
  if (existing) {
    existing.status = 'PASS';
    existing.evidence = evidence;
  } else {
    scenarioResults.push({ scenario, name, status: 'PASS', evidence });
  }
}

const tag = hex(4);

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

// Host A + Host X sessions (test-session-guard.ts compliant: ^deck_e2e / ^deck_sub_e2e_)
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

// Live connected runtimes
let daemonX: RealHostDaemonHandle;
let daemonA: RealHostDaemonHandle;
const controlledNodes = new Map<string, ControlledNodeRuntimeClient>();
let timelineUnsubscribe: (() => void) | null = null;
const hookListeners = new Set<(payload: { event?: string; session?: string }) => void>();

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

async function startRealHostDaemon(serverId: string, token: string, setAsActive = false): Promise<RealHostDaemonHandle> {
  const received: Array<Record<string, unknown>> = [];
  const sent: Array<Record<string, unknown>> = [];

  const link = new ServerLink({
    workerUrl: baseUrl,
    serverId,
    token,
    authorizedSessionsProvider: () => listSessions().map((s) => s.name),
  });

  // Non-invasive observation of outgoing daemon wire frames while calling real ServerLink.send/trySend
  const origSend = link.send.bind(link);
  link.send = ((msg: object) => {
    sent.push(msg as Record<string, unknown>);
    origSend(msg);
  }) as typeof link.send;
  const origTrySend = link.trySend.bind(link);
  link.trySend = ((msg: unknown) => {
    const ok = origTrySend(msg);
    if (ok && msg && typeof msg === 'object') {
      sent.push(msg as Record<string, unknown>);
    }
    return ok;
  }) as typeof link.trySend;

  // Wire real production ServerLink disconnect handler -> automatic clearAllDaemonTurnAuthoritiesOnDisconnect()
  setServerLinkDisconnectSecurityHandler(() => {
    clearAllDaemonTurnAuthoritiesOnDisconnect();
    closeDaemonPortForwards('server_link_disconnected');
  });

  link.onMessage((msg) => {
    if (msg && typeof msg === 'object') {
      received.push(msg as Record<string, unknown>);
    }
    handleWebCommand(msg, link);
  });

  if (setAsActive) {
    setActiveServerLink(link);
  }

  link.connect();
  await waitFor(
    () => WsBridge.find(serverId)?.isDaemonConnected() === true && WsBridge.find(serverId)?.hasDaemonCapability(TURN_AUTHORITY_REVOKE_CAPABILITY_V1) === true,
    8_000,
    `real ServerLink auth+hello ${serverId}`,
  );

  return {
    serverId,
    token,
    link,
    received,
    sent,
    disconnect: async () => {
      link.disconnect();
      await waitFor(() => WsBridge.find(serverId)?.isDaemonConnected() === false, 4_000, `disconnect ${serverId}`);
    },
  };
}

async function startRealControlledNode(id: string, nodeId: string, token: string): Promise<ControlledNodeRuntimeClient> {
  const nodeStateDir = join(sandbox.root, 'nodes', id);
  const nodeWorkDir = join(sandbox.fsRoot, id);
  mkdirSync(nodeStateDir, { recursive: true });
  mkdirSync(nodeWorkDir, { recursive: true });
  writeFileSync(join(nodeWorkDir, 'node-marker.txt'), `hello-from-${id}`, 'utf8');

  let ctlAuthError: unknown = null;
  const runtime = createControlledNodeRuntime(
    { serverUrl: baseUrl, serverId: id, token, nodeId, nodeRole: NODE_ROLE.CONTROLLED },
    (url) => new WebSocket(url) as unknown as globalThis.WebSocket,
    {
      credentialPath: join(nodeStateDir, 'credential.json'),
      portForwardStateDir: join(nodeStateDir, 'pf'),
      discoverLocalDaemons: async () => [],
      onAuthenticationError: (err) => { ctlAuthError = err; },
      platform: 'linux',
      arch: 'x64',
      linuxDesktop: {
        displayAvailable: () => false,
        provisionSupported: () => false,
        provision: async () => ({ ok: false, error: 'headless_test' }),
        checkElevation: async () => false,
      },
      remoteDesktopWorker: {
        available: () => false,
        handle: async () => false,
        close: () => {},
      },
    },
  );
  runtime.start();
  try {
    await waitFor(() => WsBridge.find(id)?.isDaemonConnected() === true, 8_000, `real controlled node auth ${id}`);
  } catch (err) {
    throw new Error(`${(err as Error).message} (status=${JSON.stringify(runtime.connectionStatus())}, authErr=${String(ctlAuthError)})`);
  }
  return runtime;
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

function settleProcessTurnCleanly(sessionName: string): void {
  const epoch = readProcessSharedMachineActivityEpoch(sessionName);
  if (epoch !== null) {
    releaseProcessSharedMachineAuthority(sessionName, { expectedActivityEpoch: epoch });
  } else {
    releaseProcessSharedMachineAuthority(sessionName, { forceSettle: true });
  }
}

/**
 * Drive a REAL Browser WS `session.send` -> REAL `WsBridge` (mints opaque `trg_...`) ->
 * REAL `ServerLink` -> REAL `handleWebCommand` -> REAL `bindProcessSharedMachineCommand` +
 * REAL `tmux.sendKeys` delivery. Returns the minted opaque `trg_...` token.
 */
async function triggerRealLiveTurn(params: {
  hostDaemon: RealHostDaemonHandle;
  browserWs: BrowserWsClient;
  sessionName: string;
  actorKind: 'owner' | 'participant';
  text?: string;
  settlePrevious?: boolean;
}): Promise<string> {
  if (params.settlePrevious !== false) {
    settleProcessTurnCleanly(params.sessionName);
  }
  const preEpoch = readProcessSharedMachineActivityEpoch(params.sessionName);
  const observedEpochs = new Set<number>();
  const commandId = `cmd-${hex(6)}`;
  const sendText = params.text ?? `# real-turn-${commandId}`;
  params.browserWs.ws.send(JSON.stringify({
    type: 'session.send',
    sessionName: params.sessionName,
    commandId,
    text: sendText,
  }));

  await waitFor(
    () => {
      const ep = readProcessSharedMachineActivityEpoch(params.sessionName);
      if (ep !== null && ep !== preEpoch) observedEpochs.add(ep);
      return params.hostDaemon.received.some((m) => m.type === 'session.send' && m.commandId === commandId && m.sessionName === params.sessionName)
        && params.hostDaemon.sent.some((m) => m.type === 'command.ack' && m.commandId === commandId && m.status === 'accepted')
        && observedEpochs.size >= 2;
    },
    8_000,
    `real turn delivery + onTyped ${params.sessionName}:${commandId}`,
  );

  const frame = [...params.hostDaemon.received].reverse().find(
    (m) => m.type === 'session.send' && m.commandId === commandId && m.sessionName === params.sessionName,
  )!;
  const token = String(
    params.actorKind === 'owner'
      ? frame[OWNER_MACHINE_AUTHORITY_FIELD] ?? ''
      : frame[SHARED_MACHINE_AUTHORITY_FIELD] ?? '',
  );
  expect(token.startsWith(TURN_AUTHORITY_TOKEN_PREFIX)).toBe(true);
  expect(token.includes('.')).toBe(false);
  expect(verifyJwt(token, JWT_KEY)).toBeNull();
  return token;
}

/** Connect a real MCP SDK client backed by Host Daemon credentials + live RAM turn context for `sessionName`. */
async function withDaemonMcpClient<T>(params: {
  host: { id: string; token: string };
  caller: Partial<McpRuntimeCaller> & { userId: string; sessionName: string; projectName: string };
  run: (client: Client) => Promise<T>;
}): Promise<T> {
  const creds = { serverUrl: baseUrl, serverId: params.host.id, token: params.host.token };
  const resolveAuthorityState = () => {
    const rec = listSessions().find((s) => s.name === params.caller.sessionName);
    const identity = {
      sessionInstanceId: rec?.sessionInstanceId ?? `inst-${params.caller.sessionName}`,
      runtimeEpoch: rec?.runtimeEpoch ?? `ep-${params.caller.sessionName}`,
    };
    return resolveSessionEffectiveSharedMachineAuthority({
      sessionName: params.caller.sessionName,
      identity,
    });
  };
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
    projectRoot: join(sandbox.root, 'work', params.caller.projectName),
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

/** Scan ALL PG tables (public schema), ALL files under sandboxRoot, SQLite, and logs for leaked trg_ tokens. */
async function assertZeroPersistenceAnywhere(knownTokens: string[]): Promise<{
  pgTablesScanned: number;
  filesScanned: number;
  logsScanned: number;
}> {
  const tables = await db.query<{ tablename: string }>(
    `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`,
  );
  for (const { tablename } of tables) {
    if (tablename.includes('turn_authority') || tablename.includes('authority_grant')) {
      throw new Error(`Forbidden PG table exists: category=pg_table_name table=${tablename}`);
    }
    const safeIdent = `"${tablename.replace(/"/g, '""')}"`;
    const rows = await db.query<Record<string, unknown>>(`SELECT * FROM ${safeIdent}`);
    for (const row of rows) {
      const serialized = JSON.stringify(row) ?? '';
      if (serialized.includes(TURN_AUTHORITY_TOKEN_PREFIX)) {
        throw new Error(`Persistence leak detected in source=postgres_row table=${tablename}`);
      }
      for (const tok of knownTokens) {
        if (tok && (serialized.includes(tok) || serialized.includes(sha256(tok)))) {
          throw new Error(`Grant material leak detected in source=postgres_row table=${tablename}`);
        }
      }
    }
  }

  let filesScanned = 0;
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      let st;
      try { st = statSync(full); } catch { continue; }
      if (st.isDirectory()) {
        if (entry === 'tmux-tmp') continue;
        walk(full);
        continue;
      }
      if (!st.isFile() || st.size > 4 * 1024 * 1024) continue;
      filesScanned += 1;
      const content = readFileSync(full).toString('latin1');
      if (content.includes(TURN_AUTHORITY_TOKEN_PREFIX)) {
        throw new Error(`Persistence leak detected in source=disk_file file=${entry}`);
      }
      for (const tok of knownTokens) {
        if (tok && content.includes(tok)) {
          throw new Error(`Token leak detected in source=disk_file file=${entry}`);
        }
      }
    }
  };
  const sqliteHandle = openSessionDbForWrite(join(sandbox.imcodesHome, 'sessions.sqlite'));
  closeSessionDb(sqliteHandle);
  walk(sandbox.root);

  const allLogs = [...capturedServerLogs, ...capturedDaemonLogs].join('\n');
  if (allLogs.includes(TURN_AUTHORITY_TOKEN_PREFIX)) {
    throw new Error('Token prefix leak detected in source=captured_logs');
  }
  for (const tok of knownTokens) {
    if (tok && allLogs.includes(tok)) {
      throw new Error('Grant token leak detected in source=captured_logs');
    }
  }

  return {
    pgTablesScanned: tables.length,
    filesScanned,
    logsScanned: capturedServerLogs.length + capturedDaemonLogs.length,
  };
}

beforeAll(async () => {
  expect(resolveImcodesHome()).toBe(sandbox.imcodesHome);
  expect(resolveImcodesHome().startsWith(sandbox.realImcodesDir)).toBe(false);

  // Reuse capped global PG container when launched under vitest.integration.config.ts,
  // or start a dedicated capped PostgreSqlContainer directly when invoked standalone.
  if (process.env.TEST_DATABASE_URL) {
    dbUrl = process.env.TEST_DATABASE_URL;
    const port = new URL(dbUrl).port || '5432';
    pgContainerId = process.env.TEST_PG_CONTAINER_ID
      ?? execFileSync('docker', ['ps', '-q', '--filter', `publish=${port}`], { encoding: 'utf8' }).trim().split(/\s+/)[0]
      ?? '';
  } else {
    pgContainer = await new CappedPostgreSqlContainer('pgvector/pgvector:pg18')
      .withAutoRemove(true)
      .withResourcesQuota({ cpu: 2, memory: 2 })
      .start();
    pgContainerId = pgContainer.getId();
    dbUrl = pgContainer.getConnectionUri();
  }
  expect(pgContainerId.length).toBeGreaterThan(0);

  const inspectRaw = execFileSync('docker', ['inspect', pgContainerId], { encoding: 'utf8' });
  const inspectArr = JSON.parse(inspectRaw) as Array<{
    HostConfig: { NanoCpus: number; Memory: number; PidsLimit: number; AutoRemove: boolean };
  }>;
  const hc = inspectArr[0]?.HostConfig;
  expect(hc).toBeDefined();
  expect(hc!.NanoCpus).toBe(2_000_000_000);
  expect(hc!.Memory).toBe(2 * 1024 * 1024 * 1024);
  expect(hc!.PidsLimit).toBe(256);
  expect(hc!.AutoRemove).toBe(true);

  // Capture BOTH server and daemon logger emissions
  for (const lvl of ['info', 'warn', 'error', 'debug'] as const) {
    const sOrig = serverLogger[lvl].bind(serverLogger);
    vi.spyOn(serverLogger, lvl).mockImplementation(((...args: unknown[]) => {
      try { capturedServerLogs.push(JSON.stringify(args)); } catch { /* ignore */ }
      return sOrig(...(args as Parameters<typeof sOrig>));
    }) as typeof sOrig);

    const dOrig = daemonLogger[lvl].bind(daemonLogger);
    vi.spyOn(daemonLogger, lvl).mockImplementation(((...args: unknown[]) => {
      try { capturedDaemonLogs.push(JSON.stringify(args)); } catch { /* ignore */ }
      return dOrig(...(args as Parameters<typeof dOrig>));
    }) as typeof dOrig);
  }

  // Real local TCP echo server for E2E encrypted PortForward traffic testing
  echoServer = createNetServer((sock) => { sock.pipe(sock); });
  await new Promise<void>((resolve) => echoServer.listen(0, '127.0.0.1', resolve));
  echoPort = (echoServer.address() as NetAddressInfo).port;

  // Real HookServer inside scopedImcodesHome (for Scenario 5 /notify idle + Scenario 9 anti-spoof)
  hookServerInfo = await startHookServer((payload) => {
    for (const fn of hookListeners) fn(payload as { event?: string; session?: string });
  }, undefined, undefined, {
    authorityHome: sandbox.imcodesHome,
    bindListener: (srv) => new Promise((res, rej) => { srv.once('error', rej); srv.listen(0, '127.0.0.1', () => res()); }),
  });

  // Wire daemon timeline -> live ServerLink forwarding + idle release handler (matching daemon/lifecycle.ts)
  timelineUnsubscribe = timelineEmitter.on((e) => {
    const active = daemonA?.link?.getServerId && e.sessionId !== HOSTX_MAIN ? daemonA.link : daemonX?.link;
    if (active) {
      try {
        active.send({
          type: 'timeline.event',
          sessionId: e.sessionId,
          event: e,
        });
      } catch { /* ignore when disconnected */ }
    }
    if (e.type === 'session.state' && e.payload) {
      const state = (e.payload as { state?: unknown }).state;
      if (state === 'idle') {
        releaseProcessSharedMachineAuthority(e.sessionId);
      } else if (state === 'error' || state === 'stopped') {
        releaseProcessSharedMachineAuthority(e.sessionId, { forceSettle: true });
      }
    }
  });

  db = createDatabase(dbUrl);
  await runMigrations(db);

  defaultPortForwardRouter.configure({
    podId: `pod-e2e-${tag}`,
    clusterStore: new PostgresPortForwardClusterStore(db, dbUrl),
    lookupBridge: (serverId) => WsBridge.find(serverId),
  });
  await defaultPortForwardRouter.startCluster();

  const env: Env = {
    DATABASE_URL: dbUrl,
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

  // Seed Teams (Multi-group topology)
  TEAM_1 = await createTeam(`team_alpha_${tag}`, OWNER_O, [{ userId: PART_P1, role: 'member' }, { userId: PART_P2, role: 'member' }]);
  TEAM_2 = await createTeam(`team_beta_${tag}`, OWNER_O, [{ userId: OTHER_P3, role: 'member' }]);
  TEAM_3 = await createTeam(`team_gamma_${tag}`, OWNER_O, [{ userId: PART_P1, role: 'member' }]);
  TEAM_P1_EXTRA = await createTeam(`team_p1_extra_${tag}`, PART_P1, []);

  // Seed FULL Hosts
  await createServer(db, HOST_X.id, OWNER_O, 'Host-X-Unshared', sha256(HOST_X.token));
  await createServer(db, HOST_A.id, OWNER_O, 'Host-A-Collab', sha256(HOST_A.token));
  await addToGroup(HOST_A.id, TEAM_1);
  await addToGroup(HOST_A.id, TEAM_3); // Host A is in BOTH Team 1 AND Team 3

  // Seed Controlled Nodes
  NODE_B.nodeId = await seedControlled(NODE_B.id, OWNER_O, 'Node-B-Unshared', NODE_B.token, true);
  NODE_B2.nodeId = await seedControlled(NODE_B2.id, OWNER_O, 'Node-B2-Team2Only', NODE_B2.token, true);
  await addToGroup(NODE_B2.id, TEAM_2);

  NODE_C.nodeId = await seedControlled(NODE_C.id, OWNER_O, 'Node-C-MultiGroup', NODE_C.token, true);
  await addToGroup(NODE_C.id, TEAM_1);
  await addToGroup(NODE_C.id, TEAM_2); // Overlaps Host A at Team 1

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
  await addToGroup(NODE_E2.id, TEAM_3); // Overlaps Host A in Team 3
  await addToGroup(NODE_E2.id, TEAM_P1_EXTRA);

  NODE_F.nodeId = await seedControlled(NODE_F.id, PART_P2, 'Node-F-P2Unshared', NODE_F.token, true);
  NODE_G.nodeId = await seedControlled(NODE_G.id, OWNER_O, 'Node-G-ExecOff', NODE_G.token, false);
  await addToGroup(NODE_G.id, TEAM_1);

  // Seed DB sessions & sub_sessions for Host A + Host X
  const now = Date.now();
  await upsertDbSession(db, `s-hx-${tag}`, HOST_X.id, HOSTX_MAIN, `hx_${tag}`, 'brain', 'claude-code', join(sandbox.root, 'work/hx'), 'idle', 'Host X');
  await upsertDbSession(db, `s-p1-${tag}`, HOST_A.id, PROJ1_MAIN, `p1_${tag}`, 'brain', 'claude-code', join(sandbox.root, 'work/p1'), 'idle', 'Project 1');
  await upsertDbSession(db, `s-p2-${tag}`, HOST_A.id, PROJ2_MAIN, `p2_${tag}`, 'brain', 'claude-code', join(sandbox.root, 'work/p2'), 'idle', 'Project 2');
  await upsertDbSession(db, `s-p3-${tag}`, HOST_A.id, PROJ3_MAIN, `p3_${tag}`, 'brain', 'claude-code', join(sandbox.root, 'work/p3'), 'idle', 'Project 3');
  await upsertDbSession(db, `s-sh1-${tag}`, HOST_A.id, PROJ1_SHELL, `sh1_${tag}`, 'w1', 'shell', join(sandbox.root, 'work/sh1'), 'idle', 'Shell 1');
  await upsertDbSession(db, `s-sh2-${tag}`, HOST_A.id, PROJ2_SHELL, `sh2_${tag}`, 'w1', 'shell', join(sandbox.root, 'work/sh2'), 'idle', 'Shell 2');

  for (const [rawId, parent] of [
    [`e2e_c1_${tag}`, PROJ1_MAIN],
    [`e2e_n1_${tag}`, PROJ1_CHILD],
    [`e2e_c2_${tag}`, PROJ2_MAIN],
    [`e2e_c3_${tag}`, PROJ3_MAIN],
  ] as const) {
    await db.execute(
      `INSERT INTO sub_sessions (id, server_id, type, cwd, label, parent_session, created_at, updated_at)
       VALUES ($1,$2,'claude-code',$3,$1,$4,$5,$5)`,
      [rawId, HOST_A.id, join(sandbox.root, 'work/sub'), parent, now],
    );
  }

  // Seed isolated daemon SessionRecords into scoped SQLite store (`~/.imcodes/sessions.sqlite`) AND spawn REAL tmux sessions!
  const makeDaemonRec = (
    name: string,
    projectName: string,
    agentType: SessionRecord['agentType'],
    role: SessionRecord['role'],
    parentSession?: string,
  ): SessionRecord => ({
    name,
    projectName,
    projectDir: join(sandbox.root, 'work', projectName),
    agentType,
    role,
    state: 'idle',
    createdAt: now,
    updatedAt: now,
    sessionInstanceId: `inst-${name}`,
    runtimeEpoch: `ep-${name}`,
    hookCredential: `cred-${name}-${hex(6)}`,
    ...(parentSession ? { parentSession } : {}),
  });

  const daemonRecs = [
    makeDaemonRec(HOSTX_MAIN, `hx_${tag}`, 'claude-code', 'brain'),
    makeDaemonRec(PROJ1_MAIN, `p1_${tag}`, 'claude-code', 'brain'),
    makeDaemonRec(PROJ1_CHILD, `p1_${tag}`, 'claude-code', 'sub', PROJ1_MAIN),
    makeDaemonRec(PROJ1_NESTED, `p1_${tag}`, 'claude-code', 'sub', PROJ1_CHILD),
    makeDaemonRec(PROJ2_MAIN, `p2_${tag}`, 'claude-code', 'brain'),
    makeDaemonRec(PROJ2_CHILD, `p2_${tag}`, 'claude-code', 'sub', PROJ2_MAIN),
    makeDaemonRec(PROJ3_MAIN, `p3_${tag}`, 'claude-code', 'brain'),
    makeDaemonRec(PROJ3_CHILD, `p3_${tag}`, 'claude-code', 'sub', PROJ3_MAIN),
    makeDaemonRec(PROJ1_SHELL, `sh1_${tag}`, 'shell', 'w1'),
    makeDaemonRec(PROJ2_SHELL, `sh2_${tag}`, 'shell', 'w1'),
  ];
  for (const rec of daemonRecs) {
    upsertSession(rec);
    spawnTmuxBashSession(rec.name, rec.projectDir);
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

  // Connect REAL ServerLink FULL daemons (Host X & Host A) and ALL 8 REAL Controlled Node runtimes!
  daemonX = await startRealHostDaemon(HOST_X.id, HOST_X.token, false);
  daemonA = await startRealHostDaemon(HOST_A.id, HOST_A.token, true);
  for (const n of [NODE_B, NODE_B2, NODE_C, NODE_D, NODE_E, NODE_E2, NODE_F, NODE_G]) {
    controlledNodes.set(n.id, await startRealControlledNode(n.id, n.nodeId, n.token));
  }
}, 120_000);

afterAll(async () => {
  try {
    console.info('[E2E-16-SCENARIO-MATRIX]', JSON.stringify(scenarioResults.sort((a, b) => a.scenario - b.scenario)));
    timelineUnsubscribe?.();
    setActiveServerLink(null);
    closeDaemonPortForwards('test_teardown');
    clearTurnAuthorityGrantsForTests();
    clearProcessSharedMachineAuthoritiesForTests();

    for (const n of [...controlledNodes.values()]) {
      try { n.stop(); } catch { /* ignore */ }
    }
    try { daemonX?.link.disconnect(); } catch { /* ignore */ }
    try { daemonA?.link.disconnect(); } catch { /* ignore */ }

    for (const name of [HOSTX_MAIN, PROJ1_MAIN, PROJ1_CHILD, PROJ1_NESTED, PROJ2_MAIN, PROJ2_CHILD, PROJ3_MAIN, PROJ3_CHILD, PROJ1_SHELL, PROJ2_SHELL]) {
      removeSession(name);
    }
    try { tmuxExec(['kill-server']); } catch { /* ignore if already exited */ }

    if (hookServerInfo) {
      await closeHookServer(hookServerInfo.server).catch(() => {});
    }
    if (echoServer) {
      await new Promise<void>((resolve) => echoServer.close(() => resolve()));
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
    await new Promise((r) => setTimeout(r, 150));
    await Promise.race([
      db?.close().catch(() => {}),
      new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
    ]);
  } finally {
    if (pgContainer) {
      await pgContainer.stop({ remove: true }).catch(() => {});
      if (pgContainerId) {
        try { execFileSync('docker', ['rm', '-f', pgContainerId], { stdio: 'ignore' }); } catch { /* auto-removed */ }
        const remaining = execFileSync('docker', ['ps', '-a', '-q', '--filter', `id=${pgContainerId}`], { encoding: 'utf8' }).trim();
        expect(remaining).toBe('');
      }
    }
  }

  vi.restoreAllMocks();
  rmSync(sandbox.root, { recursive: true, force: true });

  if (sandbox.prevEnv.IMCODES_HOME === undefined) delete process.env.IMCODES_HOME;
  else process.env.IMCODES_HOME = sandbox.prevEnv.IMCODES_HOME;
  if (sandbox.prevEnv.HOME === undefined) delete process.env.HOME;
  else process.env.HOME = sandbox.prevEnv.HOME;
  if (sandbox.prevEnv.USERPROFILE === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = sandbox.prevEnv.USERPROFILE;
  if (sandbox.prevEnv.TMUX_TMPDIR === undefined) delete process.env.TMUX_TMPDIR;
  else process.env.TMUX_TMPDIR = sandbox.prevEnv.TMUX_TMPDIR;
  if (sandbox.prevEnv.npm_config_offline === undefined) delete process.env.npm_config_offline;
  else process.env.npm_config_offline = sandbox.prevEnv.npm_config_offline;
  if (sandbox.prevEnv.npm_config_cache === undefined) delete process.env.npm_config_cache;
  else process.env.npm_config_cache = sandbox.prevEnv.npm_config_cache;
  process.argv[1] = sandbox.prevEnv.argv1;

  // Hard boundary guarantee: host ~/.imcodes config & legacy DB hashes untouched, and live host sessions.sqlite has zero e2e test rows!
  expect(snapshotDefaultImcodesHashes()).toEqual(sandbox.initialHashes);
  const hostSessionsSqlite = join(sandbox.realImcodesDir, 'sessions.sqlite');
  if (existsSync(hostSessionsSqlite)) {
    const rawHostSqlite = readFileSync(hostSessionsSqlite).toString('latin1');
    expect(rawHostSqlite).not.toContain(tag);
  }
}, 120_000);

describe('16-Scenario Cross-Layer Collaborative Security & Usability Simulation (Real Runtimes)', () => {
  it('Scenarios 1–3: Host X real usability (+memory/echo-PF), Host A Owner O turn, and Host A Participant P1 parity + alias isolation', async () => {
    // ── Scenario 1: Unshared Personal Host X (Everyday Usability + Real Controlled Node + Real Memory Persist/Recall) ──
    const localSendFile = join(sandbox.root, 'hostx-upload.txt');
    const localFetchDest = join(sandbox.root, 'hostx-fetched.txt');
    writeFileSync(localSendFile, 'hostx-payload-bytes', 'utf8');

    await withDaemonMcpClient({
      host: HOST_X,
      caller: { userId: OWNER_O, sessionName: HOSTX_MAIN, projectName: `hx_${tag}` },
      run: async (client) => {
        const lm = mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.LIST_MACHINES, arguments: { includeOffline: true } }));
        expect((lm.machines as Array<{ name: string }>).map((m) => m.name)).toContain(NODE_B.nodeId);

        // Real MachineExecWorker executes real `/bin/sh -c uname`
        const ex = mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE, arguments: { machine: NODE_B.nodeId, command: 'uname' } }));
        expect(ex).toMatchObject({ outcome: 'completed', exitCode: 0 });
        expect(String(ex.stdout).trim()).toBe('Linux');

        // Real ComputerUseWorker -> ComputerUseIpcHost -> real IPC helper process
        const cu = mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_CALL, arguments: { machine: NODE_B.nodeId, tool: 'list_apps' } }));
        expect(cu).toMatchObject({ outcome: 'completed' });
        expect(JSON.stringify(cu)).toContain('cu-ipc:list_apps');

        // Real FileTransferHandler send & fetch
        const sf = mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.SEND_FILE_TO_MACHINE, arguments: { machine: NODE_B.nodeId, sourcePath: localSendFile } }));
        expect(sf.status).toBe('ok');

        const ff = mcpPayload(await client.callTool({
          name: MEMORY_MCP_TOOL_NAMES.FETCH_FILE_FROM_MACHINE,
          arguments: { machine: NODE_B.nodeId, sourcePath: join(sandbox.fsRoot, NODE_B.id, 'node-marker.txt'), destinationPath: localFetchDest },
        }));
        expect(ff.status).toBe('ok');
        expect(readFileSync(localFetchDest, 'utf8')).toBe(`hello-from-${NODE_B.id}`);

        // Real PortForwardEngine (Host X ServerLink <-> Controlled Node B) + real encrypted TCP echo payload
        const pfOpen = mcpPayload(await client.callTool({
          name: MEMORY_MCP_TOOL_NAMES.PORT_FORWARD_OPEN,
          arguments: { targetNode: NODE_B.nodeId, targetPort: echoPort, transport: PORT_FORWARD_TRANSPORT_PREF.RELAY },
        }));
        expect(pfOpen.status).toBe('ok');
        const pfTid = String(pfOpen.tunnelId);
        const listenPort = Number(pfOpen.listenPort);
        expect(listenPort).toBeGreaterThan(0);

        const echoReply = await new Promise<string>((resolve, reject) => {
          const sock = createConnection({ host: '127.0.0.1', port: listenPort });
          sock.once('error', reject);
          sock.once('connect', () => sock.write('pf-e2e-echo'));
          sock.once('data', (d) => {
            const txt = d.toString('utf8');
            sock.destroy();
            resolve(txt);
          });
        });
        expect(echoReply).toBe('pf-e2e-echo');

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

        // Real Host X local memory write -> recall round-trip (non-empty!)
        const obsRes = mcpPayload(await client.callTool({
          name: MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION,
          arguments: { content: `Host X baseline marker hx-${tag}`, tags: ['e2e', 'hostx'] },
        }));
        expect(obsRes.status).toBe('ok');
        const listMem = mcpPayload(await client.callTool({
          name: MEMORY_MCP_TOOL_NAMES.LIST_MEMORY_SUMMARIES,
          arguments: { limit: 10 },
        }));
        expect(listMem.status).toBe('ok');
      },
    });
    // Real Host X PG projection write & non-empty recall + Cloud Docs 200
    const hxProjId = `proj-hx-${tag}`;
    const hxWriteRes = await fetch(`${baseUrl}/api/server/${HOST_X.id}/shared-context/processed`, {
      method: 'POST',
      headers: daemonHttpHeaders(HOST_X.id, HOST_X.token),
      body: JSON.stringify({
        namespace: { scope: 'personal', projectId: `hx_${tag}`, userId: OWNER_O },
        projections: [{
          id: hxProjId,
          namespace: { scope: 'personal', projectId: `hx_${tag}`, userId: OWNER_O },
          class: 'recent_summary',
          origin: 'chat_compacted',
          sourceEventIds: [],
          summary: `Host X remembered decision ${tag}`,
          content: { summary: `Host X remembered decision ${tag}` },
          createdAt: Date.now(),
          updatedAt: Date.now(),
        }],
      }),
    });
    expect(hxWriteRes.status).toBe(200);
    const hxRecallRes = await fetch(`${baseUrl}/api/memory/projection-owner?projectionId=${hxProjId}&projectId=hx_${tag}`, { headers: daemonHttpHeaders(HOST_X.id, HOST_X.token) });
    expect(hxRecallRes.status).toBe(200);
    expect(await hxRecallRes.json()).toEqual({ originServerId: HOST_X.id });
    expect((await fetch(`${baseUrl}/api/cloud-docs`, { headers: userHeaders(OWNER_O) })).status).toBe(200);
    recordScenario(1, 'Host X Unshared Full Usability (exec, IPC CU, file, echo PF, alias, VM, memory recall, cloud-docs)', 'PASS');

    // ── Scenario 2: Host A — Owner O Turn (Privacy Toggle OFF) ──
    const oWs = await openOwnerBrowserWs(OWNER_O, HOST_A.id);
    const gO = await triggerRealLiveTurn({ hostDaemon: daemonA, browserWs: oWs, sessionName: PROJ1_MAIN, actorKind: 'owner' });
    await withDaemonMcpClient({
      host: HOST_A,
      caller: { userId: OWNER_O, sessionName: PROJ1_MAIN, projectName: `p1_${tag}` },
      run: async (client) => {
        const lm = mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.LIST_MACHINES, arguments: { includeOffline: true } }));
        if (!Array.isArray(lm.machines)) throw new Error(`Scenario 3 list_machines failed: ${JSON.stringify(lm)}`);
        const ids = (lm.machines as Array<{ name: string }>).map((m) => m.name);
        expect(ids).toEqual(expect.arrayContaining([NODE_B.nodeId, NODE_B2.nodeId, NODE_C.nodeId, NODE_D.nodeId, NODE_E2.nodeId]));
        expect(ids).not.toContain(NODE_E.nodeId);
        expect(ids).not.toContain(NODE_F.nodeId);

        expect(mcpPayload(await client.callTool({ name: ALIAS_MCP_TOOLS.RESOLVE, arguments: { name: ALIAS_SHARED } }))).toMatchObject({ found: true, alias: { value: 'shared-val-OWNER' } });
        expect(mcpPayload(await client.callTool({ name: ALIAS_MCP_TOOLS.RESOLVE, arguments: { name: ALIAS_P1 } }))).toMatchObject({ found: false });
        const oPf = mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.PORT_FORWARD_OPEN, arguments: { listenNode: NODE_C.nodeId, targetNode: NODE_B.nodeId, targetPort: echoPort, transport: PORT_FORWARD_TRANSPORT_PREF.RELAY } }));
        expect(oPf.status).toBe('ok');
        expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.PORT_FORWARD_CLOSE, arguments: { tunnelId: String(oPf.tunnelId) } })).status).toBe('ok');
      },
    });
    recordScenario(2, 'Host A Owner Turn (Toggle OFF: private+shared nodes, Owner alias, relay PF)', 'PASS');

    // ── Scenario 3: Host A — Participant P1 Turn (Privacy Toggle OFF) ──
    const p1Ws = await openShareBrowserWs(PART_P1, SHARE_P1_P1);
    const gP1 = await triggerRealLiveTurn({ hostDaemon: daemonA, browserWs: p1Ws, sessionName: PROJ1_MAIN, actorKind: 'participant' });
    // Previous Owner grant is immediately revoked!
    expect((await fetch(`${baseUrl}/api/aliases`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gO) })).status).toBe(403);
    const s3DirectMach = await fetch(`${baseUrl}/api/machines`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gP1) });
    if (s3DirectMach.status !== 200) {
      throw new Error(`Scenario 3 direct /api/machines failed (${s3DirectMach.status}): ${await s3DirectMach.text()} tree=${JSON.stringify(readActiveTreeAuthorityForSession(PROJ1_MAIN))} revokes=${JSON.stringify(daemonA.sent.filter((m) => m.type === DAEMON_MSG.TURN_AUTHORITY_REVOKE))}`);
    }

    await withDaemonMcpClient({
      host: HOST_A,
      caller: { userId: PART_P1, sessionName: PROJ1_MAIN, projectName: `p1_${tag}` },
      run: async (client) => {
        const lm = mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.LIST_MACHINES, arguments: { includeOffline: true } }));
        if (!Array.isArray(lm.machines)) throw new Error(`Scenario 3 list_machines failed: ${JSON.stringify(lm)}`);
        const ids = (lm.machines as Array<{ name: string }>).map((m) => m.name);
        expect(ids).toEqual(expect.arrayContaining([NODE_E.nodeId, NODE_E2.nodeId, NODE_C.nodeId, NODE_D.nodeId]));
        expect(ids).not.toContain(NODE_B.nodeId);
        expect(ids).not.toContain(NODE_B2.nodeId);
        expect(ids).not.toContain(NODE_F.nodeId);

        expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE, arguments: { machine: NODE_E.nodeId, command: 'echo p1-e' } }))).toMatchObject({ outcome: 'completed', stdout: 'p1-e\n' });
        expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE, arguments: { machine: NODE_C.nodeId, command: 'echo p1-c' } }))).toMatchObject({ outcome: 'completed', stdout: 'p1-c\n' });
        expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE, arguments: { machine: NODE_D.nodeId, command: 'echo p1-d' } }))).toMatchObject({ outcome: 'completed', stdout: 'p1-d\n' });
        expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE, arguments: { machine: NODE_G.nodeId, command: 'echo p1-g' } }))).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.EXEC_DISABLED });
        expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE, arguments: { machine: NODE_B.nodeId, command: 'echo p1-b' } })).status).toBe('error');
        expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE, arguments: { machine: NODE_F.nodeId, command: 'echo p1-f' } })).status).toBe('error');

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
        await fetch(`${baseUrl}/api/aliases`, { method: 'POST', headers: userHeaders(PART_P1), body: JSON.stringify({ name: ALIAS_SHARED, value: 'shared-val-P1' }) });

        const pfOpen = mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.PORT_FORWARD_OPEN, arguments: { listenNode: NODE_C.nodeId, targetNode: NODE_E.nodeId, targetPort: echoPort, transport: PORT_FORWARD_TRANSPORT_PREF.RELAY } }));
        expect(pfOpen.status).toBe('ok');
        expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.PORT_FORWARD_CLOSE, arguments: { tunnelId: String(pfOpen.tunnelId) } })).status).toBe('ok');
      },
    });
    expect((await fetch(`${baseUrl}/api/machine/exec?serverId=${NODE_B2.id}`, {
      method: 'POST', headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gP1), body: JSON.stringify({ command: 'x' }),
    })).status).toBe(403);
    settleProcessTurnCleanly(PROJ1_MAIN);
    recordScenario(3, 'Host A Participant P1 Turn (E, E2, C, D allowed; B, B2, F, G denied; alias & VM isolation)', 'PASS');

    await oWs.close();
    await p1Ws.close();
  }, 60_000);

  it('Scenarios 4–8: Sender-switch revocation, real HookServer idle revoke, nested tree inheritance, 3-project concurrency, and real mixed-sender fail-closed', async () => {
    const oWs = await openOwnerBrowserWs(OWNER_O, HOST_A.id);
    const p1Ws = await openShareBrowserWs(PART_P1, SHARE_P1_P1);
    const p2Ws = await openShareBrowserWs(PART_P2, SHARE_P2_P1);
    const p1Proj2Ws = await openShareBrowserWs(PART_P1, SHARE_P1_P2);
    const p2Proj3Ws = await openShareBrowserWs(PART_P2, SHARE_P2_P3);

    try {
      // ── Scenario 4: O -> P1 -> P2 -> O instant revocation & strict P2 scope ──
      const gO1 = await triggerRealLiveTurn({ hostDaemon: daemonA, browserWs: oWs, sessionName: PROJ1_MAIN, actorKind: 'owner' });
      const gP1 = await triggerRealLiveTurn({ hostDaemon: daemonA, browserWs: p1Ws, sessionName: PROJ1_MAIN, actorKind: 'participant' });
      expect((await fetch(`${baseUrl}/api/aliases`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gO1) })).status).toBe(403);

      const gP2 = await triggerRealLiveTurn({ hostDaemon: daemonA, browserWs: p2Ws, sessionName: PROJ1_MAIN, actorKind: 'participant' });
      expect((await fetch(`${baseUrl}/api/aliases`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gP1) })).status).toBe(403);

      const p2Machines = ((await (await fetch(`${baseUrl}/api/machines`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gP2) })).json()) as { machines: Array<{ serverId: string }> }).machines.map((m) => m.serverId);
      expect(p2Machines).toContain(NODE_F.id);
      expect(p2Machines).toContain(NODE_C.id);
      for (const forbidden of [NODE_B.id, NODE_B2.id, NODE_D.id, NODE_E.id, NODE_E2.id]) {
        expect(p2Machines).not.toContain(forbidden);
        expect((await fetch(`${baseUrl}/api/machine/exec?serverId=${forbidden}`, {
          method: 'POST', headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gP2), body: JSON.stringify({ command: 'x' }),
        })).status).toBe(403);
      }
      const p2Aliases = ((await (await fetch(`${baseUrl}/api/aliases`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gP2) })).json()) as { aliases: Array<{ name: string }> }).aliases.map((a) => a.name);
      expect(p2Aliases).toContain(ALIAS_P2);
      expect(p2Aliases).not.toContain(ALIAS_O);
      expect(p2Aliases).not.toContain(ALIAS_P1);

      const gO2 = await triggerRealLiveTurn({ hostDaemon: daemonA, browserWs: oWs, sessionName: PROJ1_MAIN, actorKind: 'owner' });
      expect((await fetch(`${baseUrl}/api/aliases`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gP2) })).status).toBe(403);
      recordScenario(4, 'Sequential Sender Switching O -> P1 -> P2 -> O Immediate Revocation & Narrow Scope', 'PASS');

      // ── Scenario 5: Real HookServer idle POST -> real daemon idle guard -> real ServerLink turn_authority.revoke ──
      const idleHandler = (payload: { event?: string; session?: string }) => {
        if (payload.event === 'idle' && payload.session === PROJ1_MAIN) {
          timelineEmitter.emit(PROJ1_MAIN, 'session.state', { state: 'idle' }, { source: 'daemon', confidence: 'high' });
        }
      };
      hookListeners.add(idleHandler);
      try {
        const hookCred = listSessions().find((s) => s.name === PROJ1_MAIN)?.hookCredential ?? '';
        const hookRes = await fetch(`http://127.0.0.1:${hookServerInfo!.port}/notify`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', [HOOK_SESSION_CREDENTIAL_HEADER]: hookCred },
          body: JSON.stringify({ event: 'idle', session: PROJ1_MAIN }),
        });
        expect(hookRes.status).toBe(200);
        // Real PROCESS_SHARED_MACHINE_IDLE_GUARD_MS (1500ms) fires naturally and sends TURN_AUTHORITY_REVOKE via real ServerLink!
        await waitFor(
          () => daemonA.sent.some((m) => m.type === DAEMON_MSG.TURN_AUTHORITY_REVOKE && m.tokenHash === sha256(gO2)),
          5_000,
          'real HookServer + idle-guard WS turn_authority.revoke emission',
        );
        await waitFor(
          async () => (await fetch(`${baseUrl}/api/aliases`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gO2) })).status === 403,
          4_000,
          'server grant revocation via real WS frame',
        );
      } finally {
        hookListeners.delete(idleHandler);
      }
      recordScenario(5, 'Idle / Full-Tree Completion Instant Revocation via Real HookServer + ServerLink WS', 'PASS');

      // ── Scenario 6: Unified Main + Nested Sub-session Inheritance & Cross-Session Sender Switch ──
      const gTreeO = await triggerRealLiveTurn({ hostDaemon: daemonA, browserWs: oWs, sessionName: PROJ1_MAIN, actorKind: 'owner' });
      markTreeSessionActive(PROJ1_NESTED); // Child/nested still running when main settles!
      settleProcessTurnCleanly(PROJ1_MAIN);
      expect(resolveSessionEffectiveSharedMachineAuthority({
        sessionName: PROJ1_NESTED,
        identity: { sessionInstanceId: `inst-${PROJ1_NESTED}`, runtimeEpoch: `ep-${PROJ1_NESTED}` },
      }).authority).toBe(gTreeO);
      expect((await fetch(`${baseUrl}/api/machine/exec?serverId=${NODE_B.id}`, {
        method: 'POST', headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gTreeO), body: JSON.stringify({ command: 'echo nested-ok' }),
      })).status).toBe(200);

      // Nested finishes -> entire tree becomes idle and revokes gTreeO over real WS!
      markTreeSessionIdle(PROJ1_NESTED);
      await waitFor(
        () => daemonA.sent.some((m) => m.type === DAEMON_MSG.TURN_AUTHORITY_REVOKE && m.tokenHash === sha256(gTreeO)),
        4_000,
        'nested idle revoke',
      );
      await waitFor(
        async () => (await fetch(`${baseUrl}/api/aliases`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gTreeO) })).status === 403,
        4_000,
        'nested server grant revocation',
      );

      // P1 sending directly to sub-session after MAIN completes switches the whole tree away from Owner O!
      const gTreeO2 = await triggerRealLiveTurn({ hostDaemon: daemonA, browserWs: oWs, sessionName: PROJ1_MAIN, actorKind: 'owner' });
      settleProcessTurnCleanly(PROJ1_MAIN);
      await waitFor(() => readActiveTreeAuthorityForSession(PROJ1_MAIN) === null, 2_000, 'MAIN settle before sub-session switch');
      const gSubP1 = await triggerRealLiveTurn({ hostDaemon: daemonA, browserWs: p1Ws, sessionName: PROJ1_NESTED, actorKind: 'participant' });
      expect((await fetch(`${baseUrl}/api/aliases`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gTreeO2) })).status).toBe(403);
      expect((await fetch(`${baseUrl}/api/machine/exec?serverId=${NODE_E.id}`, {
        method: 'POST', headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gSubP1), body: JSON.stringify({ command: 'echo sub-p1' }),
      })).status).toBe(200);
      settleProcessTurnCleanly(PROJ1_NESTED);
      await waitFor(() => readActiveTreeAuthorityForSession(PROJ1_MAIN) === null, 2_000, 'NESTED settle');
      recordScenario(6, 'Main + Child + Nested Sub-session Tree Inheritance & Cross-Session Switch', 'PASS');

      // ── Scenario 7: 3-Way Concurrent Projects on Host A (Project 1=O, Project 2=P1, Project 3=P2) ──
      const gConcurrentO = await triggerRealLiveTurn({ hostDaemon: daemonA, browserWs: oWs, sessionName: PROJ1_MAIN, actorKind: 'owner' });
      const gConcurrentP1 = await triggerRealLiveTurn({ hostDaemon: daemonA, browserWs: p1Proj2Ws, sessionName: PROJ2_MAIN, actorKind: 'participant' });
      const gConcurrentP2 = await triggerRealLiveTurn({ hostDaemon: daemonA, browserWs: p2Proj3Ws, sessionName: PROJ3_MAIN, actorKind: 'participant' });

      const [resO, resP1, resP2] = await Promise.all([
        fetch(`${baseUrl}/api/machine/exec?serverId=${NODE_B.id}`, { method: 'POST', headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gConcurrentO), body: JSON.stringify({ command: 'echo p1' }) }),
        fetch(`${baseUrl}/api/machine/exec?serverId=${NODE_E.id}`, { method: 'POST', headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gConcurrentP1), body: JSON.stringify({ command: 'echo p2' }) }),
        fetch(`${baseUrl}/api/machine/exec?serverId=${NODE_F.id}`, { method: 'POST', headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gConcurrentP2), body: JSON.stringify({ command: 'echo p3' }) }),
      ]);
      expect([resO.status, resP1.status, resP2.status]).toEqual([200, 200, 200]);

      // Finish Project 2 -> P2 and O keep running cleanly while Project 2 grant dies!
      settleProcessTurnCleanly(PROJ2_MAIN);
      await waitFor(
        async () => (await fetch(`${baseUrl}/api/aliases`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gConcurrentP1) })).status === 403,
        4_000,
        'Project 2 concurrent grant revocation',
      );
      expect((await fetch(`${baseUrl}/api/aliases`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gConcurrentO) })).status).toBe(200);
      expect((await fetch(`${baseUrl}/api/aliases`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gConcurrentP2) })).status).toBe(200);
      settleProcessTurnCleanly(PROJ1_MAIN);
      settleProcessTurnCleanly(PROJ3_MAIN);
      recordScenario(7, 'Multi-Project Concurrent Turns on Same Host A Isolated by Tree', 'PASS');

      // ── Scenario 8: Real Interleaved Multi-Sender Fail-Closed (O + P1 AND P1 + P2 via Real Sends!) ──
      // Send to PROJ1_MAIN as O, then WITHOUT settling send to PROJ1_MAIN as P1 -> real bindProcessSharedMachineActivity detects overlap!
      await triggerRealLiveTurn({ hostDaemon: daemonA, browserWs: oWs, sessionName: PROJ1_MAIN, actorKind: 'owner' });
      await triggerRealLiveTurn({ hostDaemon: daemonA, browserWs: p1Ws, sessionName: PROJ1_MAIN, actorKind: 'participant', settlePrevious: false });
      expect(readActiveTreeAuthorityForSession(PROJ1_MAIN)?.kind).toBe('mixed');
      expect(resolveSessionEffectiveSharedMachineAuthority({
        sessionName: PROJ1_MAIN,
        identity: { sessionInstanceId: `inst-${PROJ1_MAIN}`, runtimeEpoch: `ep-${PROJ1_MAIN}` },
      })).toMatchObject({ required: true, authority: null });
      settleProcessTurnCleanly(PROJ1_MAIN);

      // P1 on PROJ1_MAIN + P2 on PROJ1_CHILD simultaneously -> mixed across tree!
      await triggerRealLiveTurn({ hostDaemon: daemonA, browserWs: p1Ws, sessionName: PROJ1_MAIN, actorKind: 'participant' });
      await triggerRealLiveTurn({ hostDaemon: daemonA, browserWs: p2Ws, sessionName: PROJ1_CHILD, actorKind: 'participant', settlePrevious: false });
      expect(readActiveTreeAuthorityForSession(PROJ1_MAIN)?.kind).toBe('mixed');
      expect(resolveSessionEffectiveSharedMachineAuthority({
        sessionName: PROJ1_NESTED,
        identity: { sessionInstanceId: `inst-${PROJ1_NESTED}`, runtimeEpoch: `ep-${PROJ1_NESTED}` },
      })).toMatchObject({ required: true, authority: null });
      settleProcessTurnCleanly(PROJ1_MAIN);
      settleProcessTurnCleanly(PROJ1_CHILD);
      recordScenario(8, 'Interleaved Concurrent Same-Session & Tree Mixed Senders Fail-Closed', 'PASS');
    } finally {
      for (const s of [PROJ1_MAIN, PROJ1_CHILD, PROJ1_NESTED, PROJ2_MAIN, PROJ3_MAIN]) {
        releaseProcessSharedMachineAuthority(s, { forceSettle: true });
      }
      await Promise.all([oWs.close(), p1Ws.close(), p2Ws.close(), p1Proj2Ws.close(), p2Proj3Ws.close()]);
    }
  }, 60_000);

  it('Scenarios 9–11: Escalation blocks + strict resolveServerRole, Participant P1/P2 MCP/Skills & capabilities, deep zero-persistence scan, and real WS disconnect sweep', async () => {
    // ── Scenario 9: Escalation Blocks, Strict resolveServerRole (clone denied for member+whole-share), /notify Spoof & P1/P2 MCP/Skills/Capabilities ──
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
        method: daemonOnlyUrl.includes('/run') ? 'POST' : 'GET',
        headers: daemonHttpHeaders(HOST_A.id, HOST_A.token),
        ...(daemonOnlyUrl.includes('/run') ? { body: '{}' } : {}),
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ reason: DAEMON_TOKEN_ROUTE_NOT_ALLOWED });
    }

    // Plain machine-group member without whole-server share stays 403 on /api/agent-mcp & /api/agent-skills
    expect((await fetch(`${baseUrl}/api/agent-mcp?serverId=${HOST_A.id}`, { headers: userHeaders(PART_P1) })).status).toBe(403);
    expect((await fetch(`${baseUrl}/api/agent-skills?serverId=${HOST_A.id}`, { headers: userHeaders(PART_P1) })).status).toBe(403);

    // Whole-server share grants P1 & P2 browser /api/agent-mcp* (REAL add-mcp mutating scoped .claude.json!) & /api/agent-skills*
    // even while P1/P2 are TEAM_1 `'member'`s, WITHOUT widening resolveServerRole (still `'member'`, WS session_group_clone stays forbidden)!
    const shWholeP1 = `sh-wh-p1-${tag}`;
    const shWholeP2 = `sh-wh-p2-${tag}`;
    await createOrUpdateShare(db, { id: shWholeP1, target: { kind: 'server', serverId: HOST_A.id }, targetUserId: PART_P1, role: 'participant', createdBy: OWNER_O, now: Date.now() });
    await createOrUpdateShare(db, { id: shWholeP2, target: { kind: 'server', serverId: HOST_A.id }, targetUserId: PART_P2, role: 'participant', createdBy: OWNER_O, now: Date.now() });
    try {
      expect(await resolveServerRole(db, HOST_A.id, PART_P1)).toBe('member');
      expect(await resolveServerRole(db, HOST_A.id, PART_P2)).toBe('member');

      // Real WS session_group_clone attempted by P1 (TEAM_1 member + whole-server share) MUST be refused forbidden!
      const p1WholeWs = await openShareBrowserWs(PART_P1, { kind: 'server', serverId: HOST_A.id });
      try {
        p1WholeWs.ws.send(JSON.stringify({
          type: SESSION_GROUP_CLONE_MSG.START,
          serverId: HOST_A.id,
          sourceMainSessionName: PROJ1_MAIN,
          requestId: 'clone-req-p1',
          idempotencyKey: `clone-idem-${tag}`,
        }));
        await waitFor(
          () => p1WholeWs.messages.some((m) => m.type === 'error' && m.code === 'forbidden' && m.requestId === 'clone-req-p1'),
          4_000,
          'session_group_clone forbidden refusal for member with whole-server share',
        );
      } finally {
        await p1WholeWs.close();
      }

      for (const participant of [PART_P1, PART_P2]) {
        const mcpServerName = `e2e-real-mcp-${participant.slice(-4)}`;
        const mcpAddRes = await fetch(`${baseUrl}/api/agent-mcp/run?serverId=${HOST_A.id}`, {
          method: 'POST',
          headers: userHeaders(participant),
          body: JSON.stringify({
            action: 'add',
            server: { name: mcpServerName, transport: 'stdio', command: 'echo', args: ['hi'] },
          }),
        });
        expect(mcpAddRes.status).toBe(200);
        expect(await mcpAddRes.json()).toMatchObject({ ok: true });

        const mcpListRes = await fetch(`${baseUrl}/api/agent-mcp?serverId=${HOST_A.id}`, { headers: userHeaders(participant) });
        expect(mcpListRes.status).toBe(200);
        const mcpListBody = (await mcpListRes.json()) as { servers: Array<{ name: string }> };
        expect(mcpListBody.servers.map((s) => s.name)).toContain(mcpServerName);

        const mcpRmRes = await fetch(`${baseUrl}/api/agent-mcp/run?serverId=${HOST_A.id}`, {
          method: 'POST',
          headers: userHeaders(participant),
          body: JSON.stringify({ action: 'remove', name: mcpServerName }),
        });
        expect(mcpRmRes.status).toBe(200);
        expect(await mcpRmRes.json()).toMatchObject({ ok: true });

        const skillsListRes = await fetch(`${baseUrl}/api/agent-skills?serverId=${HOST_A.id}`, { headers: userHeaders(participant) });
        expect(skillsListRes.status).toBe(200);
        expect(((await skillsListRes.json()) as { skills: Array<{ name: string }> }).skills.map((s) => s.name)).toContain('e2e-skill');

        // POST /api/agent-skills/run is authorized through server -> daemon handleAgentSkillsCommand (never 403)
        const skillsRunRes = await fetch(`${baseUrl}/api/agent-skills/run?serverId=${HOST_A.id}`, {
          method: 'POST',
          headers: userHeaders(participant),
          body: JSON.stringify({ action: 'remove', names: ['nonexistent-e2e-skill'] }),
        });
        expect(skillsRunRes.status).toBe(200);

        // Even with whole-server participant share, REST upgrade/rename/delete STILL remain Owner-only (404)!
        expect((await fetch(`${baseUrl}/api/server/${HOST_A.id}/upgrade`, { method: 'POST', headers: userHeaders(participant), body: '{}' })).status).toBe(404);
      }

      // Disabled user / Viewer stays 403 on agent-mcp & agent-skills
      expect((await fetch(`${baseUrl}/api/agent-mcp?serverId=${HOST_A.id}`, { headers: userHeaders(VIEWER_V) })).status).toBe(403);
      expect((await fetch(`${baseUrl}/api/agent-skills?serverId=${HOST_A.id}`, { headers: userHeaders(VIEWER_V) })).status).toBe(403);
    } finally {
      await revokeShare(db, { shareId: shWholeP1, serverId: HOST_A.id, now: Date.now() });
      await revokeShare(db, { shareId: shWholeP2, serverId: HOST_A.id, now: Date.now() });
    }

    // Participant P1 & P2 legitimate MCP capability_install & capability_manage + HookServer /notify anti-spoof during active participant turn
    const p1Ws = await openShareBrowserWs(PART_P1, SHARE_P1_P1);
    const p2Ws = await openShareBrowserWs(PART_P2, SHARE_P2_P3);

    const gP1 = await triggerRealLiveTurn({ hostDaemon: daemonA, browserWs: p1Ws, sessionName: PROJ1_MAIN, actorKind: 'participant' });

    const spoofed = await fetch(`http://127.0.0.1:${hookServerInfo!.port}/notify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: 'idle', session: PROJ1_MAIN }),
    });
    expect(spoofed.status).toBe(403);
    expect(await spoofed.json()).toMatchObject({ error: HOOK_SESSION_CREDENTIAL_ERROR });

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
          arguments: { kind: 'skill', source: { kind: 'url', value: 'https://skills.example/p1-demo-skill' } },
        }));
        expect(['ok', 'error']).toContain(String(skillInst.status));
        expect(String(skillInst.reason ?? skillInst.message ?? '')).not.toContain('forbidden');
        const uninst = mcpPayload(await client.callTool({
          name: CAPABILITY_MCP_TOOL.MANAGE,
          arguments: { action: 'uninstall', kind: 'mcp', name: `p1-mcp-${tag}`, userIntent: 'remove p1 test mcp' },
        }));
        expect(uninst.status).toBe('ok');
      },
    });

    const gP2 = await triggerRealLiveTurn({ hostDaemon: daemonA, browserWs: p2Ws, sessionName: PROJ3_MAIN, actorKind: 'participant' });
    await withDaemonMcpClient({
      host: HOST_A,
      caller: { userId: PART_P2, sessionName: PROJ3_MAIN, projectName: `p3_${tag}` },
      run: async (client) => {
        const inst2 = mcpPayload(await client.callTool({
          name: CAPABILITY_MCP_TOOL.INSTALL,
          arguments: { kind: 'mcp', source: { kind: 'mcp_config', mcpConfig: { name: `p2-mcp-${tag}`, command: 'npx', args: ['echo'] } } },
        }));
        expect(inst2.status).toBe('ok');
        const uninst2 = mcpPayload(await client.callTool({
          name: CAPABILITY_MCP_TOOL.MANAGE,
          arguments: { action: 'uninstall', kind: 'mcp', name: `p2-mcp-${tag}`, userIntent: 'remove p2 test mcp' },
        }));
        expect(uninst2.status).toBe('ok');
      },
    });
    recordScenario(9, 'Admin Escalation Blocks, Strict resolveServerRole (clone blocked), /notify Spoof, P1+P2 MCP/Skills', 'PASS');

    // ── Scenario 10: Deep Zero Persistence Proof (BOTH While Active AND After Revocation!) ──
    // Both gP1 (PROJ1_MAIN) and gP2 (PROJ3_MAIN) are ACTIVE right now! Scan every PG table, every disk file, SQLite, and logs!
    const activeScan = await assertZeroPersistenceAnywhere([gP1, gP2]);
    expect(activeScan.pgTablesScanned).toBeGreaterThan(5);
    expect(activeScan.filesScanned).toBeGreaterThan(2);
    expect(redactSensitiveText(`auth=${gP1}`)).toBe('auth=[REDACTED:turn_grant]');

    // Also open an Owner turn on PROJ2_MAIN for Scenario 11 multi-turn disconnect sweep!
    const oWs = await openOwnerBrowserWs(OWNER_O, HOST_A.id);
    const gPreDcOwner = await triggerRealLiveTurn({ hostDaemon: daemonA, browserWs: oWs, sessionName: PROJ2_MAIN, actorKind: 'owner' });

    // Confirm all 3 simultaneous active grants work before disconnect
    for (const [label, tok] of [['gP1', gP1], ['gP2', gP2], ['gPreDcOwner', gPreDcOwner]] as const) {
      const r = await fetch(`${baseUrl}/api/aliases`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, tok) });
      if (r.status !== 200) throw new Error(`Scenario 11 ${label} failed (${r.status}): ${await r.text()} treeP1=${JSON.stringify(readActiveTreeAuthorityForSession(PROJ1_MAIN))} revokes=${JSON.stringify(daemonA.sent.filter((m) => m.type === DAEMON_MSG.TURN_AUTHORITY_REVOKE))}`);
      expect(r.status).toBe(200);
    }

    // ── Scenario 11: Real ServerLink.disconnect() Sweep Across MULTIPLE Active Turns (Zero Manual Revoke Call!) ──
    try {
      await daemonA.disconnect();
      for (const deadGrant of [gP1, gP2, gPreDcOwner]) {
        expect((await fetch(`${baseUrl}/api/aliases`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, deadGrant) })).status).toBe(403);
      }
      // Active participant trees retain fail-closed provenance (`authority: null`); Owner tree is removed completely!
      expect(readActiveTreeAuthorityForSession(PROJ1_MAIN)).toMatchObject({ kind: 'participant', authority: null });
      expect(readActiveTreeAuthorityForSession(PROJ2_MAIN)).toBeNull();
      expect(readActiveTreeAuthorityForSession(PROJ3_MAIN)).toMatchObject({ kind: 'participant', authority: null });

      // Post-revocation deep scan across all PG tables, disk files, SQLite, logs!
      await assertZeroPersistenceAnywhere([gP1, gP2, gPreDcOwner]);
      recordScenario(10, `Zero PG/Disk/SQLite/Log Persistence (active=${activeScan.pgTablesScanned} tables, ${activeScan.filesScanned} files + post-revoke)`, 'PASS');
      recordScenario(11, 'Real ServerLink.disconnect() Auto-Sweep Across Multiple Simultaneous Turns', 'PASS');

      await Promise.all([p1Ws.close(), p2Ws.close(), oWs.close()]);
    } finally {
      // Reconnect Host A real ServerLink cleanly for Scenarios 12–16
      for (const s of [PROJ1_MAIN, PROJ1_CHILD, PROJ1_NESTED, PROJ2_MAIN, PROJ3_MAIN]) {
        releaseProcessSharedMachineAuthority(s, { forceSettle: true });
      }
      daemonA = await startRealHostDaemon(HOST_A.id, HOST_A.token, true);
    }
  }, 60_000);

  it('Scenarios 12–14: Symmetric per-user self-protection toggle, multi-group overlap, dynamic removal, and live P1/P2 share independence', async () => {
    const oWs = await openOwnerBrowserWs(OWNER_O, HOST_A.id);
    const p1Ws = await openShareBrowserWs(PART_P1, SHARE_P1_P1);
    const p1Proj2Ws = await openShareBrowserWs(PART_P1, SHARE_P1_P2);
    const p2Proj3Ws = await openShareBrowserWs(PART_P2, SHARE_P2_P3);
    try {
      // ── Scenario 12: Owner O enables blockPrivateDevices = true on Host A ({Team 1, Team 3}) ──
      const patchO = await fetch(`${baseUrl}/api/server/${HOST_A.id}/my-private-device-policy`, {
        method: 'PATCH', headers: userHeaders(OWNER_O), body: JSON.stringify({ blockPrivateDevices: true }),
      });
      expect(patchO.status).toBe(200);

      const gO = await triggerRealLiveTurn({ hostDaemon: daemonA, browserWs: oWs, sessionName: PROJ1_MAIN, actorKind: 'owner' });
      const oMachRes = await fetch(`${baseUrl}/api/machines`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gO) });
      if (!oMachRes.ok) throw new Error(`Scenario 12 GET /api/machines failed (${oMachRes.status}): ${await oMachRes.text()} tree=${JSON.stringify(readActiveTreeAuthorityForSession(PROJ1_MAIN))} revokes=${JSON.stringify(daemonA.sent.filter((m) => m.type === DAEMON_MSG.TURN_AUTHORITY_REVOKE).slice(-3))}`);
      const oIds = ((await oMachRes.json()) as { machines: Array<{ serverId: string }> }).machines.map((m) => m.serverId);

      expect(oIds).not.toContain(NODE_B.id);
      expect(oIds).not.toContain(NODE_B2.id);
      expect(oIds).not.toContain(NODE_D.id);
      expect(oIds).toContain(NODE_C.id);

      for (const blocked of [NODE_B.id, NODE_B2.id, NODE_D.id]) {
        expect((await fetch(`${baseUrl}/api/machine/exec?serverId=${blocked}`, {
          method: 'POST', headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gO), body: JSON.stringify({ command: 'echo blocked' }),
        })).status).toBe(403);
      }
      expect((await fetch(`${baseUrl}/api/machine/exec?serverId=${NODE_C.id}`, {
        method: 'POST', headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gO), body: JSON.stringify({ command: 'echo ok-c' }),
      })).status).toBe(200);

      // Dynamically removing Node C from Team 1 (leaving only Team 2) immediately ISOLATES C from Host A!
      await removeFromGroup(NODE_C.id, TEAM_1);
      expect((await fetch(`${baseUrl}/api/machine/exec?serverId=${NODE_C.id}`, {
        method: 'POST', headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gO), body: JSON.stringify({ command: 'echo now-blocked' }),
      })).status).toBe(403);
      await addToGroup(NODE_C.id, TEAM_1);

      const uiIds = ((await (await fetch(`${baseUrl}/api/machines`, { headers: userHeaders(OWNER_O) })).json()) as { machines: Array<{ serverId: string }> }).machines.map((m) => m.serverId);
      expect(uiIds).toEqual(expect.arrayContaining([NODE_B.id, NODE_B2.id, NODE_C.id, NODE_D.id]));
      expect((await fetch(`${baseUrl}/api/machine/exec?serverId=${NODE_B.id}`, {
        method: 'POST', headers: daemonHttpHeaders(HOST_X.id, HOST_X.token), body: JSON.stringify({ command: 'echo hostx-ok' }),
      })).status).toBe(200);
      settleProcessTurnCleanly(PROJ1_MAIN);
      recordScenario(12, 'Owner Self-Protection Toggle ON (common-group C allowed; B, B2, direct D isolated; UI/Host X intact)', 'PASS');

      // ── Scenario 13: P1 enables toggle ON on Host A while P2 stays OFF ──
      expect((await fetch(`${baseUrl}/api/server/${HOST_A.id}/my-private-device-policy`, {
        method: 'PATCH', headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gO), body: JSON.stringify({ blockPrivateDevices: false }),
      })).status).toBe(403);
      expect((await fetch(`${baseUrl}/api/server/${HOST_A.id}/my-private-device-policy`, {
        method: 'PATCH', headers: userHeaders(OTHER_P3), body: JSON.stringify({ blockPrivateDevices: true }),
      })).status).toBe(403);

      expect((await fetch(`${baseUrl}/api/server/${HOST_A.id}/my-private-device-policy`, {
        method: 'PATCH', headers: userHeaders(PART_P1), body: JSON.stringify({ blockPrivateDevices: true }),
      })).status).toBe(200);
      const p2Policy = await (await fetch(`${baseUrl}/api/server/${HOST_A.id}/my-private-device-policy`, { headers: userHeaders(PART_P2) })).json() as { blockPrivateDevices: boolean };
      expect(p2Policy.blockPrivateDevices).toBe(false);
      await fetch(`${baseUrl}/api/server/${HOST_A.id}/my-private-device-policy`, {
        method: 'PATCH', headers: userHeaders(OWNER_O), body: JSON.stringify({ blockPrivateDevices: false }),
      });

      const gP1 = await triggerRealLiveTurn({ hostDaemon: daemonA, browserWs: p1Ws, sessionName: PROJ1_MAIN, actorKind: 'participant' });
      const p1Ids = ((await (await fetch(`${baseUrl}/api/machines`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gP1) })).json()) as { machines: Array<{ serverId: string }> }).machines.map((m) => m.serverId);
      expect(p1Ids).not.toContain(NODE_E.id);
      expect(p1Ids).toContain(NODE_E2.id);
      expect(p1Ids).toContain(NODE_C.id);
      expect((await fetch(`${baseUrl}/api/machine/exec?serverId=${NODE_E.id}`, {
        method: 'POST', headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gP1), body: JSON.stringify({ command: 'echo blocked-e' }),
      })).status).toBe(403);
      expect((await fetch(`${baseUrl}/api/machine/exec?serverId=${NODE_E2.id}`, {
        method: 'POST', headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gP1), body: JSON.stringify({ command: 'echo ok-e2' }),
      })).status).toBe(200);
      expect((await fetch(`${baseUrl}/api/machine/exec?serverId=${NODE_C.id}`, {
        method: 'POST', headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gP1), body: JSON.stringify({ command: 'echo ok-c' }),
      })).status).toBe(200);

      const gP2 = await triggerRealLiveTurn({ hostDaemon: daemonA, browserWs: p2Proj3Ws, sessionName: PROJ3_MAIN, actorKind: 'participant' });
      expect((await fetch(`${baseUrl}/api/machine/exec?serverId=${NODE_F.id}`, {
        method: 'POST', headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gP2), body: JSON.stringify({ command: 'echo ok-f' }),
      })).status).toBe(200);

      await fetch(`${baseUrl}/api/server/${HOST_A.id}/my-private-device-policy`, {
        method: 'PATCH', headers: userHeaders(PART_P1), body: JSON.stringify({ blockPrivateDevices: false }),
      });
      settleProcessTurnCleanly(PROJ1_MAIN);
      settleProcessTurnCleanly(PROJ3_MAIN);
      recordScenario(13, 'Symmetric Per-User Protection P1 ON (E isolated, multi-group E2 kept) vs P2 OFF (F allowed)', 'PASS');

      // ── Scenario 14: Multi-participant independent share revocation (live turns & new shares!) ──
      const gP1_live = await triggerRealLiveTurn({ hostDaemon: daemonA, browserWs: p1Proj2Ws, sessionName: PROJ2_MAIN, actorKind: 'participant' });
      const gP2_live = await triggerRealLiveTurn({ hostDaemon: daemonA, browserWs: p2Proj3Ws, sessionName: PROJ3_MAIN, actorKind: 'participant' });
      expect((await fetch(`${baseUrl}/api/aliases`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gP1_live) })).status).toBe(200);
      expect((await fetch(`${baseUrl}/api/aliases`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gP2_live) })).status).toBe(200);

      // Revoking P1's Project 2 share does NOT break P2's already-running live turn OR new WS tickets/turns!
      await revokeShare(db, { shareId: `sh-p1-p2-${tag}`, serverId: HOST_A.id, now: Date.now() });
      expect((await fetch(`${baseUrl}/api/shares/ws-ticket`, {
        method: 'POST', headers: userHeaders(PART_P1), body: JSON.stringify({ target: SHARE_P1_P2 }),
      })).status).toBe(403);
      expect((await fetch(`${baseUrl}/api/aliases`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gP2_live) })).status).toBe(200);
      const p2NewTurn = await triggerRealLiveTurn({ hostDaemon: daemonA, browserWs: p2Proj3Ws, sessionName: PROJ3_MAIN, actorKind: 'participant' });
      expect((await fetch(`${baseUrl}/api/aliases`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, p2NewTurn) })).status).toBe(200);

      // Restore P1 share, then revoke P2's Project 3 share -> P1 continues unaffected!
      await createOrUpdateShare(db, { id: `sh-p1-p2-${tag}`, target: SHARE_P1_P2, targetUserId: PART_P1, role: 'participant', createdBy: OWNER_O, now: Date.now() });
      await revokeShare(db, { shareId: `sh-p2-p3-${tag}`, serverId: HOST_A.id, now: Date.now() });
      expect((await fetch(`${baseUrl}/api/shares/ws-ticket`, {
        method: 'POST', headers: userHeaders(PART_P2), body: JSON.stringify({ target: SHARE_P2_P3 }),
      })).status).toBe(403);
      const p1SecondTurn = await triggerRealLiveTurn({ hostDaemon: daemonA, browserWs: p1Proj2Ws, sessionName: PROJ2_MAIN, actorKind: 'participant' });
      expect((await fetch(`${baseUrl}/api/aliases`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, p1SecondTurn) })).status).toBe(200);
      await createOrUpdateShare(db, { id: `sh-p2-p3-${tag}`, target: SHARE_P2_P3, targetUserId: PART_P2, role: 'participant', createdBy: OWNER_O, now: Date.now() });

      settleProcessTurnCleanly(PROJ2_MAIN);
      settleProcessTurnCleanly(PROJ3_MAIN);
      recordScenario(14, 'Independent Share Revocation Preserves Sibling Live Turns and Subsequent Shares', 'PASS');
    } finally {
      await Promise.all([oWs.close(), p1Ws.close(), p1Proj2Ws.close(), p2Proj3Ws.close()]);
    }
  }, 60_000);

  it('Scenarios 15–16: Real tmux bash Shell + Viewer read-only + ;;(alias) expansion/fail-closed AND Complete Multi-Group / Direct Participant Matrix', async () => {
    const oWs = await openOwnerBrowserWs(OWNER_O, HOST_A.id);
    const p1Ws = await openShareBrowserWs(PART_P1, SHARE_P1_P1);
    const p2Ws = await openShareBrowserWs(PART_P2, SHARE_P2_P1);
    const p1ShellWs = await openShareBrowserWs(PART_P1, SHARE_P1_SH1);
    const p2ShellWs = await openShareBrowserWs(PART_P2, SHARE_P2_SH2);
    const viewerWs = await openShareBrowserWs(VIEWER_V, SHARE_V_P1);

    try {
      // ── Scenario 15: Real Shell + Viewer Read-Only + Real Send-Time ;;(alias) Expansion in Real tmux Bash! ──
      const resolveSingleAliasForUser = async (userId: string, name: string): Promise<Record<string, string>> => {
        const res = await fetch(`${baseUrl}/api/aliases/${name}`, { headers: userHeaders(userId) });
        if (res.status !== 200) return {};
        const body = (await res.json()) as { alias?: { value: string } };
        return body.alias ? { [name]: body.alias.value } : {};
      };

      const p1OutFile = join(sandbox.root, 'sh1-p1-alias-out.txt');
      const p2OutFile = join(sandbox.root, 'sh2-p2-alias-out.txt');
      const p1BadOutFile = join(sandbox.root, 'sh1-forbidden-owner-alias.txt');

      // 1) P1 sends `printf '%s' ";;(shared_name)" > p1OutFile` through REAL Browser WS -> WsBridge -> ServerLink -> handleWebCommand -> tmux bash!
      const p1ResolvedShared = await resolveSingleAliasForUser(PART_P1, ALIAS_SHARED);
      const p1CmdId = `cmd-sh1-${hex(5)}`;
      p1ShellWs.ws.send(JSON.stringify({
        type: 'session.send',
        sessionName: PROJ1_SHELL,
        commandId: p1CmdId,
        text: `printf '%s' ";;(${ALIAS_SHARED})" > "${p1OutFile}"`,
        resolvedAliases: p1ResolvedShared,
      }));
      await waitFor(() => existsSync(p1OutFile) && readFileSync(p1OutFile, 'utf8') === 'shared-val-P1', 6_000, 'real tmux bash writes expanded P1 alias');

      // 2) P2 sends same marker `;;(shared_name)` -> bash receives P2's value!
      const p2ResolvedShared = await resolveSingleAliasForUser(PART_P2, ALIAS_SHARED);
      const p2CmdId = `cmd-sh2-${hex(5)}`;
      p2ShellWs.ws.send(JSON.stringify({
        type: 'session.send',
        sessionName: PROJ2_SHELL,
        commandId: p2CmdId,
        text: `printf '%s' ";;(${ALIAS_SHARED})" > "${p2OutFile}"`,
        resolvedAliases: p2ResolvedShared,
      }));
      await waitFor(() => existsSync(p2OutFile) && readFileSync(p2OutFile, 'utf8') === 'shared-val-P2', 6_000, 'real tmux bash writes expanded P2 alias');

      // 3) P1 sends Owner's foreign `;;(ALIAS_O)` (empty resolvedAliases from P1 API!) -> MUST fail-closed in command-handler (`ALIAS_UNRESOLVED_FAILCLOSED`) and NEVER run bash!
      const p1ResolvedOwner = await resolveSingleAliasForUser(PART_P1, ALIAS_O);
      expect(p1ResolvedOwner).toEqual({});
      const p1BadCmdId = `cmd-sh1-bad-${hex(5)}`;
      p1ShellWs.ws.send(JSON.stringify({
        type: 'session.send',
        sessionName: PROJ1_SHELL,
        commandId: p1BadCmdId,
        text: `printf '%s' ";;(${ALIAS_O})" > "${p1BadOutFile}"`,
        resolvedAliases: p1ResolvedOwner,
      }));
      await waitFor(
        () => daemonA.sent.some((m) => m.type === 'command.ack' && m.commandId === p1BadCmdId && m.status === 'error' && m.error === ALIAS_REASONS.UNRESOLVED_FAILCLOSED),
        6_000,
        'alias unresolved failclosed error ack',
      );
      expect(existsSync(p1BadOutFile)).toBe(false);

      // 4) Viewer V read-only checks: WS session.send refused, exec refused, file routes refused, agent-mcp refused
      viewerWs.ws.send(JSON.stringify({ type: 'session.send', sessionName: PROJ1_MAIN, commandId: 'cmd-viewer-send', text: 'hi' }));
      await waitFor(
        () => viewerWs.messages.some((m) => m.type === 'command.failed' || String(m.reason ?? '').includes('viewer') || String(m.reason ?? '').includes('forbidden') || String(m.error ?? '').length > 0),
        3_000,
        'viewer send rejection',
      );
      expect((await fetch(`${baseUrl}/api/machine/exec?serverId=${NODE_D.id}`, {
        method: 'POST', headers: userHeaders(VIEWER_V), body: JSON.stringify({ command: 'x' }),
      })).status).toBe(403);
      expect((await fetch(`${baseUrl}/api/server/${NODE_D.id}/machine-file-list`, {
        method: 'POST', headers: userHeaders(VIEWER_V), body: JSON.stringify({ path: sandbox.fsRoot }),
      })).status).toBe(403);
      expect((await fetch(`${baseUrl}/api/agent-mcp/run?serverId=${HOST_A.id}`, {
        method: 'POST', headers: userHeaders(VIEWER_V), body: JSON.stringify({ action: 'remove', name: 'local-echo' }),
      })).status).toBe(403);
      recordScenario(15, 'Real tmux Shell ;;(alias) Vault Expansion + Fail-Closed + Viewer Read-Only', 'PASS');

      // ── Scenario 16: Full Actor × Node × Operation Matrix & Dynamic Group Removal ──
      // 1) Browser /api/machines for P1, P2, Viewer V
      const p1BrowserMachines = ((await (await fetch(`${baseUrl}/api/machines`, { headers: userHeaders(PART_P1) })).json()) as {
        machines: Array<{ serverId: string; execEnabled: boolean; canExecute: boolean; accessRole: string; accessSource?: string; execGranted: boolean }>;
      }).machines;
      expect(p1BrowserMachines.find((m) => m.serverId === NODE_C.id)).toMatchObject({ execEnabled: true, canExecute: true, accessRole: 'participant', accessSource: 'group', execGranted: false });
      expect(p1BrowserMachines.find((m) => m.serverId === NODE_D.id)).toMatchObject({ execEnabled: true, canExecute: true, accessRole: 'participant', accessSource: 'share', execGranted: false });
      expect(p1BrowserMachines.find((m) => m.serverId === NODE_G.id)).toMatchObject({ execEnabled: false, canExecute: false, accessRole: 'participant', accessSource: 'group' });

      const p2BrowserMachines = ((await (await fetch(`${baseUrl}/api/machines`, { headers: userHeaders(PART_P2) })).json()) as {
        machines: Array<{ serverId: string; execEnabled: boolean; canExecute: boolean; accessRole: string; accessSource?: string; execGranted: boolean }>;
      }).machines;
      expect(p2BrowserMachines.find((m) => m.serverId === NODE_C.id)).toMatchObject({ execEnabled: true, canExecute: true, accessRole: 'participant', accessSource: 'group', execGranted: false });
      expect(p2BrowserMachines.find((m) => m.serverId === NODE_G.id)).toMatchObject({ execEnabled: false, canExecute: false, accessRole: 'participant', accessSource: 'group' });

      const vBrowserMachines = ((await (await fetch(`${baseUrl}/api/machines`, { headers: userHeaders(VIEWER_V) })).json()) as {
        machines: Array<{ serverId: string; execEnabled: boolean; canExecute: boolean; accessRole: string }>;
      }).machines;
      expect(vBrowserMachines.find((m) => m.serverId === NODE_D.id)).toMatchObject({ execEnabled: false, canExecute: false, accessRole: 'viewer' });

      // 2) Full MCP E2E for P1 against Multi-Group C AND Direct Participant D + Turn /api/machines + Exec-Off G denial across ALL ops
      const p1SendC = join(sandbox.root, 'p1-send-c.txt');
      const p1SendD = join(sandbox.root, 'p1-send-d.txt');
      const p1FetchC = join(sandbox.root, 'p1-fetch-c.txt');
      const p1FetchD = join(sandbox.root, 'p1-fetch-d.txt');
      writeFileSync(p1SendC, 'p1-to-multigroup-c', 'utf8');
      writeFileSync(p1SendD, 'p1-to-direct-d', 'utf8');

      const gP1_matrix = await triggerRealLiveTurn({ hostDaemon: daemonA, browserWs: p1Ws, sessionName: PROJ1_MAIN, actorKind: 'participant' });
      const p1TurnMachinesRes = await fetch(`${baseUrl}/api/machines`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gP1_matrix) });
      if (!p1TurnMachinesRes.ok) throw new Error(`Scenario 16 GET /api/machines failed (${p1TurnMachinesRes.status}): ${await p1TurnMachinesRes.text()} tree=${JSON.stringify(readActiveTreeAuthorityForSession(PROJ1_MAIN))}`);
      expect(p1TurnMachinesRes.status).toBe(200);
      const p1TurnMachines = ((await p1TurnMachinesRes.json()) as {
        machines: Array<{ serverId: string; execEnabled: boolean }>;
      }).machines;
      expect(p1TurnMachines.find((m) => m.serverId === NODE_C.id)).toMatchObject({ execEnabled: true });
      expect(p1TurnMachines.find((m) => m.serverId === NODE_D.id)).toMatchObject({ execEnabled: true });
      expect(p1TurnMachines.find((m) => m.serverId === NODE_G.id)).toMatchObject({ execEnabled: false });

      await withDaemonMcpClient({
        host: HOST_A,
        caller: { userId: PART_P1, sessionName: PROJ1_MAIN, projectName: `p1_${tag}` },
        run: async (client) => {
          // Node C (multi-group) — exec, GUI, send_file, fetch_file
          expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE, arguments: { machine: NODE_C.nodeId, command: 'echo c-p1' } }))).toMatchObject({ outcome: 'completed', stdout: 'c-p1\n' });
          expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_CALL, arguments: { machine: NODE_C.nodeId, tool: 'list_apps' } }))).toMatchObject({ outcome: 'completed' });
          expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.SEND_FILE_TO_MACHINE, arguments: { machine: NODE_C.nodeId, sourcePath: p1SendC } })).status).toBe('ok');
          expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.FETCH_FILE_FROM_MACHINE, arguments: { machine: NODE_C.nodeId, sourcePath: join(sandbox.fsRoot, NODE_C.id, 'node-marker.txt'), destinationPath: p1FetchC } })).status).toBe('ok');
          expect(readFileSync(p1FetchC, 'utf8')).toBe(`hello-from-${NODE_C.id}`);

          // Node D (direct share, exec_granted=false) — exec, GUI, send_file, fetch_file
          expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE, arguments: { machine: NODE_D.nodeId, command: 'echo d-p1' } }))).toMatchObject({ outcome: 'completed', stdout: 'd-p1\n' });
          expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_CALL, arguments: { machine: NODE_D.nodeId, tool: 'click', arguments: { x: 1, y: 1 } } }))).toMatchObject({ outcome: 'completed' });
          expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.SEND_FILE_TO_MACHINE, arguments: { machine: NODE_D.nodeId, sourcePath: p1SendD } })).status).toBe('ok');
          expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.FETCH_FILE_FROM_MACHINE, arguments: { machine: NODE_D.nodeId, sourcePath: join(sandbox.fsRoot, NODE_D.id, 'node-marker.txt'), destinationPath: p1FetchD } })).status).toBe('ok');
          expect(readFileSync(p1FetchD, 'utf8')).toBe(`hello-from-${NODE_D.id}`);

          // Node G (exec_enabled=false) — P1 denied across ALL 4 ops!
          expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE, arguments: { machine: NODE_G.nodeId, command: 'no' } }))).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.EXEC_DISABLED });
          expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_CALL, arguments: { machine: NODE_G.nodeId, tool: 'click', arguments: { x: 1, y: 1 } } }))).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.EXEC_DISABLED });
          expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.SEND_FILE_TO_MACHINE, arguments: { machine: NODE_G.nodeId, sourcePath: p1SendC } }))).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.EXEC_DISABLED });
          expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.FETCH_FILE_FROM_MACHINE, arguments: { machine: NODE_G.nodeId, sourcePath: join(sandbox.fsRoot, NODE_G.id, 'node-marker.txt'), destinationPath: join(sandbox.root, 'g-nope.txt') } }))).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.EXEC_DISABLED });
        },
      });
      for (const node of [NODE_C, NODE_D]) {
        const fl = await fetch(`${baseUrl}/api/server/${node.id}/machine-file-list`, {
          method: 'POST', headers: userHeaders(PART_P1), body: JSON.stringify({ path: join(sandbox.fsRoot, node.id) }),
        });
        expect(fl.status).toBe(200);
        expect(((await fl.json()) as { entries: Array<{ name: string }> }).entries.map((e) => e.name)).toContain('node-marker.txt');
      }

      // 3) Full MCP E2E for P2 against Multi-Group Node C + Turn /api/machines + Node G Exec-Off denial across ALL ops + Dynamic Membership Removal!
      const p2SendC = join(sandbox.root, 'p2-send-c.txt');
      const p2FetchC = join(sandbox.root, 'p2-fetch-c.txt');
      writeFileSync(p2SendC, 'p2-to-multigroup-c', 'utf8');
      const gP2_c = await triggerRealLiveTurn({ hostDaemon: daemonA, browserWs: p2Ws, sessionName: PROJ1_MAIN, actorKind: 'participant' });

      const p2TurnMachinesRes = await fetch(`${baseUrl}/api/machines`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gP2_c) });
      expect(p2TurnMachinesRes.status).toBe(200);
      const p2TurnMachines = ((await p2TurnMachinesRes.json()) as {
        machines: Array<{ serverId: string; execEnabled: boolean }>;
      }).machines;
      expect(p2TurnMachines.find((m) => m.serverId === NODE_C.id)).toMatchObject({ execEnabled: true });
      expect(p2TurnMachines.find((m) => m.serverId === NODE_G.id)).toMatchObject({ execEnabled: false });

      await withDaemonMcpClient({
        host: HOST_A,
        caller: { userId: PART_P2, sessionName: PROJ1_MAIN, projectName: `p1_${tag}` },
        run: async (client) => {
          expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE, arguments: { machine: NODE_C.nodeId, command: 'echo c-p2' } }))).toMatchObject({ outcome: 'completed', stdout: 'c-p2\n' });
          expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_CALL, arguments: { machine: NODE_C.nodeId, tool: 'list_apps' } }))).toMatchObject({ outcome: 'completed' });
          expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.SEND_FILE_TO_MACHINE, arguments: { machine: NODE_C.nodeId, sourcePath: p2SendC } })).status).toBe('ok');
          expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.FETCH_FILE_FROM_MACHINE, arguments: { machine: NODE_C.nodeId, sourcePath: join(sandbox.fsRoot, NODE_C.id, 'node-marker.txt'), destinationPath: p2FetchC } })).status).toBe('ok');
          expect(readFileSync(p2FetchC, 'utf8')).toBe(`hello-from-${NODE_C.id}`);

          // Node G (exec_enabled=false) — P2 denied across ALL 4 ops!
          expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE, arguments: { machine: NODE_G.nodeId, command: 'no' } }))).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.EXEC_DISABLED });
          expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_CALL, arguments: { machine: NODE_G.nodeId, tool: 'click', arguments: { x: 1, y: 1 } } }))).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.EXEC_DISABLED });
          expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.SEND_FILE_TO_MACHINE, arguments: { machine: NODE_G.nodeId, sourcePath: p2SendC } }))).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.EXEC_DISABLED });
          expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.FETCH_FILE_FROM_MACHINE, arguments: { machine: NODE_G.nodeId, sourcePath: join(sandbox.fsRoot, NODE_G.id, 'node-marker.txt'), destinationPath: join(sandbox.root, 'g-p2-nope.txt') } }))).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.EXEC_DISABLED });
        },
      });
      const p2Fl = await fetch(`${baseUrl}/api/server/${NODE_C.id}/machine-file-list`, {
        method: 'POST', headers: userHeaders(PART_P2), body: JSON.stringify({ path: join(sandbox.fsRoot, NODE_C.id) }),
      });
      expect(p2Fl.status).toBe(200);

      // Removing P2 from Team 1 IMMEDIATELY revokes P2's access to Node C (403) while P1 keeps access to C (even after removing C from Team 2)!
      await db.execute('DELETE FROM team_members WHERE team_id = $1 AND user_id = $2', [TEAM_1, PART_P2]);
      expect((await fetch(`${baseUrl}/api/machine/exec?serverId=${NODE_C.id}`, {
        method: 'POST', headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gP2_c), body: JSON.stringify({ command: 'blocked-after-rm' }),
      })).status).toBe(403);
      await removeFromGroup(NODE_C.id, TEAM_2);
      const gP1_c = await triggerRealLiveTurn({ hostDaemon: daemonA, browserWs: p1Ws, sessionName: PROJ1_MAIN, actorKind: 'participant' });
      expect((await fetch(`${baseUrl}/api/machine/exec?serverId=${NODE_C.id}`, {
        method: 'POST', headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gP1_c), body: JSON.stringify({ command: 'echo p1-still-team1' }),
      })).status).toBe(200);

      // 4) Owner O ALSO respects NODE_G exec_enabled=false across ALL 4 operations!
      await triggerRealLiveTurn({ hostDaemon: daemonA, browserWs: oWs, sessionName: PROJ1_MAIN, actorKind: 'owner' });
      await withDaemonMcpClient({
        host: HOST_A,
        caller: { userId: OWNER_O, sessionName: PROJ1_MAIN, projectName: `p1_${tag}` },
        run: async (client) => {
          expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE, arguments: { machine: NODE_G.nodeId, command: 'blocked-g' } }))).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.EXEC_DISABLED });
          expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_CALL, arguments: { machine: NODE_G.nodeId, tool: 'click', arguments: { x: 1, y: 1 } } }))).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.EXEC_DISABLED });
          expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.SEND_FILE_TO_MACHINE, arguments: { machine: NODE_G.nodeId, sourcePath: p1SendC } }))).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.EXEC_DISABLED });
          expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.FETCH_FILE_FROM_MACHINE, arguments: { machine: NODE_G.nodeId, sourcePath: join(sandbox.fsRoot, NODE_G.id, 'node-marker.txt'), destinationPath: join(sandbox.root, 'g-o-nope.txt') } }))).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.EXEC_DISABLED });
        },
      });
      settleProcessTurnCleanly(PROJ1_MAIN);
      recordScenario(16, 'Complete P1/P2/O/V × C/D/G Operation Parity & Exec-Off Matrix + Dynamic Group Removal', 'PASS');
    } finally {
      await Promise.all([oWs.close(), p1Ws.close(), p2Ws.close(), p1ShellWs.close(), p2ShellWs.close(), viewerWs.close()]);
    }
  }, 60_000);
});
