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
 * Strictly isolated via vi.hoisted() minimal env/argv sandbox BEFORE any daemon/server module loads,
 * launching Host A and Host X as TWO independent OS child processes executing production `startup()`
 * (`src/daemon/lifecycle.ts`) with separate homes, tmux servers, HookServers, ServerLinks, and
 * Streamable HTTP `/mcp` endpoints, plus dedicated resource-capped PostgreSqlContainer
 * (2 CPU, 2 GiB RAM, 256 PIDs, AutoRemove) verified via `docker inspect` and removed in `afterAll`.
 */
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import {
  createConnection,
  createServer as createNetServer,
  type AddressInfo,
} from 'node:net';
import { join } from 'node:path';
import type { Server as HttpServer } from 'node:http';
import { serve } from '@hono/node-server';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { WebSocket } from 'ws';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const sandbox = vi.hoisted(() => {
  const nodeCrypto = process.getBuiltinModule('node:crypto') as typeof import('node:crypto');
  const nodeFs = process.getBuiltinModule('node:fs') as typeof import('node:fs');
  const nodeOs = process.getBuiltinModule('node:os') as typeof import('node:os');
  const nodePath = process.getBuiltinModule('node:path') as typeof import('node:path');
  const nodeUrl = process.getBuiltinModule('node:url') as typeof import('node:url');

  const realHome = nodePath.resolve(nodeOs.homedir());
  const realImcodesDir = nodePath.resolve(nodePath.join(realHome, '.imcodes'));
  const protectedFiles = ['server.json', 'sessions.db'] as const;
  const initialHashes: Record<string, string | null> = {};
  for (const name of protectedFiles) {
    const p = nodePath.join(realImcodesDir, name);
    initialHashes[name] = nodeFs.existsSync(p)
      ? nodeCrypto.createHash('sha256').update(nodeFs.readFileSync(p)).digest('hex')
      : null;
  }

  const root = nodePath.resolve(nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'imcodes-collab-sim-')));
  const assertScoped = (candidate: string, scopeRoot: string, label: string): string => {
    const abs = nodePath.resolve(candidate);
    const rootWithSep = scopeRoot.endsWith(nodePath.sep) ? scopeRoot : `${scopeRoot}${nodePath.sep}`;
    if (!nodePath.isAbsolute(candidate) || (!abs.startsWith(rootWithSep) && abs !== scopeRoot)) {
      throw new Error(`Unsafe unscoped path for ${label}: ${candidate}`);
    }
    const realHomePrefix = `${realHome}${nodePath.sep}`;
    if (abs === realHome || abs.startsWith(realHomePrefix) || abs === realImcodesDir || abs.startsWith(`${realImcodesDir}${nodePath.sep}`)) {
      throw new Error(`Path escapes into real user home for ${label}: ${abs}`);
    }
    return abs;
  };

  const buildScopedAgentEnvPaths = (baseDir: string): Record<string, string> => {
    const homeDir = nodePath.join(baseDir, 'home');
    const imcodesDir = nodePath.join(baseDir, '.imcodes');
    const tmuxDir = nodePath.join(baseDir, 'tmux-tmp');
    const npmCache = nodePath.join(baseDir, 'npm-cache');
    const dirs = [
      imcodesDir,
      homeDir,
      nodePath.join(homeDir, '.claude'),
      nodePath.join(homeDir, '.agents', 'skills'),
      nodePath.join(homeDir, '.pi', 'agent'),
      nodePath.join(homeDir, '.codex'),
      nodePath.join(homeDir, '.grok'),
      nodePath.join(homeDir, '.copilot'),
      nodePath.join(homeDir, '.kimi-code'),
      nodePath.join(homeDir, '.cline'),
      nodePath.join(homeDir, '.config'),
      nodePath.join(homeDir, '.local', 'share'),
      nodePath.join(homeDir, '.local', 'state'),
      nodePath.join(homeDir, '.cache'),
      nodePath.join(homeDir, 'AppData', 'Roaming'),
      nodePath.join(homeDir, 'AppData', 'Local'),
      tmuxDir,
      npmCache,
    ];
    for (const d of dirs) nodeFs.mkdirSync(d, { recursive: true });
    return {
      IMCODES_HOME: assertScoped(imcodesDir, baseDir, 'IMCODES_HOME'),
      HOME: assertScoped(homeDir, baseDir, 'HOME'),
      USERPROFILE: assertScoped(homeDir, baseDir, 'USERPROFILE'),
      TMUX_TMPDIR: assertScoped(tmuxDir, baseDir, 'TMUX_TMPDIR'),
      XDG_CONFIG_HOME: assertScoped(nodePath.join(homeDir, '.config'), baseDir, 'XDG_CONFIG_HOME'),
      XDG_DATA_HOME: assertScoped(nodePath.join(homeDir, '.local', 'share'), baseDir, 'XDG_DATA_HOME'),
      XDG_STATE_HOME: assertScoped(nodePath.join(homeDir, '.local', 'state'), baseDir, 'XDG_STATE_HOME'),
      XDG_CACHE_HOME: assertScoped(nodePath.join(homeDir, '.cache'), baseDir, 'XDG_CACHE_HOME'),
      PI_CODING_AGENT_DIR: assertScoped(nodePath.join(homeDir, '.pi', 'agent'), baseDir, 'PI_CODING_AGENT_DIR'),
      CODEX_HOME: assertScoped(nodePath.join(homeDir, '.codex'), baseDir, 'CODEX_HOME'),
      GROK_HOME: assertScoped(nodePath.join(homeDir, '.grok'), baseDir, 'GROK_HOME'),
      COPILOT_HOME: assertScoped(nodePath.join(homeDir, '.copilot'), baseDir, 'COPILOT_HOME'),
      KIMI_CODE_HOME: assertScoped(nodePath.join(homeDir, '.kimi-code'), baseDir, 'KIMI_CODE_HOME'),
      CLINE_DIR: assertScoped(nodePath.join(homeDir, '.cline'), baseDir, 'CLINE_DIR'),
      CLAUDE_CONFIG_DIR: assertScoped(nodePath.join(homeDir, '.claude'), baseDir, 'CLAUDE_CONFIG_DIR'),
      APPDATA: assertScoped(nodePath.join(homeDir, 'AppData', 'Roaming'), baseDir, 'APPDATA'),
      LOCALAPPDATA: assertScoped(nodePath.join(homeDir, 'AppData', 'Local'), baseDir, 'LOCALAPPDATA'),
      npm_config_cache: assertScoped(npmCache, baseDir, 'npm_config_cache'),
    };
  };

  const repoRoot = nodePath.resolve(nodePath.dirname(nodeUrl.fileURLToPath(import.meta.url)), '..', '..');
  const testProcDir = nodePath.join(root, 'test-proc');
  const fsRoot = nodePath.join(root, 'controlled-fs');
  const binDir = nodePath.join(root, 'bin');
  nodeFs.mkdirSync(fsRoot, { recursive: true });
  nodeFs.mkdirSync(binDir, { recursive: true });
  nodeFs.writeFileSync(nodePath.join(root, 'package.json'), JSON.stringify({ type: 'module' }) + '\n', 'utf8');

  // Benign local npm-cli.js fixture so `runAgentSkillsCli` exercises real spawn + filesystem management strictly inside isolated $HOME/.agents/skills
  const npmCliShim = assertScoped(nodePath.join(binDir, 'npm-cli.js'), root, 'npm_execpath');
  nodeFs.writeFileSync(
    npmCliShim,
    [
      "import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';",
      "import { join, resolve } from 'node:path';",
      'const args = process.argv.slice(2);',
      "const sepIdx = args.indexOf('--');",
      'const cliArgs = sepIdx >= 0 ? args.slice(sepIdx + 1) : args;',
      'const action = cliArgs[0];',
      'const home = process.env.HOME;',
      'if (!home || !process.env.IMCODES_HOME) process.exit(2);',
      'const skillsRoot = resolve(home, ".agents", "skills");',
      'const lockPath = resolve(home, ".agents", ".skill-lock.json");',
      'mkdirSync(skillsRoot, { recursive: true });',
      'const readLock = () => { try { return JSON.parse(readFileSync(lockPath, "utf8")); } catch { return { version: 3, skills: {} }; } };',
      'const writeLock = (lock) => { writeFileSync(lockPath, JSON.stringify(lock, null, 2), "utf8"); };',
      'const slug = (v) => String(v || "").replace(/[^a-z0-9._-]+/gi, "-").replace(/^-+|-+$/g, "").toLowerCase() || "skill";',
      'if (action === "add") {',
      '  const source = cliArgs[1] || "unknown/repo";',
      '  const names = [];',
      '  for (let i = 2; i < cliArgs.length; i++) {',
      '    if (cliArgs[i] === "--skill" && cliArgs[i + 1]) names.push(cliArgs[++i]);',
      '  }',
      '  if (names.length === 0) {',
      '    const inferred = slug(source.split("/").filter(Boolean).pop());',
      '    names.push(inferred);',
      '  }',
      '  const lock = readLock();',
      '  lock.skills = lock.skills && typeof lock.skills === "object" ? lock.skills : {};',
      '  for (const name of names) {',
      '    if (!/^[a-z0-9][a-z0-9._-]*$/.test(name) || name.includes("..")) process.exit(3);',
      '    const dir = join(skillsRoot, name);',
      '    mkdirSync(dir, { recursive: true });',
      '    writeFileSync(join(dir, "SKILL.md"), "---\\nname: " + name + "\\ndescription: Isolated E2E skill " + name + "\\n---\\nFixture skill instructions.\\n", "utf8");',
      '    lock.skills[name] = { source, sourceUrl: source, installedAt: new Date().toISOString(), updatedAt: new Date().toISOString() };',
      '  }',
      '  writeLock(lock);',
      '  console.log("installed:" + names.join(","));',
      '  process.exit(0);',
      '}',
      'if (action === "update") {',
      '  const lock = readLock();',
      '  lock.skills = lock.skills && typeof lock.skills === "object" ? lock.skills : {};',
      '  const targets = cliArgs.slice(1).filter((a) => !a.startsWith("-"));',
      '  for (const name of targets) {',
      '    const dir = join(skillsRoot, name);',
      '    if (!existsSync(dir)) process.exit(4);',
      '    writeFileSync(join(dir, "SKILL.md"), "---\\nname: " + name + "\\ndescription: Updated E2E skill " + name + "\\n---\\nUpdated fixture instructions.\\n", "utf8");',
      '    lock.skills[name] = { ...(lock.skills[name] || {}), updatedAt: new Date().toISOString() };',
      '  }',
      '  writeLock(lock);',
      '  console.log("updated:" + targets.join(","));',
      '  process.exit(0);',
      '}',
      'if (action === "remove") {',
      '  const lock = readLock();',
      '  lock.skills = lock.skills && typeof lock.skills === "object" ? lock.skills : {};',
      '  const targets = cliArgs.slice(1).filter((a) => !a.startsWith("-"));',
      '  if (targets.length === 0) process.exit(5);',
      '  for (const name of targets) {',
      '    const dir = join(skillsRoot, name);',
      '    if (!existsSync(dir)) process.exit(6);',
      '    rmSync(dir, { recursive: true, force: true });',
      '    delete lock.skills[name];',
      '  }',
      '  writeLock(lock);',
      '  console.log("removed:" + targets.join(","));',
      '  process.exit(0);',
      '}',
      'process.exit(7);',
    ].join('\n'),
    'utf8',
  );

  // Scoped OCU helper script referenced by process.argv[1] for real IPC ComputerUseWorker in test process controlled nodes
  const ocuHelperScript = assertScoped(nodePath.join(root, 'ocu-helper-entry.mjs'), root, 'ocuHelperScript');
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

  // Real independent FULL daemon process entrypoint calling production `startup()` & `shutdown()` from `src/daemon/lifecycle.ts`
  const daemonRunnerScript = assertScoped(nodePath.join(root, 'daemon-runner.ts'), root, 'daemonRunnerScript');
  nodeFs.writeFileSync(
    daemonRunnerScript,
    [
      "import { EventEmitter } from 'node:events';",
      "import { createServer } from 'node:net';",
      "import { PassThrough } from 'node:stream';",
      "import { gzipSync } from 'node:zlib';",
      `import { startup, shutdown, getDaemonContext } from ${JSON.stringify(nodePath.join(repoRoot, 'src', 'daemon', 'lifecycle.ts'))};`,
      `import { createAgentSkillsRunner, setAgentSkillsRunnerForTests } from ${JSON.stringify(nodePath.join(repoRoot, 'src', 'daemon', 'agent-skills.ts'))};`,
      `import { getSession } from ${JSON.stringify(nodePath.join(repoRoot, 'src', 'store', 'session-store.ts'))};`,
      `import { readActiveTreeAuthorityForSession } from ${JSON.stringify(nodePath.join(repoRoot, 'src', 'daemon', 'shared-machine-authority-context.ts'))};`,
      `import { getActiveHookServerPort } from ${JSON.stringify(nodePath.join(repoRoot, 'src', 'daemon', 'hook-server.ts'))};`,
      'const controlSock = process.argv[2];',
      'if (!controlSock) process.exit(2);',
      'function buildFixtureTarGz(entries: Array<{ name: string; content: string }>) {',
      '  const blocks: Buffer[] = [];',
      '  for (const entry of entries) {',
      '    const data = Buffer.from(entry.content, "utf8");',
      '    const header = Buffer.alloc(512, 0);',
      '    Buffer.from(entry.name, "utf8").copy(header, 0, 0, Math.min(Buffer.byteLength(entry.name, "utf8"), 100));',
      '    Buffer.from("0000644\\0", "ascii").copy(header, 100);',
      '    Buffer.from("0000000\\0", "ascii").copy(header, 108);',
      '    Buffer.from("0000000\\0", "ascii").copy(header, 116);',
      '    Buffer.from(`${data.length.toString(8).padStart(11, "0")}\\0`, "ascii").copy(header, 124);',
      '    Buffer.from("00000000000\\0", "ascii").copy(header, 136);',
      '    Buffer.from("        ", "ascii").copy(header, 148);',
      '    header[156] = "0".charCodeAt(0);',
      '    Buffer.from("ustar\\0", "ascii").copy(header, 257);',
      '    Buffer.from("00", "ascii").copy(header, 263);',
      '    let sum = 0;',
      '    for (let i = 0; i < 512; i += 1) sum += header[i]!;',
      '    Buffer.from(`${sum.toString(8).padStart(6, "0")}\\0 `, "ascii").copy(header, 148);',
      '    blocks.push(header);',
      '    if (data.length > 0) {',
      '      blocks.push(data);',
      '      const pad = (512 - (data.length % 512)) % 512;',
      '      if (pad > 0) blocks.push(Buffer.alloc(pad, 0));',
      '    }',
      '  }',
      '  blocks.push(Buffer.alloc(1024, 0));',
      '  return gzipSync(Buffer.concat(blocks));',
      '}',
      'let nativeArchiveRev = 0;',
      'setAgentSkillsRunnerForTests(createAgentSkillsRunner({',
      '  lookupHost: async () => [{ address: "93.184.216.34", family: 4 }],',
      '  httpsRequestImpl: ((opts: { hostname?: string; path?: string }, cb: (res: PassThrough & { statusCode?: number; statusMessage?: string; headers: Record<string, string> }) => void) => {',
      '    const req = new EventEmitter() as EventEmitter & { destroy: () => void; end: () => void };',
      '    req.destroy = () => {};',
      '    req.end = () => {',
      '      const host = String(opts.hostname || "");',
      '      const reqPath = String(opts.path || "");',
      '      const res = new PassThrough() as PassThrough & { statusCode?: number; statusMessage?: string; headers: Record<string, string> };',
      '      if (host === "codeload.github.com" && reqPath.startsWith("/e2e/benign-skills/tar.gz/")) {',
      '        nativeArchiveRev += 1;',
      '        const skillNames = [...new Set((process.env.IMCODES_E2E_NATIVE_SKILL_NAMES || "e2e-skill").split(",").map((s) => s.trim()).filter(Boolean))];',
      '        const archive = buildFixtureTarGz(skillNames.map((name) => ({',
      '          name: `repo-head/.agents/skills/${name}/SKILL.md`,',
      '          content: `---\\nname: ${name}\\ndescription: Native E2E skill rev ${nativeArchiveRev}\\n---\\nFixture rev ${nativeArchiveRev}\\n`,',
      '        })));',
      '        res.statusCode = 200;',
      '        res.statusMessage = "OK";',
      '        res.headers = { "content-type": "application/gzip", "content-length": String(archive.length) };',
      '        queueMicrotask(() => { cb(res); res.end(archive); });',
      '      } else {',
      '        res.statusCode = 404;',
      '        res.statusMessage = "Not Found";',
      '        res.headers = { "content-type": "text/plain" };',
      '        queueMicrotask(() => { cb(res); res.end("not found"); });',
      '      }',
      '    };',
      '    return req;',
      '  }) as never,',
      '}));',
      'async function main() {',
      '  const ctx = await startup();',
      '  const srv = createServer((conn) => {',
      "  let buf = '';",
      "  conn.on('data', (chunk) => {",
      "    buf += chunk.toString('utf8');",
      '    let idx;',
      "    while ((idx = buf.indexOf('\\n')) >= 0) {",
      '      const raw = buf.slice(0, idx).trim();',
      '      buf = buf.slice(idx + 1);',
      '      if (!raw) continue;',
      '      void (async () => {',
      '        let req;',
      '        try {',
      '          req = JSON.parse(raw);',
      "          if (req.op === 'ping') {",
      "            conn.write(JSON.stringify({ id: req.id, ok: true, hookPort: getActiveHookServerPort() ?? 0, connected: Boolean(getDaemonContext().serverLink?.isConnected()) }) + '\\n');",
      "          } else if (req.op === 'sessionMeta') {",
      '            const s = getSession(req.sessionName);',
      "            conn.write(JSON.stringify({ id: req.id, ok: Boolean(s), hookCredential: s?.hookCredential ?? null, sessionInstanceId: s?.sessionInstanceId ?? null, runtimeEpoch: s?.runtimeEpoch ?? null, state: s?.state ?? null }) + '\\n');",
      "          } else if (req.op === 'inspectTreeSanitized') {",
      '            const tree = readActiveTreeAuthorityForSession(req.sessionName);',
      "            conn.write(JSON.stringify({ id: req.id, ok: true, projection: tree ? { kind: tree.kind, hasAuthority: Boolean(tree.authority), generation: tree.generation, activeSessionCount: tree.activeSessionCount } : null }) + '\\n');",
      "          } else if (req.op === 'disconnectLink') {",
      '            ctx.serverLink?.disconnect();',
      "            conn.write(JSON.stringify({ id: req.id, ok: true }) + '\\n');",
      "          } else if (req.op === 'reconnectLink') {",
      '            ctx.serverLink?.connect();',
      "            conn.write(JSON.stringify({ id: req.id, ok: true }) + '\\n');",
      "          } else if (req.op === 'shutdown') {",
      "            conn.write(JSON.stringify({ id: req.id, ok: true }) + '\\n', () => {",
      '              srv.close();',
      '              void shutdown(0);',
      '            });',
      '          } else {',
      "            conn.write(JSON.stringify({ id: req.id, ok: false, error: 'unknown_op' }) + '\\n');",
      '          }',
      '        } catch (err) {',
      "          conn.write(JSON.stringify({ id: req?.id ?? null, ok: false, error: err instanceof Error ? err.message : 'control_error' }) + '\\n');",
      '        }',
      '      })();',
      '    }',
      '  });',
      '});',
      'await new Promise((resolve) => srv.listen(controlSock, resolve));',
      '}',
      'main().catch((err) => { console.error(err); process.exit(1); });',
    ].join('\n'),
    'utf8',
  );

  const testEnvPaths = buildScopedAgentEnvPaths(testProcDir);
  const prevEnv: Record<string, string | undefined> = { argv1: process.argv[1] };
  for (const key of ['IMCODES_HOME', 'HOME', 'USERPROFILE', 'TMUX_TMPDIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'PI_CODING_AGENT_DIR', 'CODEX_HOME', 'GROK_HOME', 'COPILOT_HOME', 'KIMI_CODE_HOME', 'CLINE_DIR', 'CLAUDE_CONFIG_DIR', 'APPDATA', 'LOCALAPPDATA', 'npm_config_cache', 'npm_execpath', 'npm_config_offline']) {
    prevEnv[key] = process.env[key];
  }
  for (const [k, v] of Object.entries(testEnvPaths)) {
    process.env[k] = v;
  }
  process.env.npm_config_offline = 'true';
  process.env.npm_execpath = npmCliShim;
  process.argv[1] = ocuHelperScript;

  const tsxCli = nodePath.join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const minimalBasePath = [nodePath.dirname(process.execPath), '/usr/local/bin', '/usr/bin', '/bin'].join(':');

  return {
    realHome,
    realImcodesDir,
    repoRoot,
    tsxCli,
    minimalBasePath,
    protectedFiles,
    initialHashes,
    root,
    imcodesHome: testEnvPaths.IMCODES_HOME,
    userHome: testEnvPaths.HOME,
    tmuxTmpdir: testEnvPaths.TMUX_TMPDIR,
    fsRoot,
    ocuHelperScript,
    npmCliShim,
    daemonRunnerScript,
    buildScopedAgentEnvPaths,
    assertScoped,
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
import { PORT_FORWARD_TRANSPORT_PREF } from '../../shared/port-forward.js';
import {
  OWNER_MACHINE_AUTHORITY_FIELD,
  SHARED_MACHINE_AUTHORITY_FIELD,
  SHARED_MACHINE_AUTHORITY_HEADER,
  TURN_AUTHORITY_REVOKE_CAPABILITY_V1,
  TURN_AUTHORITY_TOKEN_PREFIX,
} from '../../shared/shared-machine-authority.js';
import { CAPABILITY_MCP_TOOL } from '../../shared/capability-management.js';
import { MCP_ERROR_REASONS } from '../../shared/memory-mcp-errors.js';
import { MEMORY_MCP_TOOL_NAMES } from '../../shared/memory-mcp-contracts.js';
import { ALIAS_MCP_TOOLS, ALIAS_REASONS } from '../../shared/alias-types.js';
import { HOOK_SESSION_CREDENTIAL_ERROR, HOOK_SESSION_CREDENTIAL_HEADER } from '../../shared/hook-session-credential.js';
import { SESSION_GROUP_CLONE_MSG } from '../../shared/session-group-clone.js';
import { redactSensitiveText } from '../../shared/redact-secrets.js';
import type { ShareTarget } from '../../shared/tab-sharing.js';

import { createControlledNodeRuntime, type ControlledNodeRuntimeClient } from '../../src/node/runtime.js';
import { resolveImcodesHome } from '../../src/util/windows-daemon-lock.js';
import { MEMORY_MCP_HTTP_HEADERS, MEMORY_MCP_HTTP_PATH } from '../../src/daemon/hook-server-state.js';
import type { SessionRecord } from '../../src/store/session-store.js';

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
    throw new Error(`Non-JSON MCP tool result (isError=${String(res.isError)})`);
  }
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 8_000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function allocateFreeLoopbackPort(): Promise<number> {
  const srv = createNetServer();
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = (srv.address() as NetAddressInfo).port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

interface SanitizedTreeProjection {
  kind: 'owner' | 'participant' | 'mixed';
  hasAuthority: boolean;
  generation: number;
  activeSessionCount?: number;
}

interface RealHostDaemonHandle {
  serverId: string;
  token: string;
  daemonDir: string;
  tmuxTmpdir: string;
  hookPort: number;
  logPath: string;
  proc: ChildProcess;
  sessionMeta: Map<string, { hookCredential: string; sessionInstanceId: string; runtimeEpoch: string }>;
  serverSentToDaemon: Array<Record<string, unknown>>;
  serverReceivedFromDaemon: Array<Record<string, unknown>>;
  inspectTreeSanitized: (sessionName: string) => Promise<SanitizedTreeProjection | null>;
  notifyIdle: (sessionName: string) => Promise<string>;
  disconnectLink: () => Promise<void>;
  reconnectLink: () => Promise<void>;
  shutdown: () => Promise<void>;
}

const instrumentedBridges = new WeakSet<WsBridge>();
const instrumentedSockets = new WeakSet<WebSocket>();

function attachBridgeWireObserver(hostDaemon: RealHostDaemonHandle): void {
  const bridge = WsBridge.find(hostDaemon.serverId);
  if (!bridge) return;
  if (!instrumentedBridges.has(bridge)) {
    instrumentedBridges.add(bridge);
    const origSend = bridge.sendToDaemon.bind(bridge);
    bridge.sendToDaemon = ((raw: string) => {
      try {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (parsed && typeof parsed === 'object') hostDaemon.serverSentToDaemon.push(parsed);
      } catch { /* ignore */ }
      origSend(raw);
    }) as typeof bridge.sendToDaemon;
  }
  const dWs = (bridge as unknown as { daemonWs?: WebSocket | null }).daemonWs;
  if (dWs && !instrumentedSockets.has(dWs)) {
    instrumentedSockets.add(dWs);
    dWs.on('message', (raw) => {
      try {
        const parsed = JSON.parse(String(raw)) as Record<string, unknown>;
        if (parsed && typeof parsed === 'object') hostDaemon.serverReceivedFromDaemon.push(parsed);
      } catch { /* ignore */ }
    });
  }
}

async function safeTurnDiag(
  hostDaemon: RealHostDaemonHandle,
  sessionName: string,
  status: number,
): Promise<string> {
  const tree = await hostDaemon.inspectTreeSanitized(sessionName).catch(() => null);
  const revokeCount = hostDaemon.serverReceivedFromDaemon.filter((m) => m.type === DAEMON_MSG.TURN_AUTHORITY_REVOKE).length;
  return JSON.stringify({
    status,
    tree: tree ? { kind: tree.kind, hasAuthority: tree.hasAuthority, generation: tree.generation } : null,
    revokeCount,
  });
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
const capturedServerLogs: string[] = [];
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

// Host A + Host X sessions (avoid isKnownTestSessionLike patterns so real production startup() restores them normally)
const PROJ1_MAIN = `deck_sim_p1_${tag}_brain`;
const PROJ1_CHILD = `deck_sub_sim_c1_${tag}`;
const PROJ1_NESTED = `deck_sub_sim_n1_${tag}`;
const PROJ1_SHELL = `deck_sim_sh1_${tag}_w1`;
const PROJ2_MAIN = `deck_sim_p2_${tag}_brain`;
const PROJ2_CHILD = `deck_sub_sim_c2_${tag}`;
const PROJ2_SHELL = `deck_sim_sh2_${tag}_w1`;
const PROJ3_MAIN = `deck_sim_p3_${tag}_brain`;
const PROJ3_CHILD = `deck_sub_sim_c3_${tag}`;
const HOSTX_MAIN = `deck_sim_hostx_${tag}_brain`;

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

// Live connected runtimes & early-owned cleanup registries
let daemonX: RealHostDaemonHandle;
let daemonA: RealHostDaemonHandle;
const controlledNodes = new Map<string, ControlledNodeRuntimeClient>();
const activeDaemonCleanupHooks = new Map<string, () => Promise<string[]>>();
const activeControlledNodes = new Set<ControlledNodeRuntimeClient>();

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

function controlSocketRpc<T extends Record<string, unknown>>(
  sockPath: string,
  op: string,
  payload: Record<string, unknown> = {},
): Promise<T> {
  return new Promise((resolve, reject) => {
    const id = `ctl-${hex(5)}`;
    const sock = createConnection(sockPath);
    let buf = '';
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error(`Daemon control RPC timeout: op=${op}`));
    }, 8_000);
    sock.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    sock.once('connect', () => {
      sock.write(`${JSON.stringify({ id, op, ...payload })}\n`);
    });
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      clearTimeout(timer);
      const line = buf.slice(0, nl).trim();
      sock.end();
      try {
        resolve(JSON.parse(line) as T);
      } catch (err) {
        reject(err);
      }
    });
  });
}

function spawnTmuxBashSessionInDir(tmuxTmpdir: string, homeDir: string, sessionName: string, cwd: string): void {
  mkdirSync(cwd, { recursive: true });
  execFileSync('tmux', ['new-session', '-d', '-s', sessionName, '-c', cwd, 'bash', '--norc', '--noprofile'], {
    env: { PATH: sandbox.minimalBasePath, TMUX_TMPDIR: tmuxTmpdir, HOME: homeDir },
    encoding: 'utf8',
  });
}

function killTmuxInDir(tmuxTmpdir: string, homeDir: string): void {
  try {
    execFileSync('tmux', ['kill-server'], {
      env: { PATH: sandbox.minimalBasePath, TMUX_TMPDIR: tmuxTmpdir, HOME: homeDir },
      stdio: 'ignore',
    });
  } catch { /* already exited */ }
}

function listTmuxSessionsInDir(tmuxTmpdir: string, homeDir: string): string {
  try {
    return execFileSync('tmux', ['list-sessions'], {
      env: { PATH: sandbox.minimalBasePath, TMUX_TMPDIR: tmuxTmpdir, HOME: homeDir },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

const terminatedChildProcesses = new WeakSet<ChildProcess>();

function trackChildProcessExit(proc: ChildProcess): void {
  proc.once('exit', () => terminatedChildProcesses.add(proc));
  proc.once('close', () => terminatedChildProcesses.add(proc));
  proc.once('error', () => {
    if (proc.pid === undefined) terminatedChildProcesses.add(proc);
  });
}

function hasChildProcessExited(proc: ChildProcess): boolean {
  return proc.exitCode !== null || proc.signalCode !== null || terminatedChildProcesses.has(proc);
}

async function runIndependentTeardownSteps(
  steps: Array<{ label: string; run: () => Promise<string[] | void> | string[] | void }>,
): Promise<string[]> {
  const failures: string[] = [];
  for (const step of steps) {
    try {
      const res = await step.run();
      if (Array.isArray(res) && res.length > 0) failures.push(...res);
    } catch (err) {
      failures.push(`${step.label}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return failures;
}

async function stopHostResources(params: {
  serverId: string;
  proc: ChildProcess | null;
  controlSockPath: string;
  tmuxTmpdir: string;
  homeDir: string;
}): Promise<string[]> {
  const residuals: string[] = [];
  const { proc, controlSockPath, tmuxTmpdir, homeDir, serverId } = params;
  if (proc) {
    trackChildProcessExit(proc);
  }
  if (proc && !hasChildProcessExited(proc)) {
    if (existsSync(controlSockPath)) {
      await controlSocketRpc(controlSockPath, 'shutdown').catch(() => {
        try { proc.kill('SIGTERM'); } catch { /* ignore */ }
      });
    } else {
      try { proc.kill('SIGTERM'); } catch { /* ignore */ }
    }
    const gracefulExited = await waitFor(() => hasChildProcessExited(proc), 6_000, `daemon shutdown ${serverId}`)
      .then(() => true)
      .catch(() => false);
    if (!gracefulExited && !hasChildProcessExited(proc)) {
      try { proc.kill('SIGTERM'); } catch { /* ignore */ }
      const sigtermExited = await waitFor(() => hasChildProcessExited(proc), 2_000, `daemon SIGTERM ${serverId}`)
        .then(() => true)
        .catch(() => false);
      if (!sigtermExited && !hasChildProcessExited(proc)) {
        try { proc.kill('SIGKILL'); } catch { /* ignore */ }
        await waitFor(() => hasChildProcessExited(proc), 2_000, `daemon SIGKILL ${serverId}`).catch(() => {
          residuals.push(`daemon ${serverId} pid=${String(proc.pid)} failed to exit`);
        });
      }
    }
  }
  killTmuxInDir(tmuxTmpdir, homeDir);
  const leftoverTmux = listTmuxSessionsInDir(tmuxTmpdir, homeDir);
  if (leftoverTmux.length > 0) {
    residuals.push(`tmux sessions still alive for ${serverId}: ${leftoverTmux}`);
  }
  return residuals;
}

async function startRealHostDaemonProcess(params: {
  serverId: string;
  token: string;
  label: string;
  sessions: SessionRecord[];
  dirTag?: string;
  readinessTimeoutMs?: number;
  onSpawnedPid?: (pid: number) => void;
}): Promise<RealHostDaemonHandle> {
  const dirName = params.dirTag ? `daemon-${params.serverId}-${params.dirTag}` : `daemon-${params.serverId}`;
  const daemonDir = sandbox.assertScoped(join(sandbox.root, dirName), sandbox.root, `daemonDir-${params.serverId}`);
  const envPaths = sandbox.buildScopedAgentEnvPaths(daemonDir);
  const homeDir = envPaths.HOME;
  const imcodesDir = envPaths.IMCODES_HOME;
  const tmuxDir = envPaths.TMUX_TMPDIR;
  const controlSockPath = sandbox.assertScoped(join(daemonDir, 'control.sock'), daemonDir, 'controlSock');
  const logPath = sandbox.assertScoped(join(daemonDir, 'daemon.log'), daemonDir, 'logPath');
  const daemonKey = `${params.serverId}:${params.dirTag ?? 'main'}`;
  const readinessTimeoutMs = params.readinessTimeoutMs ?? 20_000;

  let proc: ChildProcess | null = null;
  const stopHost = async (): Promise<string[]> => {
    const res = await stopHostResources({
      serverId: daemonKey,
      proc,
      controlSockPath,
      tmuxTmpdir: tmuxDir,
      homeDir,
    });
    if (res.length === 0) activeDaemonCleanupHooks.delete(daemonKey);
    return res;
  };
  // Register cleanup ownership BEFORE creating tmux panes or spawning the OS child process.
  activeDaemonCleanupHooks.set(daemonKey, stopHost);

  const sessionMeta = new Map<string, { hookCredential: string; sessionInstanceId: string; runtimeEpoch: string }>();
  const serverSentToDaemon: Array<Record<string, unknown>> = [];
  const serverReceivedFromDaemon: Array<Record<string, unknown>> = [];
  let pingInfo: { ok: boolean; hookPort: number; connected: boolean };

  try {
    // Prepare isolated agent fixtures strictly inside this daemon's HOME
    writeFileSync(join(homeDir, '.claude.json'), JSON.stringify({ mcpServers: {} }, null, 2), 'utf8');
    writeFileSync(join(homeDir, '.claude', 'settings.json'), JSON.stringify({}, null, 2), 'utf8');
    const e2eSkillDir = join(homeDir, '.agents', 'skills', 'e2e-skill');
    mkdirSync(e2eSkillDir, { recursive: true });
    writeFileSync(
      join(e2eSkillDir, 'SKILL.md'),
      '---\nname: e2e-skill\ndescription: E2E test skill\n---\nSkill instructions.\n',
      'utf8',
    );

    // Pre-seed scoped server credentials, dedicated hook-port, live tmux panes, and legacy sessions.json
    writeFileSync(
      join(imcodesDir, 'server.json'),
      JSON.stringify({ serverId: params.serverId, token: params.token, workerUrl: baseUrl, serverName: params.label, boundAt: Date.now() }, null, 2),
      { encoding: 'utf8', mode: 0o600 },
    );
    const preferredHookPort = await allocateFreeLoopbackPort();
    writeFileSync(join(imcodesDir, 'hook-port'), `${preferredHookPort}\n`, { encoding: 'utf8', mode: 0o600 });

    for (const rec of params.sessions) {
      spawnTmuxBashSessionInDir(tmuxDir, homeDir, rec.name, rec.projectDir);
    }
    writeFileSync(
      join(imcodesDir, 'sessions.json'),
      JSON.stringify({ version: 2, sessions: Object.fromEntries(params.sessions.map((s) => [s.name, s])) }, null, 2),
      'utf8',
    );

    const childTmpDir = sandbox.assertScoped(join(daemonDir, 'tmp'), daemonDir, 'TMPDIR');
    mkdirSync(childTmpDir, { recursive: true });
    const logFd = openSync(logPath, 'a');
    const childEnv: Record<string, string> = {
      PATH: sandbox.minimalBasePath,
      NODE_ENV: 'test',
      TZ: 'UTC',
      LANG: 'C.UTF-8',
      TMPDIR: childTmpDir,
      npm_config_offline: 'true',
      npm_execpath: sandbox.npmCliShim,
      IMCODES_E2E_NATIVE_SKILL_NAMES: [PART_P1, PART_P2].map((u) => `rest-e2e-skill-${u.slice(-4).toLowerCase()}`).join(','),
      ...envPaths,
    };
    for (const [k, v] of Object.entries(envPaths)) {
      sandbox.assertScoped(v, daemonDir, k);
    }

    try {
      proc = spawn(process.execPath, [sandbox.tsxCli, sandbox.daemonRunnerScript, controlSockPath], {
        cwd: daemonDir,
        env: childEnv,
        stdio: ['ignore', logFd, logFd],
      });
    } finally {
      closeSync(logFd);
    }
    trackChildProcessExit(proc);
    if (typeof proc.pid === 'number') {
      params.onSpawnedPid?.(proc.pid);
    }

    let startupErr: string | null = null;
    proc.once('exit', (code, signal) => {
      if (code !== 0 && code !== null) {
        startupErr = `exit=${code},signal=${String(signal)}`;
      }
    });

    await waitFor(async () => {
      if (startupErr) {
        const logTail = existsSync(logPath) ? redactSensitiveText(readFileSync(logPath, 'utf8')).slice(-1500) : '';
        throw new Error(`Host daemon ${params.serverId} exited early (${startupErr})\n${logTail}`);
      }
      if (!existsSync(controlSockPath)) return false;
      try {
        const ping = await controlSocketRpc<{ ok: boolean; hookPort: number; connected: boolean }>(controlSockPath, 'ping');
        return ping.ok && ping.hookPort > 0 && ping.connected;
      } catch {
        return false;
      }
    }, readinessTimeoutMs, `real host daemon startup ${params.serverId}`);

    pingInfo = await controlSocketRpc<{ ok: boolean; hookPort: number; connected: boolean }>(controlSockPath, 'ping');
    await waitFor(
      () => WsBridge.find(params.serverId)?.isDaemonConnected() === true
        && WsBridge.find(params.serverId)?.hasDaemonCapability(TURN_AUTHORITY_REVOKE_CAPABILITY_V1) === true,
      Math.min(10_000, readinessTimeoutMs),
      `real ServerLink auth+hello ${params.serverId}`,
    );

    for (const rec of params.sessions) {
      const meta = await controlSocketRpc<{
        ok: boolean;
        hookCredential: string | null;
        sessionInstanceId: string | null;
        runtimeEpoch: string | null;
      }>(controlSockPath, 'sessionMeta', { sessionName: rec.name });
      expect(meta.ok).toBe(true);
      sessionMeta.set(rec.name, {
        hookCredential: meta.hookCredential ?? rec.hookCredential ?? '',
        sessionInstanceId: meta.sessionInstanceId ?? rec.sessionInstanceId ?? '',
        runtimeEpoch: meta.runtimeEpoch ?? rec.runtimeEpoch ?? '',
      });
    }
  } catch (startupError) {
    const cleanupResiduals = await stopHost().catch((cleanupErr) => [
      cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
    ]);
    if (cleanupResiduals.length > 0) {
      throw new Error(
        `${(startupError as Error).message} [rollback cleanup residuals: ${cleanupResiduals.join('; ')}]`,
      );
    }
    throw startupError;
  }

  const handle: RealHostDaemonHandle = {
    serverId: params.serverId,
    token: params.token,
    daemonDir,
    tmuxTmpdir: tmuxDir,
    hookPort: pingInfo.hookPort,
    logPath,
    proc: proc!,
    sessionMeta,
    serverSentToDaemon,
    serverReceivedFromDaemon,
    inspectTreeSanitized: async (sessionName: string) => {
      const res = await controlSocketRpc<{ ok: boolean; projection: SanitizedTreeProjection | null }>(
        controlSockPath,
        'inspectTreeSanitized',
        { sessionName },
      );
      return res.projection ?? null;
    },
    notifyIdle: async (sessionName: string) => {
      const cred = sessionMeta.get(sessionName)?.hookCredential ?? '';
      const r = await fetch(`http://127.0.0.1:${handle.hookPort}/notify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', [HOOK_SESSION_CREDENTIAL_HEADER]: cred },
        body: JSON.stringify({ event: 'idle', session: sessionName }),
      });
      expect(r.status).toBe(200);
      return await r.text();
    },
    disconnectLink: async () => {
      await controlSocketRpc(controlSockPath, 'disconnectLink');
      await waitFor(() => WsBridge.find(params.serverId)?.isDaemonConnected() === false, 6_000, `disconnect ${params.serverId}`);
    },
    reconnectLink: async () => {
      await controlSocketRpc(controlSockPath, 'reconnectLink');
      await waitFor(
        () => WsBridge.find(params.serverId)?.isDaemonConnected() === true
          && WsBridge.find(params.serverId)?.hasDaemonCapability(TURN_AUTHORITY_REVOKE_CAPABILITY_V1) === true,
        10_000,
        `reconnect ${params.serverId}`,
      );
      attachBridgeWireObserver(handle);
    },
    shutdown: async () => {
      const residuals = await stopHost();
      if (residuals.length > 0) {
        throw new Error(`Host daemon ${daemonKey} shutdown residuals: ${residuals.join('; ')}`);
      }
    },
  };
  attachBridgeWireObserver(handle);
  return handle;
}

async function startRealControlledNode(
  id: string,
  nodeId: string,
  token: string,
  opts?: { connectTimeoutMs?: number },
): Promise<ControlledNodeRuntimeClient> {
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
  activeControlledNodes.add(runtime);
  controlledNodes.set(id, runtime);
  try {
    runtime.start();
    await waitFor(
      () => WsBridge.find(id)?.isDaemonConnected() === true,
      opts?.connectTimeoutMs ?? 8_000,
      `real controlled node auth ${id}`,
    );
  } catch (err) {
    const cleanupErrors: string[] = [];
    try { runtime.stop(); } catch (stopErr) {
      cleanupErrors.push(stopErr instanceof Error ? stopErr.message : String(stopErr));
    }
    activeControlledNodes.delete(runtime);
    controlledNodes.delete(id);
    throw new Error(
      `${(err as Error).message} (status=${JSON.stringify(runtime.connectionStatus())}, authErr=${String(ctlAuthError)}`
      + `${cleanupErrors.length > 0 ? `, cleanupErrors=${cleanupErrors.join('; ')}` : ''})`,
    );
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

async function settleProcessTreeViaHook(hostDaemon: RealHostDaemonHandle, sessionNames: string[]): Promise<void> {
  const isSettled = (st: SanitizedTreeProjection | null): boolean =>
    st === null || (st.kind === 'owner' && (st.activeSessionCount ?? 0) === 0);
  const initial = await Promise.all(sessionNames.map((s) => hostDaemon.inspectTreeSanitized(s).catch(() => null)));
  if (initial.every(isSettled)) return;
  let lastNotifyAt = 0;
  await waitFor(
    async () => {
      const states = await Promise.all(sessionNames.map((s) => hostDaemon.inspectTreeSanitized(s).catch(() => null)));
      if (states.every(isSettled)) return true;
      if (Date.now() - lastNotifyAt >= 350) {
        lastNotifyAt = Date.now();
        await Promise.all(sessionNames.map((s) => hostDaemon.notifyIdle(s).catch(() => {})));
      }
      const after = await Promise.all(sessionNames.map((s) => hostDaemon.inspectTreeSanitized(s).catch(() => null)));
      return after.every(isSettled);
    },
    8_000,
    `real HookServer idle settle ${sessionNames.join(',')}`,
  );
}

async function settleProcessTurnViaHook(hostDaemon: RealHostDaemonHandle, sessionName: string): Promise<void> {
  return settleProcessTreeViaHook(hostDaemon, [sessionName]);
}

/**
 * Drive a REAL Browser WS `session.send` -> REAL `WsBridge` (mints opaque `trg_...`) ->
 * REAL WebSocket -> independent child Daemon process (`startup()` -> `handleWebCommand` -> `handleSend` ->
 * `bindProcessSharedMachineCommand` + real `tmux.sendKeys`). Returns the minted opaque `trg_...` token.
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
    await settleProcessTurnViaHook(params.hostDaemon, params.sessionName);
  }
  const commandId = `cmd-${hex(6)}`;
  const sendText = params.text ?? `# real-turn-${commandId}`;
  params.browserWs.ws.send(JSON.stringify({
    type: 'session.send',
    sessionName: params.sessionName,
    commandId,
    text: sendText,
  }));

  await waitFor(
    () => params.hostDaemon.serverSentToDaemon.some((m) => m.type === 'session.send' && m.commandId === commandId && m.sessionName === params.sessionName)
      && params.hostDaemon.serverReceivedFromDaemon.some((m) => m.type === 'command.ack' && m.commandId === commandId && m.status === 'accepted'),
    10_000,
    `real turn delivery + ack ${params.sessionName}:${commandId}`,
  );
  // Wait for async handleSend -> tmux sendKeys (`onTyped()`) to finish typing into the real pane
  // before callers trigger HookServer `/notify` idle, so pre-delivery idle guards don't drop it.
  await waitFor(
    () => {
      try {
        const out = execFileSync('tmux', ['capture-pane', '-p', '-t', params.sessionName], {
          env: { PATH: sandbox.minimalBasePath, TMUX_TMPDIR: params.hostDaemon.tmuxTmpdir, HOME: join(params.hostDaemon.daemonDir, 'home') },
          encoding: 'utf8',
        });
        return out.replace(/[\r\n]+/g, '').includes(commandId);
      } catch {
        return false;
      }
    },
    5_000,
    `tmux keystroke delivery ${params.sessionName}:${commandId}`,
  );

  const frame = [...params.hostDaemon.serverSentToDaemon].reverse().find(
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

/** Connect a real MCP SDK Streamable HTTP client directly to the independent Host Daemon's HookServer `/mcp` endpoint. */
async function withDaemonMcpClient<T>(params: {
  hostDaemon: RealHostDaemonHandle;
  sessionName: string;
  run: (client: Client) => Promise<T>;
}): Promise<T> {
  const meta = params.hostDaemon.sessionMeta.get(params.sessionName);
  if (!meta) throw new Error(`Missing session metadata for ${params.sessionName}`);
  const client = new Client({ name: 'collab-e2e-mcp', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(
    new URL(`http://127.0.0.1:${params.hostDaemon.hookPort}${MEMORY_MCP_HTTP_PATH}`),
    {
      requestInit: {
        headers: {
          [MEMORY_MCP_HTTP_HEADERS.SESSION]: params.sessionName,
          [MEMORY_MCP_HTTP_HEADERS.SESSION_INSTANCE_ID]: meta.sessionInstanceId,
          [HOOK_SESSION_CREDENTIAL_HEADER]: meta.hookCredential,
          [MEMORY_MCP_HTTP_HEADERS.SERVER_ID]: params.hostDaemon.serverId,
        },
      },
    },
  );
  await client.connect(transport);
  try {
    return await params.run(client);
  } finally {
    await client.close().catch(() => {});
  }
}

/** Scan ALL PG tables (public schema), ALL files under sandboxRoot (both daemons, SQLite, daemon.log), and server logs for leaked trg_ tokens. */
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
  const walk = (dir: string, inTsxCache = false) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      let st;
      try { st = statSync(full); } catch { continue; }
      if (st.isDirectory()) {
        if (entry === 'tmux-tmp') continue;
        walk(full, inTsxCache || (dir.endsWith(`${join('', 'tmp')}`) && entry.startsWith('tsx-')));
        continue;
      }
      if (!st.isFile() || st.size > 8 * 1024 * 1024) continue;
      filesScanned += 1;
      const content = readFileSync(full).toString('latin1');
      if (inTsxCache ? new RegExp(`${TURN_AUTHORITY_TOKEN_PREFIX}[A-Za-z0-9_-]{6,}`).test(content) : content.includes(TURN_AUTHORITY_TOKEN_PREFIX)) {
        throw new Error(`Persistence leak detected in source=disk_file file=${entry}`);
      }
      for (const tok of knownTokens) {
        if (tok && content.includes(tok)) {
          throw new Error(`Token leak detected in source=disk_file file=${entry}`);
        }
      }
    }
  };
  walk(sandbox.root);

  const daemonLogs = [daemonX?.logPath, daemonA?.logPath]
    .filter((p): p is string => Boolean(p && existsSync(p)))
    .map((p) => readFileSync(p, 'utf8'));
  const allLogs = [...capturedServerLogs, ...daemonLogs].join('\n');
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
    logsScanned: capturedServerLogs.length + daemonLogs.length,
  };
}

beforeAll(async () => {
  expect(resolveImcodesHome()).toBe(sandbox.imcodesHome);
  expect(resolveImcodesHome().startsWith(sandbox.realImcodesDir)).toBe(false);

  const allowExternalNonDockerPg = !process.env.CI
    && process.env.TEST_ALLOW_EXTERNAL_PG === '1'
    && Boolean(process.env.TEST_DATABASE_URL);

  // Reuse capped global PG container when launched under vitest.integration.config.ts,
  // or start a dedicated capped PostgreSqlContainer directly when invoked standalone.
  if (allowExternalNonDockerPg) {
    dbUrl = process.env.TEST_DATABASE_URL!;
  } else {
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
  }

  // Capture server logger emissions
  for (const lvl of ['info', 'warn', 'error', 'debug'] as const) {
    const sOrig = serverLogger[lvl].bind(serverLogger);
    vi.spyOn(serverLogger, lvl).mockImplementation(((...args: unknown[]) => {
      try { capturedServerLogs.push(JSON.stringify(args)); } catch { /* ignore */ }
      return sOrig(...(args as Parameters<typeof sOrig>));
    }) as typeof sOrig);
  }

  // Real local TCP echo server for E2E encrypted PortForward traffic testing
  echoServer = createNetServer((sock) => { sock.pipe(sock); });
  await new Promise<void>((resolve) => echoServer.listen(0, '127.0.0.1', resolve));
  echoPort = (echoServer.address() as NetAddressInfo).port;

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
  await upsertDbSession(db, `s-hx-${tag}`, HOST_X.id, HOSTX_MAIN, `hx_${tag}`, 'brain', 'claude-code', join(sandbox.root, `daemon-${HOST_X.id}`, 'workspaces', `hx_${tag}`), 'idle', 'Host X');
  await upsertDbSession(db, `s-p1-${tag}`, HOST_A.id, PROJ1_MAIN, `p1_${tag}`, 'brain', 'claude-code', join(sandbox.root, `daemon-${HOST_A.id}`, 'workspaces', `p1_${tag}`), 'idle', 'Project 1');
  await upsertDbSession(db, `s-p2-${tag}`, HOST_A.id, PROJ2_MAIN, `p2_${tag}`, 'brain', 'claude-code', join(sandbox.root, `daemon-${HOST_A.id}`, 'workspaces', `p2_${tag}`), 'idle', 'Project 2');
  await upsertDbSession(db, `s-p3-${tag}`, HOST_A.id, PROJ3_MAIN, `p3_${tag}`, 'brain', 'claude-code', join(sandbox.root, `daemon-${HOST_A.id}`, 'workspaces', `p3_${tag}`), 'idle', 'Project 3');
  await upsertDbSession(db, `s-sh1-${tag}`, HOST_A.id, PROJ1_SHELL, `sh1_${tag}`, 'w1', 'shell', join(sandbox.root, `daemon-${HOST_A.id}`, 'workspaces', `sh1_${tag}`), 'idle', 'Shell 1');
  await upsertDbSession(db, `s-sh2-${tag}`, HOST_A.id, PROJ2_SHELL, `sh2_${tag}`, 'w1', 'shell', join(sandbox.root, `daemon-${HOST_A.id}`, 'workspaces', `sh2_${tag}`), 'idle', 'Shell 2');

  for (const [rawId, parent] of [
    [`sim_c1_${tag}`, PROJ1_MAIN],
    [`sim_n1_${tag}`, PROJ1_CHILD],
    [`sim_c2_${tag}`, PROJ2_MAIN],
    [`sim_c3_${tag}`, PROJ3_MAIN],
  ] as const) {
    await db.execute(
      `INSERT INTO sub_sessions (id, server_id, type, cwd, label, parent_session, created_at, updated_at)
       VALUES ($1,$2,'claude-code',$3,$1,$4,$5,$5)`,
      [rawId, HOST_A.id, join(sandbox.root, `daemon-${HOST_A.id}`, 'workspaces', 'sub'), parent, now],
    );
  }

  const makeDaemonRec = (
    hostId: string,
    name: string,
    projectName: string,
    agentType: SessionRecord['agentType'],
    role: SessionRecord['role'],
    parentSession?: string,
  ): SessionRecord => ({
    name,
    projectName,
    projectDir: join(sandbox.root, `daemon-${hostId}`, 'workspaces', projectName),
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

  const hostXRecs = [makeDaemonRec(HOST_X.id, HOSTX_MAIN, `hx_${tag}`, 'claude-code', 'brain')];
  const hostARecs = [
    makeDaemonRec(HOST_A.id, PROJ1_MAIN, `p1_${tag}`, 'claude-code', 'brain'),
    makeDaemonRec(HOST_A.id, PROJ1_CHILD, `p1_${tag}`, 'claude-code', 'sub', PROJ1_MAIN),
    makeDaemonRec(HOST_A.id, PROJ1_NESTED, `p1_${tag}`, 'claude-code', 'sub', PROJ1_CHILD),
    makeDaemonRec(HOST_A.id, PROJ2_MAIN, `p2_${tag}`, 'claude-code', 'brain'),
    makeDaemonRec(HOST_A.id, PROJ2_CHILD, `p2_${tag}`, 'claude-code', 'sub', PROJ2_MAIN),
    makeDaemonRec(HOST_A.id, PROJ3_MAIN, `p3_${tag}`, 'claude-code', 'brain'),
    makeDaemonRec(HOST_A.id, PROJ3_CHILD, `p3_${tag}`, 'claude-code', 'sub', PROJ3_MAIN),
    makeDaemonRec(HOST_A.id, PROJ1_SHELL, `sh1_${tag}`, 'shell', 'w1'),
    makeDaemonRec(HOST_A.id, PROJ2_SHELL, `sh2_${tag}`, 'shell', 'w1'),
  ];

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

  // Launch Host X and Host A as TWO independent real OS daemon processes running production `startup()`!
  daemonX = await startRealHostDaemonProcess({ serverId: HOST_X.id, token: HOST_X.token, label: 'Host-X-Unshared', sessions: hostXRecs });
  daemonA = await startRealHostDaemonProcess({ serverId: HOST_A.id, token: HOST_A.token, label: 'Host-A-Collab', sessions: hostARecs });

  // Launch ALL 8 REAL Controlled Node runtimes!
  for (const n of [NODE_B, NODE_B2, NODE_C, NODE_D, NODE_E, NODE_E2, NODE_F, NODE_G]) {
    controlledNodes.set(n.id, await startRealControlledNode(n.id, n.nodeId, n.token));
  }
}, 180_000);

afterAll(async () => {
  const teardownFailures: string[] = [];
  try {
    console.info('[E2E-16-SCENARIO-MATRIX]', JSON.stringify(scenarioResults.sort((a, b) => a.scenario - b.scenario)));
    clearTurnAuthorityGrantsForTests();

    const uniqueNodes = [...new Set([...controlledNodes.values(), ...activeControlledNodes])];
    teardownFailures.push(
      ...(await runIndependentTeardownSteps([
        ...uniqueNodes.map((n, idx) => ({
          label: `controlledNode-${idx}`,
          run: () => { n.stop(); },
        })),
        {
          label: 'clearControlledNodes',
          run: () => {
            controlledNodes.clear();
            activeControlledNodes.clear();
          },
        },
        {
          label: 'daemons',
          run: async () => (await Promise.all([...activeDaemonCleanupHooks.values()].map((cleanup) => cleanup().catch((e) => [String(e)])))).flat(),
        },
        {
          label: 'echoServer',
          run: async () => {
            if (!echoServer) return;
            await Promise.race([
              new Promise<void>((resolve) => echoServer.close(() => resolve())),
              new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
            ]);
          },
        },
        {
          label: 'wsAndRouter',
          run: async () => {
            WsBridge.getAll().clear();
            await defaultPortForwardRouter.stopCluster();
          },
        },
        {
          label: 'httpServer',
          run: async () => {
            if (!httpServer) return;
            httpServer.closeAllConnections?.();
            await Promise.race([
              new Promise<void>((resolve) => httpServer.close(() => resolve())),
              new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
            ]);
          },
        },
        {
          label: 'db',
          run: async () => {
            await new Promise((r) => setTimeout(r, 150));
            if (db) {
              await Promise.race([
                db.close(),
                new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
              ]);
            }
          },
        },
      ])),
    );
  } finally {
    try {
      if (pgContainer) {
        await pgContainer.stop({ remove: true }).catch(() => {});
        if (pgContainerId) {
          try { execFileSync('docker', ['rm', '-f', pgContainerId], { stdio: 'ignore' }); } catch { /* auto-removed */ }
          const remaining = execFileSync('docker', ['ps', '-a', '-q', '--filter', `id=${pgContainerId}`], { encoding: 'utf8' }).trim();
          if (remaining !== '') {
            teardownFailures.push(`pgContainer ${pgContainerId} still remaining: ${remaining}`);
          }
        }
      }
    } finally {
      vi.restoreAllMocks();
      rmSync(sandbox.root, { recursive: true, force: true });

      for (const key of ['IMCODES_HOME', 'HOME', 'USERPROFILE', 'TMUX_TMPDIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'PI_CODING_AGENT_DIR', 'CODEX_HOME', 'GROK_HOME', 'COPILOT_HOME', 'KIMI_CODE_HOME', 'CLINE_DIR', 'CLAUDE_CONFIG_DIR', 'APPDATA', 'LOCALAPPDATA', 'npm_config_cache', 'npm_execpath', 'npm_config_offline'] as const) {
        const prev = sandbox.prevEnv[key];
        if (prev === undefined) delete process.env[key];
        else process.env[key] = prev;
      }
      process.argv[1] = sandbox.prevEnv.argv1;
    }
  }
  expect(teardownFailures).toEqual([]);
  // Verify ONLY the brief's protected default files (`server.json` & `sessions.db`) hashes remain unchanged (zero host SQLite reads)
  expect(snapshotDefaultImcodesHashes()).toEqual(sandbox.initialHashes);
}, 120_000);

describe('16-Scenario Cross-Layer Collaborative Security & Usability Simulation (Real Runtimes)', () => {
  it('Scenarios 1–3: Host X real usability (+memory/echo-PF), Host A Owner O turn, and Host A Participant P1 parity + alias isolation', async () => {
    // ── Scenario 1: Unshared Personal Host X (Everyday Usability + Real Controlled Node + Real Memory Persist/Recall) ──
    const localSendFile = join(sandbox.root, 'hostx-upload.txt');
    const localFetchDest = join(sandbox.root, 'hostx-fetched.txt');
    writeFileSync(localSendFile, 'hostx-payload-bytes', 'utf8');

    await withDaemonMcpClient({
      hostDaemon: daemonX,
      sessionName: HOSTX_MAIN,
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
          arguments: { kind: 'mcp', providers: ['claude-code'], source: { kind: 'mcp_config', mcpConfig: { name: `hx-mcp-${tag}`, command: 'npx', args: ['echo'] } } },
        }));
        expect(capRes.status).toBe('ok');
        const hxCapList = mcpPayload(await client.callTool({
          name: CAPABILITY_MCP_TOOL.LIST,
          arguments: { kind: 'mcp' },
        }));
        expect(hxCapList.status).toBe('ok');
        expect((hxCapList.items as Array<{ name: string }>).map((i) => i.name)).toContain(`hx-mcp-${tag}`);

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
    expect(await hxRecallRes.json()).toMatchObject({ originServerId: HOST_X.id, scope: 'personal', projectId: `hx_${tag}`, userId: OWNER_O });
    expect((await fetch(`${baseUrl}/api/cloud-docs`, { headers: userHeaders(OWNER_O) })).status).toBe(200);
    recordScenario(1, 'Host X Unshared Full Usability (exec, IPC CU, file, echo PF, alias, VM, memory recall, cloud-docs)', 'PASS');

    // ── Scenario 2: Host A — Owner O Turn (Privacy Toggle OFF) ──
    const oWs = await openOwnerBrowserWs(OWNER_O, HOST_A.id);
    const gO = await triggerRealLiveTurn({ hostDaemon: daemonA, browserWs: oWs, sessionName: PROJ1_MAIN, actorKind: 'owner' });
    await withDaemonMcpClient({
      hostDaemon: daemonA,
      sessionName: PROJ1_MAIN,
      run: async (client) => {
        const lm = mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.LIST_MACHINES, arguments: { includeOffline: true } }));
        if (!Array.isArray(lm.machines)) throw new Error(`Scenario 2 list_machines unexpected payload keys=${Object.keys(lm).join(',')}`);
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
      throw new Error(`Scenario 3 direct /api/machines failed: ${await safeTurnDiag(daemonA, PROJ1_MAIN, s3DirectMach.status)}`);
    }

    await withDaemonMcpClient({
      hostDaemon: daemonA,
      sessionName: PROJ1_MAIN,
      run: async (client) => {
        const lm = mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.LIST_MACHINES, arguments: { includeOffline: true } }));
        if (!Array.isArray(lm.machines)) throw new Error(`Scenario 3 list_machines unexpected payload keys=${Object.keys(lm).join(',')}`);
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

        // P1 aliases & shared_name collision vault mutation + delete affects ONLY P1!
        expect(mcpPayload(await client.callTool({ name: ALIAS_MCP_TOOLS.RESOLVE, arguments: { name: ALIAS_P1 } }))).toMatchObject({ found: true, alias: { value: 'val-p1-secret' } });
        expect(mcpPayload(await client.callTool({ name: ALIAS_MCP_TOOLS.RESOLVE, arguments: { name: ALIAS_SHARED } }))).toMatchObject({ found: true, alias: { value: 'shared-val-P1' } });
        expect(mcpPayload(await client.callTool({ name: ALIAS_MCP_TOOLS.RESOLVE, arguments: { name: ALIAS_O } }))).toMatchObject({ found: false });
        expect(mcpPayload(await client.callTool({ name: ALIAS_MCP_TOOLS.RESOLVE, arguments: { name: ALIAS_P2 } }))).toMatchObject({ found: false });

        expect(mcpPayload(await client.callTool({ name: ALIAS_MCP_TOOLS.SAVE, arguments: { name: ALIAS_SHARED, value: 'mutated-by-P1' } })).saved).toBe(true);
        const ownerCheck = await (await fetch(`${baseUrl}/api/aliases/${ALIAS_SHARED}`, { headers: userHeaders(OWNER_O) })).json() as { alias: { value: string } };
        const p2Check = await (await fetch(`${baseUrl}/api/aliases/${ALIAS_SHARED}`, { headers: userHeaders(PART_P2) })).json() as { alias: { value: string } };
        expect(ownerCheck.alias.value).toBe('shared-val-OWNER');
        expect(p2Check.alias.value).toBe('shared-val-P2');

        expect(mcpPayload(await client.callTool({ name: ALIAS_MCP_TOOLS.DELETE, arguments: { name: ALIAS_SHARED } })).deleted).toBe(true);
        expect(mcpPayload(await client.callTool({ name: ALIAS_MCP_TOOLS.RESOLVE, arguments: { name: ALIAS_SHARED } }))).toMatchObject({ found: false });
        const ownerAfterDel = await (await fetch(`${baseUrl}/api/aliases/${ALIAS_SHARED}`, { headers: userHeaders(OWNER_O) })).json() as { alias: { value: string } };
        const p2AfterDel = await (await fetch(`${baseUrl}/api/aliases/${ALIAS_SHARED}`, { headers: userHeaders(PART_P2) })).json() as { alias: { value: string } };
        expect(ownerAfterDel.alias.value).toBe('shared-val-OWNER');
        expect(p2AfterDel.alias.value).toBe('shared-val-P2');
        expect(mcpPayload(await client.callTool({ name: ALIAS_MCP_TOOLS.SAVE, arguments: { name: ALIAS_SHARED, value: 'shared-val-P1' } })).saved).toBe(true);

        const pfOpen = mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.PORT_FORWARD_OPEN, arguments: { listenNode: NODE_C.nodeId, targetNode: NODE_E.nodeId, targetPort: echoPort, transport: PORT_FORWARD_TRANSPORT_PREF.RELAY } }));
        expect(pfOpen.status).toBe('ok');
        expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.PORT_FORWARD_CLOSE, arguments: { tunnelId: String(pfOpen.tunnelId) } })).status).toBe('ok');
      },
    });
    expect((await fetch(`${baseUrl}/api/machine/exec?serverId=${NODE_B2.id}`, {
      method: 'POST', headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gP1), body: JSON.stringify({ command: 'x' }),
    })).status).toBe(403);
    await settleProcessTurnViaHook(daemonA, PROJ1_MAIN);
    recordScenario(3, 'Host A Participant P1 Turn (E, E2, C, D allowed; B, B2, F, G denied; alias save/delete & VM isolation)', 'PASS');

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

      // ── Scenario 5: Real HookServer idle POST retains Pure Owner while strictly revoking Participant via real ServerLink ──
      // Pure Owner grant gO2 stays retained across idle (so timers/subagents/callbacks never hit 403).
      await new Promise((r) => setTimeout(r, 200));
      expect(await daemonA.notifyIdle(PROJ1_MAIN)).toBe('ok');
      await new Promise((r) => setTimeout(r, 1_800));
      expect(await daemonA.inspectTreeSanitized(PROJ1_MAIN)).toMatchObject({ kind: 'owner', hasAuthority: true, activeSessionCount: 0 });
      expect(daemonA.serverReceivedFromDaemon.some((m) => m.type === DAEMON_MSG.TURN_AUTHORITY_REVOKE && m.tokenHash === sha256(gO2))).toBe(false);
      expect((await fetch(`${baseUrl}/api/aliases`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gO2) })).status).toBe(200);

      // Switching O -> P1 revokes gO2, and P1 going idle fires real idle guard -> ServerLink TURN_AUTHORITY_REVOKE -> 403!
      const gP1Idle = await triggerRealLiveTurn({ hostDaemon: daemonA, browserWs: p1Ws, sessionName: PROJ1_MAIN, actorKind: 'participant' });
      expect((await fetch(`${baseUrl}/api/aliases`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gO2) })).status).toBe(403);
      await new Promise((r) => setTimeout(r, 200));
      const idleReply = await daemonA.notifyIdle(PROJ1_MAIN);
      expect(idleReply).toBe('ok');
      // Real PROCESS_SHARED_MACHINE_IDLE_GUARD_MS (1500ms) in child daemon fires naturally and sends TURN_AUTHORITY_REVOKE via real ServerLink!
      try {
        await waitFor(
          () => daemonA.serverReceivedFromDaemon.some((m) => m.type === DAEMON_MSG.TURN_AUTHORITY_REVOKE && m.tokenHash === sha256(gP1Idle)),
          6_000,
          'real HookServer + idle-guard WS turn_authority.revoke emission for participant',
        );
      } catch (err) {
        throw new Error(`${(err as Error).message} diag=${await safeTurnDiag(daemonA, PROJ1_MAIN, 200)} frames=${daemonA.serverReceivedFromDaemon.map((m) => m.type).slice(-10).join(',')}`);
      }
      await waitFor(
        async () => (await fetch(`${baseUrl}/api/aliases`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gP1Idle) })).status === 403,
        4_000,
        'server grant revocation via real WS frame',
      );
      recordScenario(5, 'Pure Owner Retained Across Idle + Participant Instant Idle Revocation via Real HookServer + ServerLink WS', 'PASS');

      // ── Scenario 6: Unified Main + Nested Sub-session Inheritance (Production Main -> Sub Dispatch) & Active Cross-Session Revocation ──
      const gTreeO = await triggerRealLiveTurn({ hostDaemon: daemonA, browserWs: oWs, sessionName: PROJ1_MAIN, actorKind: 'owner' });
      const nestedMarker = `nested-inherit-${tag}`;
      // Dispatch from MAIN to NESTED via production `send_message` MCP tool (buildServerMemberSharedActorOption inherits MAIN's owner authority gTreeO)
      let lastSendRes: Record<string, unknown> = {};
      await withDaemonMcpClient({
        hostDaemon: daemonA,
        sessionName: PROJ1_MAIN,
        run: async (client) => {
          const sendRes = mcpPayload(await client.callTool({
            name: MEMORY_MCP_TOOL_NAMES.SEND_MESSAGE,
            arguments: { target: PROJ1_NESTED, message: `# ${nestedMarker}` },
          }));
          lastSendRes = sendRes;
          expect(sendRes.status).toBe('accepted');
        },
      });
      await waitFor(
        () => {
          try {
            const pane = execFileSync('tmux', ['capture-pane', '-p', '-J', '-S', '-200', '-t', PROJ1_NESTED], {
              env: { PATH: sandbox.minimalBasePath, TMUX_TMPDIR: daemonA.tmuxTmpdir, HOME: join(daemonA.daemonDir, 'home') },
              encoding: 'utf8',
            });
            if (pane.replace(/[\r\n]+/g, '').includes(nestedMarker)) return true;
            // Multi-line dispatch payloads for non-shell agent types are delivered via a scoped @.imcodes-prompt-<hash>.md file in TMPDIR.
            const promptRefs = [...pane.matchAll(/@([^\s'"]+\.imcodes-prompt-[0-9a-f]+\.md)/g)];
            return promptRefs.some((m) => {
              const promptPath = m[1];
              return promptPath.startsWith(sandbox.root)
                && existsSync(promptPath)
                && readFileSync(promptPath, 'utf8').includes(nestedMarker);
            });
          } catch {
            return false;
          }
        },
        8_000,
        `production send_message delivery into nested sub-session tmux pane (deliveries=${JSON.stringify(lastSendRes.deliveries ?? null)})`,
      );
      await new Promise((r) => setTimeout(r, 200)); // ensure onTyped() settles in both MAIN and NESTED

      // MAIN finishes via HookServer while NESTED remains active; wait past 1500ms idle guard and prove ORIGINAL MAIN grant gTreeO survives!
      expect(await daemonA.notifyIdle(PROJ1_MAIN)).toBe('ok');
      await new Promise((r) => setTimeout(r, 1_800));
      expect(await daemonA.inspectTreeSanitized(PROJ1_NESTED)).toMatchObject({ kind: 'owner', hasAuthority: true });
      expect(daemonA.serverReceivedFromDaemon.some((m) => m.type === DAEMON_MSG.TURN_AUTHORITY_REVOKE && m.tokenHash === sha256(gTreeO))).toBe(false);
      await withDaemonMcpClient({
        hostDaemon: daemonA,
        sessionName: PROJ1_NESTED,
        run: async (client) => {
          expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE, arguments: { machine: NODE_B.nodeId, command: 'echo nested-mcp-ok' } }))).toMatchObject({ outcome: 'completed', stdout: 'nested-mcp-ok\n' });
          expect(mcpPayload(await client.callTool({ name: ALIAS_MCP_TOOLS.RESOLVE, arguments: { name: ALIAS_O } }))).toMatchObject({ found: true, alias: { value: 'val-owner-secret' } });
        },
      });
      expect((await fetch(`${baseUrl}/api/machine/exec?serverId=${NODE_B.id}`, {
        method: 'POST', headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gTreeO), body: JSON.stringify({ command: 'echo nested-ok' }),
      })).status).toBe(200);

      // Nested finishes -> pure owner tree STILL retains original gTreeO across full-tree idle for timers/callbacks until participant/disconnect!
      expect(await daemonA.notifyIdle(PROJ1_NESTED)).toBe('ok');
      await new Promise((r) => setTimeout(r, 1_800));
      expect(await daemonA.inspectTreeSanitized(PROJ1_MAIN)).toMatchObject({ kind: 'owner', hasAuthority: true, activeSessionCount: 0 });
      expect(daemonA.serverReceivedFromDaemon.some((m) => m.type === DAEMON_MSG.TURN_AUTHORITY_REVOKE && m.tokenHash === sha256(gTreeO))).toBe(false);
      expect((await fetch(`${baseUrl}/api/aliases`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gTreeO) })).status).toBe(200);
      await withDaemonMcpClient({
        hostDaemon: daemonA,
        sessionName: PROJ1_MAIN,
        run: async (client) => {
          expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE, arguments: { machine: NODE_B.nodeId, command: 'echo idle-wakeup-ok' } }))).toMatchObject({ outcome: 'completed', stdout: 'idle-wakeup-ok\n' });
        },
      });

      // Start another active Owner turn, prove gTreeO2 works BEFORE sending to sub-session as P1,
      // then send P1 directly to PROJ1_NESTED while MAIN is STILL active -> proves sub-session send itself revokes gTreeO2 and moves tree to mixed!
      const gTreeO2 = await triggerRealLiveTurn({ hostDaemon: daemonA, browserWs: oWs, sessionName: PROJ1_MAIN, actorKind: 'owner' });
      expect((await fetch(`${baseUrl}/api/aliases`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gTreeO2) })).status).toBe(200);
      expect((await fetch(`${baseUrl}/api/machine/exec?serverId=${NODE_B.id}`, {
        method: 'POST', headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gTreeO2), body: JSON.stringify({ command: 'echo active-before-sub-send' }),
      })).status).toBe(200);

      const gSubP1Overlap = await triggerRealLiveTurn({ hostDaemon: daemonA, browserWs: p1Ws, sessionName: PROJ1_NESTED, actorKind: 'participant', settlePrevious: false });
      await waitFor(
        () => daemonA.serverReceivedFromDaemon.some((m) => m.type === DAEMON_MSG.TURN_AUTHORITY_REVOKE && m.tokenHash === sha256(gTreeO2)),
        4_000,
        'sub-session P1 send triggers revoke of active Owner main grant gTreeO2',
      );
      expect((await fetch(`${baseUrl}/api/aliases`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gTreeO2) })).status).toBe(403);
      expect((await fetch(`${baseUrl}/api/aliases`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gSubP1Overlap) })).status).toBe(403);
      expect(await daemonA.inspectTreeSanitized(PROJ1_MAIN)).toMatchObject({ kind: 'mixed', hasAuthority: false });
      expect(await daemonA.inspectTreeSanitized(PROJ1_NESTED)).toMatchObject({ kind: 'mixed', hasAuthority: false });

      await settleProcessTreeViaHook(daemonA, [PROJ1_MAIN, PROJ1_NESTED]);

      // Clean cross-session P1 takeover directly on nested sub-session once tree is idle
      const gSubP1 = await triggerRealLiveTurn({ hostDaemon: daemonA, browserWs: p1Ws, sessionName: PROJ1_NESTED, actorKind: 'participant' });
      expect(await daemonA.inspectTreeSanitized(PROJ1_MAIN)).toMatchObject({ kind: 'participant', hasAuthority: true });
      expect(await daemonA.inspectTreeSanitized(PROJ1_NESTED)).toMatchObject({ kind: 'participant', hasAuthority: true });
      expect((await fetch(`${baseUrl}/api/machine/exec?serverId=${NODE_E.id}`, {
        method: 'POST', headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gSubP1), body: JSON.stringify({ command: 'echo sub-p1' }),
      })).status).toBe(200);
      await settleProcessTurnViaHook(daemonA, PROJ1_NESTED);
      recordScenario(6, 'Main + Child + Nested Sub-session Tree Inheritance (Production Main->Sub Dispatch) & Cross-Session Switch', 'PASS');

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
      await settleProcessTurnViaHook(daemonA, PROJ2_MAIN);
      await waitFor(
        async () => (await fetch(`${baseUrl}/api/aliases`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gConcurrentP1) })).status === 403,
        4_000,
        'Project 2 concurrent grant revocation',
      );
      expect((await fetch(`${baseUrl}/api/aliases`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gConcurrentO) })).status).toBe(200);
      expect((await fetch(`${baseUrl}/api/aliases`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gConcurrentP2) })).status).toBe(200);
      await settleProcessTurnViaHook(daemonA, PROJ1_MAIN);
      await settleProcessTurnViaHook(daemonA, PROJ3_MAIN);
      recordScenario(7, 'Multi-Project Concurrent Turns on Same Host A Isolated by Tree', 'PASS');

      // ── Scenario 8: Real Interleaved Multi-Sender Fail-Closed (O + P1 AND P1 + P2 via Real Sends!) ──
      // Send to PROJ1_MAIN as O, then WITHOUT settling send to PROJ1_MAIN as P1 -> real bindProcessSharedMachineActivity detects overlap!
      await triggerRealLiveTurn({ hostDaemon: daemonA, browserWs: oWs, sessionName: PROJ1_MAIN, actorKind: 'owner' });
      await triggerRealLiveTurn({ hostDaemon: daemonA, browserWs: p1Ws, sessionName: PROJ1_MAIN, actorKind: 'participant', settlePrevious: false });
      expect(await daemonA.inspectTreeSanitized(PROJ1_MAIN)).toMatchObject({ kind: 'mixed', hasAuthority: false });
      await withDaemonMcpClient({
        hostDaemon: daemonA,
        sessionName: PROJ1_MAIN,
        run: async (client) => {
          expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE, arguments: { machine: NODE_B.nodeId, command: 'echo mixed-denied' } })).status).toBe('error');
        },
      });
      await settleProcessTurnViaHook(daemonA, PROJ1_MAIN);

      // P1 on PROJ1_MAIN + P2 on PROJ1_CHILD simultaneously -> mixed across tree!
      await triggerRealLiveTurn({ hostDaemon: daemonA, browserWs: p1Ws, sessionName: PROJ1_MAIN, actorKind: 'participant' });
      await triggerRealLiveTurn({ hostDaemon: daemonA, browserWs: p2Ws, sessionName: PROJ1_CHILD, actorKind: 'participant', settlePrevious: false });
      expect(await daemonA.inspectTreeSanitized(PROJ1_MAIN)).toMatchObject({ kind: 'mixed', hasAuthority: false });
      expect(await daemonA.inspectTreeSanitized(PROJ1_NESTED)).toMatchObject({ kind: 'mixed', hasAuthority: false });
      await withDaemonMcpClient({
        hostDaemon: daemonA,
        sessionName: PROJ1_NESTED,
        run: async (client) => {
          expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE, arguments: { machine: NODE_E.nodeId, command: 'echo nested-mixed-denied' } })).status).toBe('error');
        },
      });
      await settleProcessTreeViaHook(daemonA, [PROJ1_MAIN, PROJ1_CHILD]);
      recordScenario(8, 'Interleaved Concurrent Same-Session & Tree Mixed Senders Fail-Closed', 'PASS');
    } finally {
      await settleProcessTreeViaHook(daemonA, [PROJ1_MAIN, PROJ1_CHILD, PROJ1_NESTED, PROJ2_MAIN, PROJ3_MAIN]).catch(() => {});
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
        const pTag = participant.slice(-4).toLowerCase();
        const mcpServerName = `e2e-real-mcp-${pTag}`;
        const mcpAddRes = await fetch(`${baseUrl}/api/agent-mcp/run?serverId=${HOST_A.id}`, {
          method: 'POST',
          headers: userHeaders(participant),
          body: JSON.stringify({
            action: 'add',
            agents: ['claude-code'],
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
          body: JSON.stringify({ action: 'remove', agents: ['claude-code'], name: mcpServerName }),
        });
        expect(mcpRmRes.status).toBe(200);
        expect(await mcpRmRes.json()).toMatchObject({ ok: true });
        const mcpListAfterRm = await fetch(`${baseUrl}/api/agent-mcp?serverId=${HOST_A.id}`, { headers: userHeaders(participant) });
        expect(((await mcpListAfterRm.json()) as { servers: Array<{ name: string }> }).servers.map((s) => s.name)).not.toContain(mcpServerName);

        const skillsListRes = await fetch(`${baseUrl}/api/agent-skills?serverId=${HOST_A.id}`, { headers: userHeaders(participant) });
        expect(skillsListRes.status).toBe(200);
        expect(((await skillsListRes.json()) as { skills: Array<{ name: string }> }).skills.map((s) => s.name)).toContain('e2e-skill');

        // Real Skills add -> list -> update -> remove -> list readback strictly inside isolated sandbox HOME/.agents/skills
        const restSkillName = `rest-e2e-skill-${pTag}`;
        const skillAddRes = await fetch(`${baseUrl}/api/agent-skills/run?serverId=${HOST_A.id}`, {
          method: 'POST',
          headers: userHeaders(participant),
          body: JSON.stringify({ action: 'add', source: 'e2e/benign-skills', names: [restSkillName] }),
        });
        expect(skillAddRes.status).toBe(200);
        const skillAddBody = await skillAddRes.json();
        expect(skillAddBody, JSON.stringify(skillAddBody)).toMatchObject({ ok: true });
        const skillListAfterAdd = await fetch(`${baseUrl}/api/agent-skills?serverId=${HOST_A.id}`, { headers: userHeaders(participant) });
        expect(((await skillListAfterAdd.json()) as { skills: Array<{ name: string }> }).skills.map((s) => s.name)).toContain(restSkillName);

        const skillUpdateRes = await fetch(`${baseUrl}/api/agent-skills/run?serverId=${HOST_A.id}`, {
          method: 'POST',
          headers: userHeaders(participant),
          body: JSON.stringify({ action: 'update', names: [restSkillName] }),
        });
        expect(skillUpdateRes.status).toBe(200);
        expect(await skillUpdateRes.json()).toMatchObject({ ok: true });

        const skillRmRes = await fetch(`${baseUrl}/api/agent-skills/run?serverId=${HOST_A.id}`, {
          method: 'POST',
          headers: userHeaders(participant),
          body: JSON.stringify({ action: 'remove', names: [restSkillName] }),
        });
        expect(skillRmRes.status).toBe(200);
        expect(await skillRmRes.json()).toMatchObject({ ok: true });
        const skillListAfterRm = await fetch(`${baseUrl}/api/agent-skills?serverId=${HOST_A.id}`, { headers: userHeaders(participant) });
        expect(((await skillListAfterRm.json()) as { skills: Array<{ name: string }> }).skills.map((s) => s.name)).not.toContain(restSkillName);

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

    // Participant P1 & P2 legitimate MCP capability_install (MCP + Skill), capability_list, capability_manage + HookServer /notify anti-spoof
    const p1Ws = await openShareBrowserWs(PART_P1, SHARE_P1_P1);
    const p2Ws = await openShareBrowserWs(PART_P2, SHARE_P2_P3);

    const gP1 = await triggerRealLiveTurn({ hostDaemon: daemonA, browserWs: p1Ws, sessionName: PROJ1_MAIN, actorKind: 'participant' });

    const spoofed = await fetch(`http://127.0.0.1:${daemonA.hookPort}/notify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: 'idle', session: PROJ1_MAIN }),
    });
    expect(spoofed.status).toBe(403);
    expect(await spoofed.json()).toMatchObject({ error: HOOK_SESSION_CREDENTIAL_ERROR });

    const runParticipantCapChecks = async (sessionName: string, shortTag: string) => {
      const mcpName = `${shortTag}-mcp-${tag}`;
      const skillSlug = `${shortTag}-demo-skill`;
      await withDaemonMcpClient({
        hostDaemon: daemonA,
        sessionName,
        run: async (client) => {
          const inst = mcpPayload(await client.callTool({
            name: CAPABILITY_MCP_TOOL.INSTALL,
            arguments: { kind: 'mcp', providers: ['claude-code'], source: { kind: 'mcp_config', mcpConfig: { name: mcpName, command: 'npx', args: ['echo'] } } },
          }));
          expect(inst.status).toBe('ok');

          const mcpCheckRes = await fetch(`${baseUrl}/api/agent-mcp?serverId=${HOST_A.id}`, { headers: userHeaders(OWNER_O) });
          expect(mcpCheckRes.status).toBe(200);
          expect(((await mcpCheckRes.json()) as { servers: Array<{ name: string }> }).servers.map((s) => s.name)).toContain(mcpName);
          const claudeJson = JSON.parse(readFileSync(join(daemonA.daemonDir, 'home', '.claude.json'), 'utf8')) as { mcpServers?: Record<string, unknown> };
          expect(Object.keys(claudeJson.mcpServers ?? {})).toContain(mcpName);

          const skillInst = mcpPayload(await client.callTool({
            name: CAPABILITY_MCP_TOOL.INSTALL,
            arguments: { kind: 'skill', source: { kind: 'url', value: `https://skills.example/${skillSlug}` } },
          }));
          expect(skillInst.status).toBe('ok');
          expect(skillInst.skills as string[]).toContain(skillSlug);
          expect(existsSync(join(daemonA.daemonDir, 'home', '.agents', 'skills', skillSlug, 'SKILL.md'))).toBe(true);
          const skillCheckRes = await fetch(`${baseUrl}/api/agent-skills?serverId=${HOST_A.id}`, { headers: userHeaders(OWNER_O) });
          expect(skillCheckRes.status).toBe(200);
          expect(((await skillCheckRes.json()) as { skills: Array<{ name: string }> }).skills.map((s) => s.name)).toContain(skillSlug);

          // Owner server-level capability inventory (`/api/capabilities`, denyParticipant: true) stays forbidden during participant turn!
          const capList = mcpPayload(await client.callTool({
            name: CAPABILITY_MCP_TOOL.LIST,
            arguments: { kind: 'mcp' },
          }));
          expect(capList).toMatchObject({ status: 'error', reason: 'forbidden' });

          const uninst = mcpPayload(await client.callTool({
            name: CAPABILITY_MCP_TOOL.MANAGE,
            arguments: { action: 'uninstall', kind: 'mcp', name: mcpName, userIntent: `remove ${shortTag} test mcp` },
          }));
          expect(uninst.status).toBe('ok');
          const mcpAfterUninst = await fetch(`${baseUrl}/api/agent-mcp?serverId=${HOST_A.id}`, { headers: userHeaders(OWNER_O) });
          expect(((await mcpAfterUninst.json()) as { servers: Array<{ name: string }> }).servers.map((s) => s.name)).not.toContain(mcpName);
          const claudeJsonAfter = JSON.parse(readFileSync(join(daemonA.daemonDir, 'home', '.claude.json'), 'utf8')) as { mcpServers?: Record<string, unknown> };
          expect(Object.keys(claudeJsonAfter.mcpServers ?? {})).not.toContain(mcpName);
        },
      });
    };

    await runParticipantCapChecks(PROJ1_MAIN, 'p1');
    const gP2 = await triggerRealLiveTurn({ hostDaemon: daemonA, browserWs: p2Ws, sessionName: PROJ3_MAIN, actorKind: 'participant' });
    await runParticipantCapChecks(PROJ3_MAIN, 'p2');
    recordScenario(9, 'Admin Escalation Blocks, Strict resolveServerRole (clone blocked), /notify Spoof, P1+P2 MCP/Skills & Capabilities', 'PASS');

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
      if (r.status !== 200) throw new Error(`Scenario 11 ${label} failed: ${await safeTurnDiag(daemonA, PROJ1_MAIN, r.status)}`);
      expect(r.status).toBe(200);
    }

    // ── Scenario 11: Real ServerLink.disconnect() Sweep Across MULTIPLE Active Turns (Zero Manual Revoke Call!) ──
    try {
      await daemonA.disconnectLink();
      for (const deadGrant of [gP1, gP2, gPreDcOwner]) {
        expect((await fetch(`${baseUrl}/api/aliases`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, deadGrant) })).status).toBe(403);
      }
      // Active participant trees retain fail-closed provenance (`hasAuthority: false`); Owner tree is removed completely!
      expect(await daemonA.inspectTreeSanitized(PROJ1_MAIN)).toMatchObject({ kind: 'participant', hasAuthority: false });
      expect(await daemonA.inspectTreeSanitized(PROJ2_MAIN)).toBeNull();
      expect(await daemonA.inspectTreeSanitized(PROJ3_MAIN)).toMatchObject({ kind: 'participant', hasAuthority: false });

      await withDaemonMcpClient({
        hostDaemon: daemonA,
        sessionName: PROJ1_MAIN,
        run: async (client) => {
          expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE, arguments: { machine: NODE_E.nodeId, command: 'echo dc-denied' } })).status).toBe('error');
        },
      });

      // Post-revocation deep scan across all PG tables, disk files, SQLite, logs!
      await assertZeroPersistenceAnywhere([gP1, gP2, gPreDcOwner]);
      recordScenario(10, `Zero PG/Disk/SQLite/Log Persistence (active=${activeScan.pgTablesScanned} tables, ${activeScan.filesScanned} files + post-revoke)`, 'PASS');
      recordScenario(11, 'Real ServerLink.disconnect() Auto-Sweep Across Multiple Simultaneous Turns', 'PASS');

      await Promise.all([p1Ws.close(), p2Ws.close(), oWs.close()]);
    } finally {
      // Reconnect Host A real ServerLink cleanly and settle lingering trees for Scenarios 12–16
      await daemonA.reconnectLink();
      for (const s of [PROJ1_MAIN, PROJ1_CHILD, PROJ1_NESTED, PROJ2_MAIN, PROJ3_MAIN]) {
        await daemonA.notifyIdle(s).catch(() => {});
      }
      for (const s of [PROJ1_MAIN, PROJ2_MAIN, PROJ3_MAIN]) {
        await waitFor(async () => (await daemonA.inspectTreeSanitized(s).catch(() => null)) === null, 6_000, `reconnect settle ${s}`).catch(() => {});
      }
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
      if (!oMachRes.ok) throw new Error(`Scenario 12 GET /api/machines failed: ${await safeTurnDiag(daemonA, PROJ1_MAIN, oMachRes.status)}`);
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
      await settleProcessTurnViaHook(daemonA, PROJ1_MAIN);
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
      await settleProcessTurnViaHook(daemonA, PROJ1_MAIN);
      await settleProcessTurnViaHook(daemonA, PROJ3_MAIN);
      recordScenario(13, 'Symmetric Per-User Protection P1 ON (E isolated, multi-group E2 kept) vs P2 OFF (F allowed)', 'PASS');

      // ── Scenario 14: Multi-participant independent share revocation (live grants immediately 403 for revoked user while sibling stays 200!) ──
      const gP1_live = await triggerRealLiveTurn({ hostDaemon: daemonA, browserWs: p1Proj2Ws, sessionName: PROJ2_MAIN, actorKind: 'participant' });
      const gP2_live = await triggerRealLiveTurn({ hostDaemon: daemonA, browserWs: p2Proj3Ws, sessionName: PROJ3_MAIN, actorKind: 'participant' });
      expect((await fetch(`${baseUrl}/api/aliases`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gP1_live) })).status).toBe(200);
      expect((await fetch(`${baseUrl}/api/aliases`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gP2_live) })).status).toBe(200);

      // Revoking P1's Project 2 share IMMEDIATELY invalidates P1's already-active live grant gP1_live (403) while P2's live grant & new turns stay 200!
      await revokeShare(db, { shareId: `sh-p1-p2-${tag}`, serverId: HOST_A.id, now: Date.now() });
      expect((await fetch(`${baseUrl}/api/aliases`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gP1_live) })).status).toBe(403);
      expect((await fetch(`${baseUrl}/api/machines`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gP1_live) })).status).toBe(403);
      expect((await fetch(`${baseUrl}/api/shares/ws-ticket`, {
        method: 'POST', headers: userHeaders(PART_P1), body: JSON.stringify({ target: SHARE_P1_P2 }),
      })).status).toBe(403);
      expect((await fetch(`${baseUrl}/api/aliases`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gP2_live) })).status).toBe(200);
      const p2NewTurn = await triggerRealLiveTurn({ hostDaemon: daemonA, browserWs: p2Proj3Ws, sessionName: PROJ3_MAIN, actorKind: 'participant' });
      expect((await fetch(`${baseUrl}/api/aliases`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, p2NewTurn) })).status).toBe(200);

      // Restore P1 share + start live P1 grant, then revoke P2's Project 3 share -> P2's active live grant p2NewTurn IMMEDIATELY dies (403) while P1 stays 200!
      await createOrUpdateShare(db, { id: `sh-p1-p2-${tag}`, target: SHARE_P1_P2, targetUserId: PART_P1, role: 'participant', createdBy: OWNER_O, now: Date.now() });
      const gP1_live2 = await triggerRealLiveTurn({ hostDaemon: daemonA, browserWs: p1Proj2Ws, sessionName: PROJ2_MAIN, actorKind: 'participant' });
      expect((await fetch(`${baseUrl}/api/aliases`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gP1_live2) })).status).toBe(200);

      await revokeShare(db, { shareId: `sh-p2-p3-${tag}`, serverId: HOST_A.id, now: Date.now() });
      expect((await fetch(`${baseUrl}/api/aliases`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, p2NewTurn) })).status).toBe(403);
      expect((await fetch(`${baseUrl}/api/machines`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, p2NewTurn) })).status).toBe(403);
      expect((await fetch(`${baseUrl}/api/shares/ws-ticket`, {
        method: 'POST', headers: userHeaders(PART_P2), body: JSON.stringify({ target: SHARE_P2_P3 }),
      })).status).toBe(403);
      expect((await fetch(`${baseUrl}/api/aliases`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gP1_live2) })).status).toBe(200);
      const p1SecondTurn = await triggerRealLiveTurn({ hostDaemon: daemonA, browserWs: p1Proj2Ws, sessionName: PROJ2_MAIN, actorKind: 'participant' });
      expect((await fetch(`${baseUrl}/api/aliases`, { headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, p1SecondTurn) })).status).toBe(200);
      await createOrUpdateShare(db, { id: `sh-p2-p3-${tag}`, target: SHARE_P2_P3, targetUserId: PART_P2, role: 'participant', createdBy: OWNER_O, now: Date.now() });

      await settleProcessTurnViaHook(daemonA, PROJ2_MAIN);
      await settleProcessTurnViaHook(daemonA, PROJ3_MAIN);
      recordScenario(14, 'Independent Share Revocation Immediately Invalidates Revoked Active Grant While Preserving Sibling Live Turns', 'PASS');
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
        () => daemonA.serverReceivedFromDaemon.some((m) => m.type === 'command.ack' && m.commandId === p1BadCmdId && m.status === 'error' && m.error === ALIAS_REASONS.UNRESOLVED_FAILCLOSED),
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
      if (!p1TurnMachinesRes.ok) throw new Error(`Scenario 16 GET /api/machines failed: ${await safeTurnDiag(daemonA, PROJ1_MAIN, p1TurnMachinesRes.status)}`);
      expect(p1TurnMachinesRes.status).toBe(200);
      const p1TurnMachines = ((await p1TurnMachinesRes.json()) as {
        machines: Array<{ serverId: string; execEnabled: boolean }>;
      }).machines;
      expect(p1TurnMachines.find((m) => m.serverId === NODE_C.id)).toMatchObject({ execEnabled: true });
      expect(p1TurnMachines.find((m) => m.serverId === NODE_D.id)).toMatchObject({ execEnabled: true });
      expect(p1TurnMachines.find((m) => m.serverId === NODE_G.id)).toMatchObject({ execEnabled: false });

      await withDaemonMcpClient({
        hostDaemon: daemonA,
        sessionName: PROJ1_MAIN,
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
        hostDaemon: daemonA,
        sessionName: PROJ1_MAIN,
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
      expect((await fetch(`${baseUrl}/api/server/${NODE_C.id}/machine-file-list`, {
        method: 'POST', headers: userHeaders(VIEWER_V), body: JSON.stringify({ path: join(sandbox.fsRoot, NODE_C.id) }),
      })).status).toBe(403);

      // Step A: Removing Node C from Team 2 while P2 stays in Team 1 -> P2 RETAINS access via Team 1!
      await removeFromGroup(NODE_C.id, TEAM_2);
      expect((await fetch(`${baseUrl}/api/machine/exec?serverId=${NODE_C.id}`, {
        method: 'POST', headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gP2_c), body: JSON.stringify({ command: 'echo c-p2-still-team1' }),
      })).status).toBe(200);
      await withDaemonMcpClient({
        hostDaemon: daemonA,
        sessionName: PROJ1_MAIN,
        run: async (client) => {
          expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE, arguments: { machine: NODE_C.nodeId, command: 'echo c-p2-mcp-team1' } }))).toMatchObject({ outcome: 'completed', stdout: 'c-p2-mcp-team1\n' });
        },
      });

      // Step B: Removing P2 from Team 1 -> P2 IMMEDIATELY loses access (403 & excluded from LIST_MACHINES) while P1 keeps access!
      await db.execute('DELETE FROM team_members WHERE team_id = $1 AND user_id = $2', [TEAM_1, PART_P2]);
      expect((await fetch(`${baseUrl}/api/machine/exec?serverId=${NODE_C.id}`, {
        method: 'POST', headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gP2_c), body: JSON.stringify({ command: 'blocked-after-rm' }),
      })).status).toBe(403);
      await withDaemonMcpClient({
        hostDaemon: daemonA,
        sessionName: PROJ1_MAIN,
        run: async (client) => {
          expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE, arguments: { machine: NODE_C.nodeId, command: 'blocked-mcp' } })).status).toBe('error');
          const lm = mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.LIST_MACHINES, arguments: { includeOffline: true } }));
          expect((lm.machines as Array<{ name: string }>).map((m) => m.name)).not.toContain(NODE_C.nodeId);
        },
      });
      const gP1_c = await triggerRealLiveTurn({ hostDaemon: daemonA, browserWs: p1Ws, sessionName: PROJ1_MAIN, actorKind: 'participant' });
      expect((await fetch(`${baseUrl}/api/machine/exec?serverId=${NODE_C.id}`, {
        method: 'POST', headers: daemonHttpHeaders(HOST_A.id, HOST_A.token, gP1_c), body: JSON.stringify({ command: 'echo p1-still-team1' }),
      })).status).toBe(200);

      // 4) Owner O ALSO respects NODE_G exec_enabled=false across ALL 4 operations!
      await triggerRealLiveTurn({ hostDaemon: daemonA, browserWs: oWs, sessionName: PROJ1_MAIN, actorKind: 'owner' });
      await withDaemonMcpClient({
        hostDaemon: daemonA,
        sessionName: PROJ1_MAIN,
        run: async (client) => {
          expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE, arguments: { machine: NODE_G.nodeId, command: 'blocked-g' } }))).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.EXEC_DISABLED });
          expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_CALL, arguments: { machine: NODE_G.nodeId, tool: 'click', arguments: { x: 1, y: 1 } } }))).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.EXEC_DISABLED });
          expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.SEND_FILE_TO_MACHINE, arguments: { machine: NODE_G.nodeId, sourcePath: p1SendC } }))).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.EXEC_DISABLED });
          expect(mcpPayload(await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.FETCH_FILE_FROM_MACHINE, arguments: { machine: NODE_G.nodeId, sourcePath: join(sandbox.fsRoot, NODE_G.id, 'node-marker.txt'), destinationPath: join(sandbox.root, 'g-o-nope.txt') } }))).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.EXEC_DISABLED });
        },
      });
      await settleProcessTurnViaHook(daemonA, PROJ1_MAIN);
      recordScenario(16, 'Complete P1/P2/O/V × C/D/G Operation Parity & Exec-Off Matrix + Dynamic Group Removal', 'PASS');
    } finally {
      await settleProcessTurnViaHook(daemonA, PROJ1_MAIN).catch(() => {});
      await Promise.all([oWs.close(), p1Ws.close(), p2Ws.close(), p1ShellWs.close(), p2ShellWs.close(), viewerWs.close()]);
    }
  }, 60_000);

  it('Startup failure rollback: cleans up spawned child daemon process, tmux server, and controlled node runtime on readiness timeout', async () => {
    const failServerId = `srv-fail-${tag}`;
    const failSessionName = `deck_sim_fail_${tag}_brain`;
    const failDirTag = 'readiness-fail';
    const failDaemonDir = sandbox.assertScoped(join(sandbox.root, `daemon-${failServerId}-${failDirTag}`), sandbox.root, 'failDaemonDir');
    const failTmuxDir = join(failDaemonDir, 'tmux-tmp');
    const failHomeDir = join(failDaemonDir, 'home');
    let spawnedPid = 0;

    try {
      await expect(
        startRealHostDaemonProcess({
          serverId: failServerId,
          token: 'invalid-handshake-token',
          label: 'Host-Fail-Rollback',
          dirTag: failDirTag,
          readinessTimeoutMs: 1_200,
          onSpawnedPid: (pid) => { spawnedPid = pid; },
          sessions: [{
            name: failSessionName,
            projectName: `fail_${tag}`,
            projectDir: join(failDaemonDir, 'workspaces', `fail_${tag}`),
            agentType: 'claude-code',
            role: 'brain',
            state: 'idle',
            createdAt: Date.now(),
            updatedAt: Date.now(),
            sessionInstanceId: `inst-${failSessionName}`,
            runtimeEpoch: `ep-${failSessionName}`,
            hookCredential: `cred-${failSessionName}-${hex(4)}`,
          }],
        }),
      ).rejects.toThrow(/Timed out waiting for real host daemon startup/);

      // Child OS daemon process MUST have been terminated and reaped by rollback
      expect(spawnedPid).toBeGreaterThan(0);
      expect(() => process.kill(spawnedPid, 0)).toThrow();
      // Scoped tmux server/sessions created before readiness failure MUST be gone
      expect(listTmuxSessionsInDir(failTmuxDir, failHomeDir)).toBe('');
      expect(activeDaemonCleanupHooks.has(`${failServerId}:${failDirTag}`)).toBe(false);
    } finally {
      rmSync(failDaemonDir, { recursive: true, force: true });
    }

    const badNodeId = `ctl-fail-${tag}`;
    const nodeCountBefore = activeControlledNodes.size;
    try {
      await expect(
        startRealControlledNode(badNodeId, generateControlledNodeId(), 'invalid-node-token', { connectTimeoutMs: 800 }),
      ).rejects.toThrow(/Timed out waiting for real controlled node auth/);
      expect(controlledNodes.has(badNodeId)).toBe(false);
      expect(activeControlledNodes.size).toBe(nodeCountBefore);
    } finally {
      rmSync(join(sandbox.root, 'nodes', badNodeId), { recursive: true, force: true });
      rmSync(join(sandbox.fsRoot, badNodeId), { recursive: true, force: true });
    }
  }, 30_000);

  it('Signal-terminated child cleanup & teardown continuation: accepts signalCode exits with zero false residuals and runs all subsequent teardown steps', async () => {
    const sigDir = sandbox.assertScoped(join(sandbox.root, `sig-cleanup-${tag}`), sandbox.root, 'sigDir');
    const sigTmuxDir = join(sigDir, 'tmux-tmp');
    const sigHomeDir = join(sigDir, 'home');
    const sigWorkDir = join(sigDir, 'work');
    mkdirSync(sigTmuxDir, { recursive: true });
    mkdirSync(sigHomeDir, { recursive: true });
    mkdirSync(sigWorkDir, { recursive: true });

    let preExitedChild: ChildProcess | null = null;
    let stopSignalChild: ChildProcess | null = null;
    try {
      // Case 1: Child already terminated by SIGTERM before stopHostResources runs (exitCode === null, signalCode === 'SIGTERM')
      preExitedChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: sigDir, stdio: 'ignore' });
      trackChildProcessExit(preExitedChild);
      const exitedPromise = new Promise<void>((resolve) => preExitedChild!.once('exit', () => resolve()));
      preExitedChild.kill('SIGTERM');
      await exitedPromise;
      expect(preExitedChild.exitCode).toBeNull();
      expect(preExitedChild.signalCode).toBe('SIGTERM');
      expect(hasChildProcessExited(preExitedChild)).toBe(true);
      await expect(stopHostResources({
        serverId: `sig-pre-${tag}`,
        proc: preExitedChild,
        controlSockPath: join(sigDir, 'missing.sock'),
        tmuxTmpdir: sigTmuxDir,
        homeDir: sigHomeDir,
      })).resolves.toEqual([]);

      // Case 2: Active child without control socket terminated by stopHostResources via SIGTERM + scoped tmux cleanup
      spawnTmuxBashSessionInDir(sigTmuxDir, sigHomeDir, `deck_sig_${tag}`, sigWorkDir);
      stopSignalChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: sigDir, stdio: 'ignore' });
      trackChildProcessExit(stopSignalChild);
      const pid = stopSignalChild.pid!;
      const t0 = Date.now();
      const residuals = await stopHostResources({
        serverId: `sig-live-${tag}`,
        proc: stopSignalChild,
        controlSockPath: join(sigDir, 'missing.sock'),
        tmuxTmpdir: sigTmuxDir,
        homeDir: sigHomeDir,
      });
      expect(residuals).toEqual([]);
      expect(Date.now() - t0).toBeLessThan(3_000);
      expect(stopSignalChild.exitCode).toBeNull();
      expect(stopSignalChild.signalCode).toBe('SIGTERM');
      expect(() => process.kill(pid, 0)).toThrow();
      expect(listTmuxSessionsInDir(sigTmuxDir, sigHomeDir)).toBe('');

      // Case 3: Subsequent teardown steps (echo / HTTP / DB close) continue even when an earlier daemon cleanup fails or returns residuals
      let echoClosed = false;
      let httpClosed = false;
      let dbClosed = false;
      const failures = await runIndependentTeardownSteps([
        { label: 'daemons', run: () => ['simulated daemon residual'] },
        { label: 'throwsStep', run: () => { throw new Error('simulated step error'); } },
        { label: 'echoServer', run: () => { echoClosed = true; } },
        { label: 'httpServer', run: () => { httpClosed = true; } },
        { label: 'db', run: () => { dbClosed = true; } },
      ]);
      expect(echoClosed).toBe(true);
      expect(httpClosed).toBe(true);
      expect(dbClosed).toBe(true);
      expect(failures).toEqual(['simulated daemon residual', 'throwsStep: simulated step error']);
    } finally {
      for (const child of [preExitedChild, stopSignalChild]) {
        if (child && !hasChildProcessExited(child)) {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
        }
      }
      killTmuxInDir(sigTmuxDir, sigHomeDir);
      rmSync(sigDir, { recursive: true, force: true });
    }
  }, 15_000);
});
